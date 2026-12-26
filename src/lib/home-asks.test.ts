import { describe, expect, it } from "bun:test";
import type { KanbanUserAsk } from "../../shared/kanban.ts";
import type { HomeRow } from "./home.ts";
import { filterHomeRows, homeNeedsCheck, homeInProgress, openHomeAsks, prioritizeAsks, retainHomeOrder, sortHomeAskRows } from "./home-asks.ts";
const ask = (id: number, blocking = false, created_at = id): KanbanUserAsk => ({ id, blocking, created_at, state: "open" } as KanbanUserAsk);
const row = (key: string, asks: KanbanUserAsk[] = [], working = false, tier = 5): HomeRow => ({ project: { key, name: key, status: { asks, attention_count: asks.filter((ask) => ask.state === "open").length } }, cards: working ? [{ mark: "working" }] : [], group: working ? 0 : 2, tier, updated_at: 0, parked: [] } as unknown as HomeRow);
describe("Home asks projection", () => {
  it("prioritizes blocking then oldest asks with deterministic ties without mutating", () => {
    const asks = [ask(4), ask(2, true, 10), ask(1, true, 10), ask(3, false, 1)];
    expect(prioritizeAsks(asks).map((ask) => ask.id)).toEqual([1, 2, 3, 4]);
    expect(asks[0]!.id).toBe(4);
    expect(openHomeAsks(row("A", [...asks, { ...ask(5, true), state: "answered" }])).map((ask) => ask.id)).toEqual([1, 2, 3, 4]);
  });
  it("sorts ask projects, in-progress, then existing tiers; filters by server attention", () => {
    const rows = [row("Other"), row("Working", [], true, 3), row("Question", [ask(1)]), row("Blocking", [ask(2, true)]), row("Review", [], true, 2)];
    expect(sortHomeAskRows(rows).map((row) => row.project.key)).toEqual(["Blocking", "Question", "Review", "Working", "Other"]);
    expect(filterHomeRows(rows, "progress").map((row) => row.project.key)).toEqual(["Working", "Review"]);
    rows[2]!.project.status!.attention_count = 0;
    expect(filterHomeRows(rows, "waiting").map((row) => row.project.key)).toEqual(["Blocking"]);
    expect(filterHomeRows(rows, "all")).toHaveLength(5);
    expect(homeInProgress({ ...row("Done"), cards: [{ mark: "done" } as never] })).toBe(false);
    expect(filterHomeRows([{ ...row("Legacy"), project: { key: "Legacy" } as never }], "waiting")).toEqual([]);
  });
  it("sorts open asks before check projects before in-progress and keeps check out of attention", () => {
    const flagged = row("Flagged"); flagged.project.status!.flags = ["stale_report", "followup_due"];
    const both = row("Ask and flag", [ask(5)]); both.project.status!.flags = ["todo_without_next"];
    const rows = [row("Other"), row("Working", [], true), flagged, both, row("Ask", [ask(1)])];
    expect(sortHomeAskRows(rows).map((row) => row.project.key)).toEqual(["Ask", "Ask and flag", "Flagged", "Working", "Other"]);
    expect(filterHomeRows(rows, "check").map((row) => row.project.key)).toEqual(["Flagged", "Ask and flag"]);
    expect(filterHomeRows(rows, "waiting").map((row) => row.project.key)).toEqual(["Ask and flag", "Ask"]);
    expect(homeNeedsCheck(row("Old server"))).toBe(false);
    expect(homeNeedsCheck({ ...row("No status"), project: { key: "old" } as never })).toBe(false);
    expect(retainHomeOrder(sortHomeAskRows(rows), ["Other", "Working", "Flagged", "Ask and flag", "Ask"], true).map((row) => row.project.key)).toEqual(rows.map((row) => row.project.key));
  });
  it("retains positions while frozen, appends additions and removes missing rows", () => {
    const rows = [row("B"), row("C"), row("A")];
    expect(retainHomeOrder(rows, ["A", "Removed", "B"], true).map((row) => row.project.key)).toEqual(["A", "B", "C"]);
    expect(retainHomeOrder(rows, ["A", "B"], false)).toEqual(rows);
  });
});
