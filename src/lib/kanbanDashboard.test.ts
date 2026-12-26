import { describe, expect, it } from "bun:test";
import type { KanbanCard, KanbanDashboardEntry, KanbanDashboardProject, KanbanServiceStatus } from "../../shared/kanban.ts";
import { ACTIVE_STATES, projectSummary, projectRowTier, isActiveState, isAttentionState, resumeTime, splitProjects, serviceTally, projectOpenLink, DASHBOARD_GROUPS, entryProject, filterByOrigin, formatElapsed, groupEntries, progressSummary, titleWithoutProject } from "./kanbanDashboard.ts";

const now = 20 * 86_400_000;
const entry = (state: KanbanDashboardEntry["state"], patch: Partial<KanbanCard> = {}, updated = 0): KanbanDashboardEntry => ({
  card: { title: "Task", origin: null, closed_at: now, ...patch } as KanbanCard,
  state, updated_at: updated, started_at: 0, elapsed_ms: 0, lead: null, implementer: null, progress: null, git: null,
});

describe("dashboard helpers", () => {
  it("groups states in priority order, newest first, and cuts closed cards at seven days", () => {
    const groups = groupEntries([entry("parking"), entry("closed", { closed_at: now - 7 * 86_400_000 - 1 }), entry("closed", { closed_at: now - 7 * 86_400_000 }), entry("done"), entry("review"), entry("working"), entry("limit"), entry("stuck", {}, 1), entry("needs_input", {}, 2)], now);
    expect(DASHBOARD_GROUPS).toEqual(["attention", "review", "working", "limit", "recent"]);
    expect(groups.attention.map((item) => item.state)).toEqual(["needs_input", "stuck"]);
    expect(groups.review).toHaveLength(1);
    expect(groups.working).toHaveLength(1);
    expect(groups.limit).toHaveLength(1);
    expect(groups.recent).toHaveLength(2);
    expect(groupEntries([], now).recent).toEqual([]);
  });

  it("prefers a title's project prefix, else the workspace or repository", () => {
    const card = entry("working", { title: "  [ovis]  A task", source_workspace_id: "w", repo_root: "/repo/fallback" }).card;
    const projects = [{ workspace_id: "w", label: "Project" }];
    expect(entryProject(card, projects)).toBe("ovis");
    expect(titleWithoutProject(card.title)).toBe("A task");
    expect(titleWithoutProject("A [task]")).toBe("A [task]");
    expect(entryProject({ ...card, title: "Task" }, projects)).toBe("Project");
    expect(entryProject({ ...card, title: "Task" }, [])).toBe("fallback");
    expect(entryProject({ ...card, title: "Task", repo_root: null }, [])).toBeNull();
  });

  it("summarizes nonempty trimmed lines", () => {
    expect(progressSummary("\n # Progress \n\n did this\n next\n last")).toBe("# Progress\ndid this\nnext");
    expect(progressSummary(" one\n\n two", 1)).toBe("one");
    expect(progressSummary("\n ")).toBe("");
  });

  it("filters dispatcher requests, falling back only when none match", () => {
    const all = [entry("working"), entry("review", { origin: "dispatcher" })];
    expect(filterByOrigin(all, true)).toEqual({ entries: [all[1]!], fellBack: false });
    expect(filterByOrigin(all, false)).toEqual({ entries: all, fellBack: false });
    expect(filterByOrigin([all[0]!], true)).toEqual({ entries: [all[0]!], fellBack: true });
    expect(filterByOrigin([], true)).toEqual({ entries: [], fellBack: false });
  });

  it("formats minutes, hours and days", () => {
    expect(formatElapsed(45 * 60_000)).toBe("45m");
    expect(formatElapsed(192 * 60_000)).toBe("3h 12m");
    expect(formatElapsed(52 * 3600_000)).toBe("2d 4h");
    expect(formatElapsed(-1)).toBe("0m");
  });
});


