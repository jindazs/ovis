import { afterEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KanbanDashboard, KanbanDashboardProject, KanbanProjectStatus } from "../shared/kanban.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { handleKanbanRequest, KanbanStore, type KanbanDeps } from "./kanban.ts";
import { kanbanDashboard } from "./kanban-dashboard.ts";
import { projectDashboard } from "./kanban-projects.ts";

// Snapshots, git and services are fakes; only disposable board/config files are written.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(configured = true) {
  const root = mkdtempSync(join(tmpdir(), "ovis-dashboard-status-")); roots.push(root);
  let now = 100;
  const store = new KanbanStore(root, () => ++now);
  if (configured) writeFileSync(join(root, "projects.json"), JSON.stringify({ projects: { App: { path: root } } }));
  const snapshot = { panes: [], workspaces: configured ? [{ workspace_id: "main", label: "App", worktree: { repo_root: root, repo_name: "repo", is_linked_worktree: false } }] : [] } as unknown as SessionSnapshot;
  const git = mock(async (_cwd: string, _args: string[]) => ({ code: 1, stdout: "", stderr: "" }));
  const deps = { sessionSnapshot: async () => snapshot, now: () => 1000, git } as unknown as KanbanDeps;
  const services = { scan: mock(async () => []), served: mock(async () => []), tcp: async () => false, fetch, now: () => now };
  const options = { stateDir: root, services };
  const get = async (path = "/api/kanban/dashboard") => {
    const response = await handleKanbanRequest(new Request(`http://localhost${path}`), path, store, deps, { timeout() {} }, options);
    expect(response?.status).toBe(200);
    return response!.json();
  };
  const read = async () => await get() as KanbanDashboard;
  const ask = (project = "App", kind: "question" | "approval" | "action" = "question", card_id: string | null = null) => store.createAsk(project, { kind, text: "Help?", options: ["Yes"], card_id });
  return { root, store, snapshot, deps, services, options, get, read, ask };
}
const legacyProject = ({ status: _status, ...project }: KanbanDashboardProject) => project;

