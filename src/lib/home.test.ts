import { describe, expect, it } from "bun:test";
import { parkingTitle, type DispatcherInfo, type KanbanDashboard, type KanbanDashboardEntry, type KanbanDashboardProject } from "../../shared/kanban.ts";
import type { ConversationPart, ConversationTurn } from "../../shared/protocol.ts";
import { assistantRevision, buildHomeRows, chosenDispatcher, clampSplit, homeTranscriptItems, homeLayout, homeMark, homeFollowupDate, homeFollowupDue, HOME_IDLE_FOLD_MS, isHomeIdle, sortHomeRows, startsAtHome } from "./home.ts";
const entry = (state: KanbanDashboardEntry["state"], awaiting = false, column: KanbanDashboardEntry["card"]["column"] = "active"): KanbanDashboardEntry => ({ state, updated_at: 0, card: { id: state, title: state, column, awaiting_approval: awaiting } } as KanbanDashboardEntry);
const turn = (text: string, role: "assistant" | "user" = "assistant"): ConversationTurn => ({ role, ts: null, parts: [{ kind: "text", text }] });
const project = (name: string, ids: string[]): KanbanDashboardProject => ({ name, key: name, card_ids: ids, request: null, recent_closed: [] } as unknown as KanbanDashboardProject);
describe("Home projection", () => {
  it("preserves deep-link entry and switches layout at 900px", () => {
    expect(startsAtHome("")).toBe(true);
    for (const query of ["?ws=w1", "?pane=p", "?view=terminal", "?view=chat", "?settings=usage", "?new=workspace", "?machine=other", "?sidebar=shown", "?file=/tmp/file"]) expect(startsAtHome(query)).toBe(false);
    expect([390, 820, 899, 900, 1280].map(homeLayout)).toEqual(["tabs", "tabs", "tabs", "split", "split"]);
    expect([-1, 0.3, 0.5, 0.7, 2, NaN, Infinity].map(clampSplit)).toEqual([0.3, 0.3, 0.5, 0.7, 0.7, 0.5, 0.5]);
  });
  it("gives approval priority in every listed open column and omits parking and closed", () => {
    expect(homeMark(entry("stuck", true))).toBe("approval");
    expect(homeMark(entry("done", true, "done"))).toBe("approval");
    expect(homeMark(entry("parking", true, "parking"))).toBeNull();
    expect(homeMark(entry("closed", true, "closed"))).toBeNull();
    expect(["stuck", "needs_input", "review", "working", "limit", "done"].map((state) => homeMark(entry(state as KanbanDashboardEntry["state"])))).toEqual(["stopped", "stopped", "review", "working", "working", "done"]);
  });
  it("builds rows by server membership, sorts priorities, and keeps request/recent facts", () => {
    const entries = [entry("working"), entry("review"), entry("needs_input"), entry("done", false, "done"), entry("approval" as "review", true), entry("parking", false, "parking")];
    const projects = [project("Working", ["working"]), project("Review", ["review"]), project("Stopped", ["needs_input"]), project("Idle", ["done", "parking"]), project("Approval", ["approval"]), project("Empty", [])];
    projects[0]!.request = { summary: "Current request", updated_at: 10 };
    projects[0]!.recent_closed = [{ id: "closed", title: "Shipped", closed_at: 20 }];
    const rows = buildHomeRows({ entries, projects } as KanbanDashboard);
    expect(rows.map((row) => row.project.name)).toEqual(["Approval", "Stopped", "Review", "Working", "Idle", "Empty"]);
    expect(rows.map((row) => row.tier)).toEqual([0, 1, 2, 3, 4, 6]);
    expect(rows[4]!.cards.map((card) => card.mark)).toEqual(["done"]);
    expect(rows[3]!.project).toBe(projects[0]!);
    expect(sortHomeRows([...rows].reverse())).toEqual(rows);
    expect(rows[0]!.project.name).toBe("Approval");
  });
  it("orders projects within a tier by latest activity, then name, without hiding done-only work", () => {
    const entries = ["Alpha", "Zulu", "Recent", "Requested", "Done"].map((name) => ({ ...entry(name === "Done" ? "done" : "working", false, name === "Done" ? "done" : "active"), card: { ...entry("working").card, id: name, column: name === "Done" ? "done" as const : "active" as const }, updated_at: name === "Recent" ? 20 : 10 }));
    const projects = entries.map(({ card }) => project(card.id, [card.id]));
    projects[3]!.request = { summary: "Latest project request", updated_at: 30 };
    projects.push(project("Quiet", []));
    const rows = buildHomeRows({ entries, projects } as KanbanDashboard);
    expect(rows.map((row) => row.project.name)).toEqual(["Requested", "Recent", "Alpha", "Zulu", "Done", "Quiet"]);
    expect(rows.map((row) => row.tier)).toEqual([3, 3, 3, 3, 4, 6]);
    expect(rows[4]!.cards[0]!.mark).toBe("done");
    expect(rows.filter((row) => row.tier === 6).map((row) => row.project.name)).toEqual(["Quiet"]);
  });
  it("folds at exactly 30 days or without activity, but keeps old open cards visible", () => {
    const now = 40 * 24 * 60 * 60 * 1000, day = HOME_IDLE_FOLD_MS / 30;
    for (const [age, idle] of [[29, false], [30, true], [31, true]] as const) {
      const p = { ...project(`${age}`, []), last_activity_at: now - age * day };
      expect(isHomeIdle(p, now)).toBe(idle);
      expect(buildHomeRows({ entries: [], projects: [p], generated_at: now } as unknown as KanbanDashboard)[0]!.tier).toBe(idle ? 6 : 5);
    }
    expect(isHomeIdle({ ...project("None", []), last_activity_at: null }, now)).toBe(true);
    expect(isHomeIdle(project("Legacy", []), now)).toBe(true);
    const p = { ...project("Old open", ["working"]), last_activity_at: 0 };
    expect(buildHomeRows({ entries: [entry("working")], projects: [p], generated_at: now } as unknown as KanbanDashboard)[0]!.tier).toBe(3);
  });
  it("orders all seven tiers and recent empty projects by last activity", () => {
    const now = HOME_IDLE_FOLD_MS * 2;
    const entries = [entry("review", true), entry("stuck"), entry("review"), entry("working"), entry("done", false, "done")];
    entries[0] = { ...entries[0]!, card: { ...entries[0]!.card, id: "approval" } };
    const projects = entries.map(({ card }) => ({ ...project(card.id, [card.id]), last_activity_at: 0 }));
    projects.push({ ...project("Older", []), last_activity_at: now - 20 }, { ...project("Newer", []), last_activity_at: now - 10 }, { ...project("Idle", []), last_activity_at: 0 });
    const rows = buildHomeRows({ entries, projects: projects.reverse(), generated_at: now } as KanbanDashboard);
    expect(rows.map((row) => row.tier)).toEqual([0, 1, 2, 3, 4, 5, 5, 6]);
    expect(rows.slice(5, 7).map((row) => [row.project.name, row.updated_at])).toEqual([["Newer", now - 10], ["Older", now - 20]]);
  });
  it("orders a tier by a card's newer progress or commit time over the project's last activity", () => {
    const now = HOME_IDLE_FOLD_MS * 2;
    const committed = { ...entry("working"), updated_at: now - 10, card: { ...entry("working").card, id: "committed" } };
    const edited = { ...entry("working"), updated_at: now - 30, card: { ...entry("working").card, id: "edited" } };
    const projects = [{ ...project("Edited", ["edited"]), last_activity_at: now - 20 }, { ...project("Committed", ["committed"]), last_activity_at: now - 40 }];
    const rows = buildHomeRows({ entries: [edited, committed], projects, generated_at: now } as unknown as KanbanDashboard);
    expect(rows.map((row) => [row.project.name, row.tier, row.updated_at])).toEqual([["Committed", 3, now - 10], ["Edited", 3, now - 20]]);
  });
  it("shortens parked titles by their leading bracket prefixes only", () => {
    expect(parkingTitle("[Knolba][パーキング] Offline sync")).toBe("Offline sync");
    expect(parkingTitle(" ［RawPrep］ 【パーキングロット: 後日】 [parking]  Batch export ")).toBe("Batch export");
    expect(parkingTitle("Fix [x] in the middle")).toBe("Fix [x] in the middle");
    expect(parkingTitle("[Knolba][パーキング]")).toBe("[Knolba][パーキング]");
    expect(parkingTitle("[unclosed Title")).toBe("[unclosed Title");
  });
  it("lists a parking-only project after working ones, never folded, without counting parked cards as activity", () => {
    const now = HOME_IDLE_FOLD_MS * 2;
    const parked = [{ id: "idea", title: "[P][パーキング] Idea", short_title: "Idea", created_at: now - 1, updated_at: now - 1 }];
    const rows = buildHomeRows({ entries: [entry("parking", false, "parking"), entry("working")], generated_at: now, projects: [
      { ...project("Parked only", ["parking"]), last_activity_at: null, parked },
      { ...project("Quiet", []), last_activity_at: now - 10 },
      { ...project("Legacy", []), last_activity_at: null },
      { ...project("Busy", ["working"]), last_activity_at: 0, parked },
    ] } as unknown as KanbanDashboard);
    expect(rows.map((row) => [row.project.name, row.group, row.tier, row.parked.length])).toEqual([["Busy", 0, 3, 1], ["Parked only", 1, 5, 1], ["Quiet", 2, 5, 0], ["Legacy", 2, 6, 0]]);
    expect(rows[1]!.cards).toEqual([]);
    expect(rows[1]!.updated_at).toBe(0);
  });
  it("orders parking-only projects by their newest parked card, then name", () => {
    const now = HOME_IDLE_FOLD_MS * 2;
    const idea = (id: string, updated_at: number) => ({ id, title: id, short_title: id, created_at: 0, updated_at });
    const rows = buildHomeRows({ entries: [], generated_at: now, projects: [
      { ...project("Old ideas", []), last_activity_at: now - 1, parked: [idea("a", 10)] },
      { ...project("Zulu", []), last_activity_at: null, parked: [idea("b", 5), idea("c", 30)] },
      { ...project("Alpha", []), last_activity_at: null, parked: [idea("d", 30)] },
    ] } as unknown as KanbanDashboard);
    expect(rows.map((row) => [row.project.name, row.group])).toEqual([["Alpha", 1], ["Zulu", 1], ["Old ideas", 1]]);
  });
  it("orders other projects by activity then name, idle ones last", () => {
    const now = HOME_IDLE_FOLD_MS * 2;
    const rows = buildHomeRows({ entries: [], generated_at: now, projects: [
      { ...project("Idle", []), last_activity_at: 0 },
      { ...project("Beta", []), last_activity_at: now - 10 },
      { ...project("Alpha", []), last_activity_at: now - 10 },
      { ...project("Newest", []), last_activity_at: now - 1 },
    ] } as unknown as KanbanDashboard);
    expect(rows.map((row) => [row.project.name, row.group, row.tier])).toEqual([["Newest", 2, 5], ["Alpha", 2, 5], ["Beta", 2, 5], ["Idle", 2, 6]]);
  });
  it("sorts a project's cards by priority then recency", () => {
    const entries = [entry("working"), entry("review"), { ...entry("review"), updated_at: 2, card: { ...entry("review").card, id: "new" } }, entry("needs_input")];
    const rows = buildHomeRows({ entries, projects: [project("P", ["working", "review", "new", "needs_input"])] } as KanbanDashboard);
    expect(rows[0]!.cards.map(({ entry }) => entry.card.id)).toEqual(["needs_input", "new", "review", "working"]);
  });
});
describe("Home dispatcher and approval", () => {
  it("honours only remembered ambiguous candidates and otherwise uses server selection", () => {
    const info = { state: "ambiguous", pane_id: null, candidates: [{ pane_id: "fake:p1" }] } as DispatcherInfo;
    expect(chosenDispatcher(info, "fake:p1")).toBe("fake:p1");
    expect(chosenDispatcher(info, "gone")).toBeNull();
    expect(chosenDispatcher({ ...info, state: "detected", pane_id: "found" }, "fake:p1")).toBe("found");
    expect(chosenDispatcher({ ...info, state: "missing" }, "fake:p1")).toBeNull();
  });
  it("tracks assistant changes without marking user-only changes as unread", () => {
    expect(assistantRevision([])).toBe("");
    expect(assistantRevision([turn("a")])).not.toBe(assistantRevision([turn("ab")]));
    expect(assistantRevision([turn("a")])).toBe(assistantRevision([turn("a"), turn("user", "user")]));
  });
});