const project = (name: string, ids: string[] = []): KanbanDashboardProject => ({ key: name, name, summary: null, card_ids: ids } as KanbanDashboardProject);
const identified = (id: string, state: KanbanDashboardEntry["state"], updated = 0) => entry(state, { id, title: "[Repo] Task" }, updated);
const service = (state: KanbanServiceStatus["state"], open: KanbanServiceStatus["open"]): KanbanServiceStatus => ({ state, open } as KanbanServiceStatus);

describe("project dashboard helpers", () => {
  it("recognizes all active and attention states", () => {
    expect(ACTIVE_STATES).toEqual(["needs_input", "stuck", "review", "working", "limit"]);
    for (const state of [...ACTIVE_STATES, "done", "parking", "closed"] as const) {
      expect(isActiveState(state)).toBe(state !== "done" && state !== "parking" && state !== "closed");
      expect(isAttentionState(state)).toBe(state === "needs_input" || state === "stuck");
    }
  });
  it("splits by membership and orders rows by priority then newest update", () => {
    const entries = [identified("l", "limit"), identified("old", "working", 1), identified("new", "working", 2), identified("r", "review"), identified("s", "stuck"), identified("i", "needs_input"), identified("d", "done"), identified("c", "closed"), identified("unowned", "needs_input")];
    const result = splitProjects([project("Active", entries.slice(0, -1).map((e) => e.card.id)), project("Idle", ["c"])], entries);
    expect(result.idle.map((p) => p.name)).toEqual(["Idle"]);
    expect(result.active[0]!.attention).toBe(2);
    expect(result.active[0]!.rows.map((r) => r.entry.card.id)).toEqual(["i", "s", "r", "new", "old", "l", "d"]);
    expect(result.active[0]!.rows[0]!.title).toBe("Task");
    expect(splitProjects([], [])).toEqual({ active: [], idle: [] });
    expect(splitProjects([project("Z"), project("A")], []).idle.map((p) => p.name)).toEqual(["A", "Z"]);
  });
  it("orders projects by attention, row count and name regardless of stored counts", () => {
    const entries = [identified("w", "working"), identified("r", "review"), identified("i", "needs_input")];
    const result = splitProjects([project("Z", ["i"]), project("Many", ["w", "r"]), project("B", ["w"]), project("A", ["w"]), project("Attention", ["i", "r"])], entries);
    expect(result.active.map((p) => p.project.name)).toEqual(["Attention", "Z", "Many", "A", "B"]);
  });
  it("assigns row tiers to every state and excludes closed cards", () => {
    expect(["needs_input", "stuck", "review", "working", "limit", "done", "parking", "closed"].map((state) => projectRowTier(state as KanbanDashboardEntry["state"])))
      .toEqual(["attention", "attention", "inProgress", "inProgress", "inProgress", "waitingClose", "notStarted", null]);
  });
  it("keeps parking-only and done-only projects active and closed-only projects idle", () => {
    const entries = [identified("p", "parking"), identified("d", "done"), identified("c", "closed")];
    const result = splitProjects([project("Parking", ["p"]), project("Done", ["d"]), project("Closed", ["c"])], entries);
    expect(result.active.map((p) => p.project.name)).toEqual(["Done", "Parking"]);
    expect(result.active.map(({ attention, inProgress, waitingClose, notStarted }) => ({ attention, inProgress, waitingClose, notStarted })))
      .toEqual([{ attention: 0, inProgress: 0, waitingClose: 1, notStarted: 0 }, { attention: 0, inProgress: 0, waitingClose: 0, notStarted: 1 }]);
    expect(result.idle.map((p) => p.name)).toEqual(["Closed"]);
  });
  it("sorts mixed rows and panels by tier counts before name", () => {
    const entries = [identified("p", "parking", 99), identified("p2", "parking", 100), identified("d", "done", 20), identified("d2", "done", 10), identified("w", "working"), identified("r", "review"), identified("s", "stuck"), identified("i", "needs_input"), identified("l", "limit"), identified("c", "closed")];
    const result = splitProjects([
      project("Mixed", entries.map((e) => e.card.id)), project("Z work", ["w"]),
      project("A done", ["d", "d2", "p", "p2"]), project("Z done", ["d", "p"]),
      project("B done", ["d"]), project("A parking", ["p"]), project("Z parking", ["p", "p2"]),
      project("A tie", ["d"]),
    ], entries);
    expect(result.active.map((p) => p.project.name)).toEqual(["Mixed", "Z work", "A done", "Z done", "A tie", "B done", "Z parking", "A parking"]);
    expect(result.active[0]!.rows.map((r) => r.entry.card.id)).toEqual(["i", "s", "r", "w", "l", "d", "d2", "p2", "p"]);
    expect(result.active[0]).toMatchObject({ attention: 2, inProgress: 3, waitingClose: 2, notStarted: 2 });
  });
  it("excludes parking before dispatcher filtering, fallback and empty detection", () => {
    const parking = identified("p", "parking");
    parking.card.origin = "dispatcher";
    const visible = (entries: KanbanDashboardEntry[]) => DASHBOARD_GROUPS.flatMap((group) => groupEntries(entries, now)[group]);
    expect(filterByOrigin(visible([parking]), true)).toEqual({ entries: [], fellBack: false });
    const working = identified("w", "working");
    expect(filterByOrigin(visible([parking, working]), true)).toEqual({ entries: [working], fellBack: true });
    expect(filterByOrigin(visible([parking, working]), false).entries).toEqual([working]);
  });
  it("uses resume time fallbacks and only includes resume times for limit rows", () => {
    const card = (limit?: Partial<NonNullable<KanbanCard["limit"]>> | null) => ({ limit } as KanbanCard);
    expect(resumeTime(card({ resume_at: 0, resets_at: 20 }))).toBe(0);
    expect(resumeTime(card({ resume_at: null, resets_at: 20 }))).toBe(20);
    expect(resumeTime(card({ resume_at: null, resets_at: null }))).toBeNull();
    expect(resumeTime(card(null))).toBeNull();
    expect(resumeTime(card())).toBeNull();
    const working = { ...identified("w", "working"), card: { ...identified("w", "working").card, ...card({ resume_at: 20 }) } };
    const limit = { ...working, state: "limit" as const };
    expect(splitProjects([project("P", ["w"])], [working]).active[0]!.rows[0]!.resumeAt).toBeNull();
    expect(splitProjects([project("P", ["w"])], [limit]).active[0]!.rows[0]!.resumeAt).toBe(20);
  });
  it("summarizes the first nonempty progress line or returns null", () => {
    const work = identified("w", "working");
    const summary = (text?: string) => splitProjects([project("P", ["w"])], [{ ...work, progress: text === undefined ? null : { text } as NonNullable<KanbanDashboardEntry["progress"]> }]).active[0]!.rows[0]!.summary;
    expect(summary("\n First \nSecond")).toBe("First");
    expect(summary(" \n")).toBeNull();
    expect(summary()).toBeNull();
  });
  it("tallies running services and uses the first supplied URL before local-only fallback", () => {
    const local = service("stopped", { href: null, reason: "this_pc_only" });
    const none = service("unknown", { href: null, reason: "no_url" });
    const publicService = service("running", { href: "https://example.test/", via: "public" });
    expect(serviceTally([local, none, publicService])).toEqual({ running: 1, total: 3 });
    expect(serviceTally([])).toEqual({ running: 0, total: 0 });
    expect(projectOpenLink([local, publicService, service("running", { href: "https://second.test/", via: "configured" })])).toEqual({ href: "https://example.test/" });
    expect(projectOpenLink([none, local])).toEqual({ localOnly: true });
    expect(projectOpenLink([none])).toBeNull();
    expect(projectOpenLink([])).toBeNull();
  });
});

it("returns trimmed project context or null for missing or blank summaries", () => {
  expect(projectSummary({ summary: "  Project context \n" })).toBe("Project context");
  expect(projectSummary({ summary: null })).toBeNull();
  expect(projectSummary({ summary: " \n\t" })).toBeNull();
  expect(projectSummary({} as KanbanDashboardProject)).toBeNull();
});
