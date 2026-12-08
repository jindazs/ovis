import { describe, expect, it } from "bun:test";
import { parkingTitle, type DispatcherInfo, type KanbanDashboard, type KanbanDashboardEntry, type KanbanProjectStatus } from "../../shared/kanban.ts";
import type { ConversationTurn } from "../../shared/protocol.ts";
import { assistantRevision, buildHomeRows, chosenDispatcher, clampSplit, detectApproval, homeLayout, homeMark, HOME_IDLE_FOLD_MS, isHomeIdle, sortHomeRows, startsAtHome } from "./home.ts";
const entry = (state: KanbanDashboardEntry["state"], awaiting = false, column: KanbanDashboardEntry["card"]["column"] = "active"): KanbanDashboardEntry => ({ state, updated_at: 0, card: { id: state, title: state, column, awaiting_approval: awaiting } } as KanbanDashboardEntry);
const turn = (text: string, role: "assistant" | "user" = "assistant"): ConversationTurn => ({ role, ts: null, parts: [{ kind: "text", text }] });
const project = (name: string, ids: string[]): KanbanProjectStatus => ({ name, key: name, card_ids: ids, request: null, recent_closed: [] } as unknown as KanbanProjectStatus);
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
  it("returns the explicit request only while the latest assistant is stopped", () => {
    for (const status of ["idle", "done", "blocked"]) expect(detectApproval([turn("Summary\n【承認依頼】 Merge this？")], status)).toBe("Merge this");
    for (const status of ["working", "unknown", null, undefined]) expect(detectApproval([turn("【承認依頼】 Merge this")], status)).toBeNull();
    expect(detectApproval([turn("【承認依頼】 Merge"), turn("Now do it", "user")], "idle")).toBeNull();
    expect(detectApproval([turn("【承認依頼】 Merge"), turn("Done")], "idle")).toBeNull();
    expect(detectApproval([], "idle")).toBeNull();
    expect(detectApproval([{ role: "assistant", ts: null, parts: [{ kind: "thinking", text: "【承認依頼】 Merge" }] }], "idle")).toBeNull();
  });
  it("trims request punctuation and cuts only bodies longer than 200 characters", () => {
    expect(detectApproval([turn("【承認依頼】Merge this ？")], "idle")).toBe("Merge this");
    expect(detectApproval([turn("【承認依頼】Merge ? !")], "idle")).toBe("Merge");
    expect(detectApproval([turn("【承認依頼】 \t Merge this？?。.!！ \t")], "idle")).toBe("Merge this");
    expect(detectApproval([turn("【承認依頼】Merge?")], "idle")).toBe("Merge");
    expect(detectApproval([turn("【承認依頼】" + "あ".repeat(200))], "idle")).toBe("あ".repeat(200));
    expect(detectApproval([turn("【承認依頼】" + "あ".repeat(201) + "？")], "idle")).toBe("あ".repeat(200) + "…");
  });
  it("uses the last marker line and accepts only spaces and tabs before it", () => {
    expect(detectApproval([turn("【承認依頼】 First\n \t【承認依頼】 Last？\nOther text")], "idle")).toBe("Last");
    expect(detectApproval([turn("【承認依頼】 First\n【承認依頼】")], "idle")).toBeNull();
    for (const text of ["次は【承認依頼】を付けます", "\u00a0【承認依頼】 Merge", "【承認依頼】", "【承認依頼】 \t", "【承認依頼】？?!。！."]) expect(detectApproval([turn(text)], "idle")).toBeNull();
  });
  it("ignores approval words and questions without a marker", () => {
    for (const text of ["承認待ち", "承認しました", "承認待ちの要約も消しました", "よろしいですか？", "Shall I proceed?"]) expect(detectApproval([turn(text)], "idle")).toBeNull();
  });
  it("tracks assistant changes without marking user-only changes as unread", () => {
    expect(assistantRevision([])).toBe("");
    expect(assistantRevision([turn("a")])).not.toBe(assistantRevision([turn("ab")]));
    expect(assistantRevision([turn("a")])).toBe(assistantRevision([turn("a"), turn("user", "user")]));
  });
});
