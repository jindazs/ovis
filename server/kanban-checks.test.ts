import { afterEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KanbanDashboard, KanbanProjectStatus, KanbanCheck } from "../shared/kanban.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { emptyProjectStatus } from "./kanban-asks.ts";
import { followupDue, localDate, projectChecks, STALE_REPORT_MS } from "./kanban-checks.ts";
import { handleKanbanRequest, KanbanStore, type KanbanDeps } from "./kanban.ts";

// Isolated board/config with fake snapshot, git and services only.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ovis-checks-")); roots.push(root);
  let now = new Date(2026, 11, 26, 12).getTime();
  const store = new KanbanStore(root, () => now);
  writeFileSync(join(root, "projects.json"), JSON.stringify({ projects: { App: { path: root } } }));
  const snapshot = { workspaces: [{ workspace_id: "main", label: "App", worktree: { repo_root: root, repo_name: "repo", is_linked_worktree: false } }], panes: [] } as unknown as SessionSnapshot;
  const deps = { now: () => now, sessionSnapshot: async () => snapshot, git: mock(async () => ({ code: 1, stdout: "", stderr: "" })) } as unknown as KanbanDeps;
  const services = { scan: async () => [], served: async () => [], tcp: async () => false, fetch, now: () => now };
  const get = async (path: string) => {
    const response = (await handleKanbanRequest(new Request(`http://localhost${path}`), path, store, deps, { timeout() {} }, { stateDir: root, services }))!;
    expect(response.status).toBe(200);
    return response.json();
  };
  const read = async () => {
    const dashboard = await get("/api/kanban/dashboard") as KanbanDashboard;
    const full = await get("/api/kanban/project-status") as { project_status: Record<string, KanbanProjectStatus>; check: KanbanCheck };
    expect(full.check).toEqual(dashboard.check!);
    for (const [name, status] of Object.entries(full.project_status)) expect(dashboard.projects.find((project) => project.name === name)!.status!.flags).toEqual(status.flags);
    return { dashboard, full };
  };
  return { store, root, deps, now: () => now, setNow: (value: number) => { now = value; }, read };
}