describe("dashboard project reports and attention", () => {
  it("keeps the existing dashboard and project shape when no status or attention exists", async () => {
    const f = fixture();
    const before = await kanbanDashboard(f.store.list(), f.deps, f.options);
    const dashboard = await f.read();
    expect(dashboard).toEqual({ ...before, attention: { count: 0, projects: [] } });
    expect(dashboard.projects[0]).not.toHaveProperty("status");
    expect(dashboard).toMatchObject({ dispatcher: { state: "none" }, entries: [], generated_at: 1000, client_local: false, config_error: null });
    expect(dashboard.projects[0]).toMatchObject({ name: "App", request: null, last_activity_at: null, recent_closed: [], parked: [], summary: null, testflight: false, workspace_id: "main", counts: { working: 0, review: 0, limit: 0, attention: 0 }, representative_card_id: null, card_ids: [], git: expect.any(Object), services: [] });
  });

  it("adds report and ordered asks while preserving every legacy field and limiting only the dashboard's closures", async () => {
    const f = fixture();
    const parked = f.store.add("Parked idea", "", "main");
    f.store.setRequest("App", "Existing request");
    const baseline = await f.read();
    f.store.setStatus("App", { goal: "Goal", report: "First\nSecond", next: "Next" });
    const open = f.ask();
    const answered = f.ask();
    f.store.answerAsk(answered.id, 0, { text: "", option: "Yes", at: 123, request_id: "one", source: "ui" });
    const closed: number[] = [];
    for (let i = 0; i < 7; i++) {
      const ask = f.ask();
      if (i % 2) f.store.cancelAsk(ask.id); else f.store.resolveAsk(ask.id);
      closed.push(ask.id);
    }
    const dashboard = await f.read();
    expect(dashboard.entries).toEqual(baseline.entries);
    expect(dashboard.projects.map(legacyProject)).toEqual(baseline.projects.map(legacyProject));
    expect(dashboard.projects[0]!.parked[0]!.id).toBe(parked.id);
    expect(dashboard.projects[0]!.status).toMatchObject({ goal: "Goal", report: "First\nSecond", next: "Next", reported_at: 103, attention_count: 1, answered_unhandled: true });
    expect(dashboard.projects[0]!.status!.asks.map((ask) => ask.id)).toEqual([open.id, answered.id, ...closed.slice(-5).reverse()]);
    const full = await f.get("/api/kanban/project-status") as { project_status: Record<string, { asks: unknown[] }>; attention: unknown };
    expect(full.project_status.App!.asks).toHaveLength(9);
    expect(full.attention).toEqual(dashboard.attention);
    f.store.resolveAsk(answered.id);
    expect((await f.read()).projects[0]!.status!.answered_unhandled).toBe(false);
  });

  it("counts open asks and card approvals, dedupes only open approval asks, and excludes agent states", async () => {
    const f = fixture();
    const card = (title: string, approval = true) => {
      const card = f.store.add(title, "", "main");
      return f.store.change(card.id, { awaiting_approval: approval, column: "active", agent: "claude", pane_id: null });
    };
    const deduped = card("Deduped");
    const bare = card("Bare approval");
    const answeredCard = card("Answered approval");
    const closedCard = card("Closed ask");
    const questionCard = card("Question is not approval");
    card("Only stuck agent", false);
    f.ask("App", "approval", deduped.id);
    const answered = f.ask("App", "approval", answeredCard.id);
    f.store.answerAsk(answered.id, 0, { text: "", option: "Yes", at: 123, request_id: "answer", source: "ui" });
    f.store.resolveAsk(f.ask("App", "approval", closedCard.id).id);
    f.ask("App", "question", questionCard.id);
    f.ask();
    const dashboard = await f.read();
    // Three open asks + four approvals without an open approval ask. Agent states add zero.
    expect(dashboard.attention).toEqual({ count: 7, projects: [{ project: "App", count: 7 }] });
    expect(dashboard.projects[0]!.status).toMatchObject({ attention_count: 7, answered_unhandled: true });
    expect(dashboard.projects[0]!.counts.attention).toBe(6);
    const full = await f.get("/api/kanban/project-status") as { attention: unknown };
    expect(full.attention).toEqual(dashboard.attention);
    expect(dashboard.entries.some((entry) => entry.card.id === bare.id)).toBe(true);
  });

  it("adds an empty status for card-only attention without creating a stored status record", async () => {
    const f = fixture();
    const card = f.store.add("Approve", "", "main");
    f.store.change(card.id, { awaiting_approval: true });
    const dashboard = await f.read();
    expect(dashboard.projects[0]!.status).toEqual({ goal: null, report: null, next: null, reported_at: null, asks: [], todos: [], followups: [], flags: [], open_todo_count: 0, due_followup_count: 0, attention_count: 1, answered_unhandled: false });
    expect(f.store.projectStatus()).toEqual({});
  });

  it("includes unassigned status projects with safe legacy defaults and no path or service probes", async () => {
    const f = fixture(false);
    const ask = f.ask("Unknown project");
    f.store.setStatus("Report only", { goal: "Goal" });
    f.store.setRequest("Unknown project", "Existing request");
    const dashboard = await f.read();
    expect(dashboard.projects.map((project) => project.name)).toEqual(["Unknown project", "Report only"]);
    expect(dashboard.projects[0]).toEqual({
      key: "status:Unknown project", name: "Unknown project", repo_root: "", missing: true, summary: null, testflight: false,
      workspace_id: null, counts: { working: 0, review: 0, limit: 0, attention: 0 }, representative_card_id: null,
      card_ids: [], git: null, services: [], recent_closed: [], parked: [],
      request: f.store.projectRequests()["Unknown project"]!, last_activity_at: 103,
      status: { goal: null, report: null, next: null, reported_at: null, asks: [ask], todos: [], followups: [], flags: [], open_todo_count: 0, due_followup_count: 0, attention_count: 1, answered_unhandled: false },
    });
    expect(dashboard.projects[1]).toMatchObject({ last_activity_at: null, request: null, status: { goal: "Goal", asks: [], attention_count: 0 } });
    expect(dashboard.attention).toEqual({ count: 1, projects: [{ project: "Unknown project", count: 1 }] });
    expect(f.deps.git).not.toHaveBeenCalled();
    expect(f.services.scan).not.toHaveBeenCalled();
    expect(f.services.served).not.toHaveBeenCalled();
  });

  it("keeps existing-but-unconfigured assigned projects and prototype-name status records", async () => {
    const f = fixture(false);
    f.snapshot.workspaces.push({ workspace_id: "main", label: "constructor", worktree: { repo_root: f.root, repo_name: "repo", is_linked_worktree: false } } as SessionSnapshot["workspaces"][number]);
    expect((await f.read()).projects[0]).not.toHaveProperty("status");
    f.ask("constructor");
    f.ask("__proto__");
    f.ask("toString");
    const dashboard = await f.read();
    expect(dashboard.projects).toHaveLength(3);
    expect(dashboard.projects.map((project) => [project.name, project.status!.asks.length])).toEqual([["constructor", 1], ["__proto__", 1], ["toString", 1]]);
    expect(dashboard.projects[0]!.repo_root).toBe(f.root);
    expect(dashboard.attention?.count).toBe(3);
  });

  it("matches canonical keys as a fallback and keeps unmatched records when a displayed-name record takes precedence", async () => {
    const f = fixture();
    const base: KanbanProjectStatus = { goal: null, report: null, next: null, reported_at: null, asks: [], todos: [], followups: [] };
    const read = (project_status: Record<string, KanbanProjectStatus>) => projectDashboard([], [], f.snapshot.workspaces, f.deps, { ...f.options, project_status });
    const fallback = await read({ [f.root]: { ...base, goal: "Path report" } });
    expect(fallback.projects).toHaveLength(1);
    expect(fallback.projects[0]!.status!.goal).toBe("Path report");
    const named = await read({ App: { ...base, goal: "Name report" }, [f.root]: { ...base, goal: "Path report" } });
    expect(named.projects).toHaveLength(2);
    expect(named.projects.map((project) => project.status!.goal)).toEqual(["Name report", "Path report"]);
  });
});