describe("Home transcript items", () => {
  const user = (...parts: ConversationPart[]): ConversationTurn => ({ role: "user", ts: "fixture", parts });
  const image: ConversationPart = { kind: "image", media_type: "image/jpeg", ref: "fixture-image" };
  const tool: ConversationPart = { kind: "tool", name: "Read", summary: "", input: "", output: "" };
  it("folds every non-message user case with short summaries", () => {
    const items = homeTranscriptItems([
      user({ kind: "task_result", tasks: [{ id: "task", title: "Check app", agent: null, model: null, status: "completed", duration_ms: null, turns: null, tool_calls: null, tokens: null, result: "done" }] }),
      user({ kind: "notice", source: "runtime", text: "First line\nSecond line" }),
      user({ kind: "compact", text: "Summary" }), user(), user({ kind: "text", text: "  " }),
      user({ kind: "text", text: "<system-reminder>Internal</system-reminder>" }),
      user({ kind: "text", text: " <system-reminder>First</system-reminder>\n<task-notification>Second</task-notification> " }),
      user({ kind: "goal_wait", due_at: "later", waiting_on: { tasks: 1, monitors: 0, terminals: 0, dags: 0, cells: 0 } }),
    ]);
    expect(items).toHaveLength(1);
    const item = items[0]!;
    if (item.kind !== "activity") throw new Error("Expected activity");
    expect(item.entries).toHaveLength(8);
    expect(item.entries.every((entry) => entry.kind === "notice")).toBe(true);
    expect(item.entries[0]!.summary).toBe("Check app · completed");
    expect(item.entries[1]!.summary).toBe("runtime · First line");
    expect(item.entries[2]!.fallback).toBe("compact");
    expect(item.entries[7]!.fallback).toBe("waiting");
    const long = homeTranscriptItems([user({ kind: "notice", text: "x".repeat(500) })])[0]!;
    expect(long.kind === "activity" && long.entries[0]!.summary.length).toBe(158);
  });
  it("preserves short replies, paste paths, inline tags, incomplete wrappers and user images", () => {
    const turns = ["ok", "1", "@.ovis/paste-fixture.jpg", "Mention <system-reminder> inline", "<system-reminder>unclosed", "<a>mismatched</b>", "<a>notice</a> real words"].map((text) => user({ kind: "text", text }));
    turns.push(user(image), user(image, { kind: "text", text: "Look here" }), user(image, { kind: "text", text: "<system-reminder>image</system-reminder>" }));
    const items = homeTranscriptItems(turns);
    expect(items.map((item) => item.kind)).toEqual(turns.map(() => "message"));
    expect(items.map((item) => item.kind === "message" && item.turn)).toEqual(turns);
  });
  it("keeps ordinary HTML messages and folds only known harness wrappers", () => {
    for (const text of ["<div>foo</div>", "<b>重要</b>", "<a>notice</a>", '<div><system-reminder>notice</system-reminder></div>', '<task-notification id="task">notice</task-notification> real words', '<omo->notice</omo->']) {
      expect(homeTranscriptItems([user({ kind: "text", text })])[0]!.kind).toBe("message");
    }
    const tags = [
      "system-reminder", "task-notification", "local-command-stdout", "local-command-stderr", "local-command-caveat",
      "command-name", "command-message", "command-args", "user-prompt-submit-hook", "bash-input", "bash-stdout", "bash-stderr",
      "recalled-memory", "memory_notice", "goal_stall_check", "system-interrupt", "environment_context",
      "ultrawork-mode", "kibitzer-wake", "kibitzer-seed", "kibitzer-reseed", "peer_message", "omo-task-123",
    ];
    const wrappers = tags.map((tag) => `<${tag}>notice</${tag}>`);
    wrappers.push('<task-notification id="task-123">notice</task-notification>');
    for (const text of [...wrappers, wrappers.join("\n ")]) {
      expect(homeTranscriptItems([user({ kind: "text", text })])[0]!.kind).toBe("activity");
    }
  });
  it("groups assistant tool/thinking/skill/empty turns and shell commands across adjacent activity", () => {
    const assistant = (...parts: ConversationPart[]): ConversationTurn => ({ role: "assistant", ts: null, parts });
    const turns = [assistant(tool, { ...tool, name: "Bash" }, { kind: "thinking", text: "Thinking" }), assistant({ kind: "thinking", text: "Thinking" }), assistant({ kind: "skill", skill: { name: "Review", evidence: "invocation", status: "requested" } }), assistant(), user({ kind: "shell", command: "pwd" })];
    const items = homeTranscriptItems(turns);
    expect(items).toHaveLength(1);
    const group = items[0]!;
    if (group.kind !== "activity") throw new Error("Expected activity");
    expect(group.entries.map((entry) => entry.kind)).toEqual(["tools", "tools", "tools", "tools", "shell"]);
    expect(group.entries[0]).toEqual({ kind: "tools", summary: "Read, Bash", count: 2 });
    expect(group.entries[4]!.summary).toBe("$ pwd");
    expect(homeTranscriptItems([...turns, assistant(tool)])[0]).toMatchObject({ key: group.key });
    expect(homeTranscriptItems([...turns, turn("ok", "user"), assistant(tool)]).map((item) => item.kind)).toEqual(["activity", "message", "activity"]);
    expect(homeTranscriptItems([])).toEqual([]);
  });
});

