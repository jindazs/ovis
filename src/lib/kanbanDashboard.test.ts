import { describe, expect, it } from "bun:test";
import type { KanbanCard, KanbanDashboardEntry } from "../../shared/kanban.ts";
import { DASHBOARD_GROUPS, entryProject, filterByOrigin, formatElapsed, groupEntries, progressSummary, titleWithoutProject } from "./kanbanDashboard.ts";

const now = 20 * 86_400_000;
const entry = (state: KanbanDashboardEntry["state"], patch: Partial<KanbanCard> = {}, updated = 0): KanbanDashboardEntry => ({
  card: { title: "Task", origin: null, closed_at: now, ...patch } as KanbanCard,
  state, updated_at: updated, started_at: 0, elapsed_ms: 0, lead: null, implementer: null, progress: null, git: null,
});

describe("dashboard helpers", () => {
  it("groups states in priority order, newest first, and cuts closed cards at seven days", () => {
    const groups = groupEntries([entry("closed", { closed_at: now - 7 * 86_400_000 - 1 }), entry("closed", { closed_at: now - 7 * 86_400_000 }), entry("done"), entry("review"), entry("working"), entry("limit"), entry("stuck", {}, 1), entry("needs_input", {}, 2)], now);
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