describe("project hygiene flags and check", () => {
  it("sets and clears every flag, counting projects rather than flags without changing attention", async () => {
    const f = fixture();
    const initial = await f.read();
    expect(initial.dashboard.check).toEqual({ count: 0, projects: [] });
    const approval = f.store.add("Approve", "", "main");
    f.store.change(approval.id, { awaiting_approval: true });
    const ask = f.store.createAsk("App", { kind: "question", text: "Help?" });
    const attention = (await f.read()).dashboard.attention;
    const todo = f.store.createTodo("App", { text: "Task" });
    const due = f.store.createFollowup("App", { text: "Today", date: localDate(f.now()) });
    f.store.createFollowup("App", { text: "Future", date: "2027-01-01" });
    f.store.createTodo("Only tasks", { text: "Unconfigured" });
    f.store.createFollowup("Only followups", { text: "Unconfigured due", date: "2026-01-01" });
    let { dashboard } = await f.read();
    expect(dashboard.attention).toEqual(attention);
    expect(dashboard.projects.find((project) => project.name === "App")!.status).toMatchObject({ open_todo_count: 1, due_followup_count: 1, attention_count: 2, answered_unhandled: false, flags: ["stale_report", "todo_without_next", "followup_due"] });
    expect(dashboard.check).toEqual({ count: 3, projects: [
      { project: "App", flags: ["stale_report", "todo_without_next", "followup_due"], due_followups: 1 },
      { project: "Only tasks", flags: ["stale_report", "todo_without_next"], due_followups: 0 },
      { project: "Only followups", flags: ["followup_due"], due_followups: 1 },
    ] });
    expect(dashboard.projects.find((project) => project.name === "Only tasks")).toMatchObject({ key: "status:Only tasks", repo_root: "", missing: true, card_ids: [], git: null, services: [] });
    f.store.answerAsk(ask.id, 0, { text: "Answer", option: null, at: f.now(), request_id: "one", source: "ui" });
    dashboard = (await f.read()).dashboard;
    expect(dashboard.projects[0]!.status).toMatchObject({ answered_unhandled: true, flags: ["stale_report", "todo_without_next", "answered_unhandled", "followup_due"] });
    expect(dashboard.attention?.count).toBe(1);
    f.store.setStatus("App", { report: "Fresh", next: "Next" });
    f.store.resolveAsk(ask.id);
    f.store.finishTask("followups", "done", { id: due.id });
    expect((await f.read()).dashboard.projects[0]!.status!.flags).toEqual([]);
    f.store.setStatus("App", { next: null });
    f.store.finishTask("todos", "dropped", { id: todo.id });
    f.setNow(f.now() + STALE_REPORT_MS + 1);
    expect((await f.read()).dashboard.projects[0]!.status!.flags).toEqual([]); // Only parked card, no open todo.
  });

  it("uses a strict 24h stale boundary with injected time and ignores future reports", () => {
    const f = fixture();
    f.store.createTodo("App", { text: "Task" });
    f.store.setStatus("App", { report: "Fresh", next: "Next" });
    const status = f.store.projectStatus().App!;
    expect(projectChecks(status, false, f.now() + STALE_REPORT_MS - 1).flags).toEqual([]);
    expect(projectChecks(status, false, f.now() + STALE_REPORT_MS).flags).toEqual([]);
    expect(projectChecks(status, false, f.now() + STALE_REPORT_MS + 1).flags).toEqual(["stale_report"]);
    expect(projectChecks(status, false, f.now() - 1).flags).toEqual([]);
    expect(projectChecks({ ...status, next: "  " }, false, f.now()).flags).toEqual(["todo_without_next"]);
    expect(projectChecks(emptyProjectStatus(), false, f.now()).flags).toEqual([]);
    expect(projectChecks(emptyProjectStatus(), true, f.now()).flags).toEqual(["stale_report"]);
  });

  it("matches local midnight due boundaries, including closed exclusion and leap days", () => {
    const f = fixture();
    const due = f.store.createFollowup("App", { text: "Due", date: "2026-12-27" });
    const midnight = new Date(2026, 11, 27, 0, 0, 0, 0).getTime();
    expect(localDate(midnight - 1)).toBe("2026-12-26");
    expect(localDate(midnight)).toBe("2026-12-27");
    expect(followupDue(due, midnight - 1)).toBe(false);
    expect(followupDue(due, midnight)).toBe(true);
    expect(followupDue(due, midnight + 1)).toBe(true);
    expect(followupDue({ ...due, state: "done" }, midnight)).toBe(false);
    expect(followupDue({ ...due, state: "dropped" }, midnight)).toBe(false);
    expect(followupDue({ ...due, due_date: "2024-02-29" }, new Date(2024, 1, 29).getTime())).toBe(true);
  });

  it("emits the same working-card-only stale check on both routes, excluding parked and closed cards", async () => {
    const f = fixture();
    const parked = f.store.add("Parked", "", "main");
    expect((await f.read()).dashboard.check!.count).toBe(0);
    f.store.change(parked.id, { column: "active" });
    let result = await f.read();
    expect(result.dashboard.projects[0]!.status!.flags).toEqual(["stale_report"]);
    expect(result.full.project_status).toEqual({});
    expect(result.dashboard.attention!.count).toBe(0);
    f.store.change(parked.id, { column: "done" });
    expect((await f.read()).dashboard.check!.count).toBe(0);
    f.store.change(parked.id, { awaiting_approval: true });
    expect((await f.read()).dashboard.check!.count).toBe(1);
    f.store.change(parked.id, { column: "closed", closed_at: f.now(), awaiting_approval: false });
    result = await f.read();
    expect(result.dashboard.check!.count).toBe(0);
    expect(result.dashboard.projects[0]).not.toHaveProperty("status");
  });

  it("returns open records first, sorts due dates, limits dashboard closures to five, keeps twenty on full status", async () => {
    const f = fixture();
    const todo = f.store.createTodo("App", { text: "Open" });
    const later = f.store.createFollowup("App", { text: "Later", date: "2027-01-01" });
    const earlier = f.store.createFollowup("App", { text: "Earlier", date: "2026-12-26" });
    const ids: number[] = [];
    for (let i = 0; i < 24; i++) {
      const task = f.store.createTodo("App", { text: "Closed" });
      f.store.finishTask("todos", i % 2 ? "done" : "dropped", { id: task.id });
      ids.push(task.id);
      const followup = f.store.createFollowup("App", { text: "Closed", date: "2026-12-25" });
      f.store.finishTask("followups", i % 2 ? "dropped" : "done", { id: followup.id });
    }
    const { dashboard, full } = await f.read();
    const status = dashboard.projects[0]!.status!;
    expect(status.todos!.map((task) => task.id)).toEqual([todo.id, ...ids.slice(-5).reverse()]);
    expect(status.followups!.slice(0, 2).map((task) => task.id)).toEqual([earlier.id, later.id]);
    expect(status.followups).toHaveLength(7);
    expect(status).toMatchObject({ open_todo_count: 1, due_followup_count: 1 });
    expect(full.project_status.App!.todos).toHaveLength(21);
    expect(full.project_status.App!.followups).toHaveLength(22);
    expect(dashboard.attention!.count).toBe(0);
    const persisted = new KanbanStore(f.root).projectStatus().App!;
    expect(persisted).not.toHaveProperty("flags");
    expect(persisted).not.toHaveProperty("open_todo_count");
  });
});