describe("Home follow-ups and check activity", () => {
  it("keeps flagged projects out of the idle tier even with no activity", () => {
    const checked = project("Checked", []);
    checked.status = { goal: null, report: null, next: null, reported_at: null, asks: [], attention_count: 0, answered_unhandled: false, flags: ["stale_report"] };
    expect(isHomeIdle(checked, HOME_IDLE_FOLD_MS * 2)).toBe(false);
    expect(buildHomeRows({ entries: [], projects: [checked], generated_at: HOME_IDLE_FOLD_MS * 2 } as unknown as KanbanDashboard)[0]!.tier).toBe(5);
    checked.status!.flags = [];
    expect(isHomeIdle(checked, HOME_IDLE_FOLD_MS * 2)).toBe(true);
  });
  it("parses date-only strings locally and compares against generated time at midnight", () => {
    const date = homeFollowupDate("2026-12-30");
    expect([date.getFullYear(), date.getMonth(), date.getDate(), date.getHours()]).toEqual([2026, 11, 30, 0]);
    const item = { state: "open", due_date: "2026-12-30" } as Parameters<typeof homeFollowupDue>[0];
    expect(homeFollowupDue(item, date.getTime() - 1)).toBe(false);
    expect(homeFollowupDue(item, date.getTime())).toBe(true);
    expect(homeFollowupDue(item, date.getTime() + 1)).toBe(true);
    expect(homeFollowupDue({ ...item, state: "done" }, date.getTime())).toBe(false);
    expect(homeFollowupDue({ ...item, state: "dropped" }, date.getTime())).toBe(false);
    expect(homeFollowupDate("0001-01-01").getFullYear()).toBe(1);
  });
});
