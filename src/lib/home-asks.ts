/** Pure ask priority, filtering and stable project ordering for Home. */
import type { KanbanUserAsk } from "../../shared/kanban.ts";
import { sortHomeRows, type HomeRow } from "./home.ts";

export type HomeFilter = "all" | "waiting" | "check" | "progress";
export const prioritizeAsks = (asks: readonly KanbanUserAsk[]): KanbanUserAsk[] => [...asks].sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.created_at - b.created_at || a.id - b.id);
export const openHomeAsks = (row: HomeRow): KanbanUserAsk[] => prioritizeAsks(row.project.status?.asks.filter((ask) => ask.state === "open") ?? []);
export const homeNeedsCheck = (row: HomeRow): boolean => (row.project.status?.flags?.length ?? 0) > 0;
export const homeInProgress = (row: HomeRow): boolean => row.cards.some(({ mark }) => mark !== "done");
export const filterHomeRows = (rows: readonly HomeRow[], filter: HomeFilter): HomeRow[] => rows.filter((row) => filter === "all" || (filter === "waiting" ? (row.project.status?.attention_count ?? 0) > 0 : filter === "check" ? homeNeedsCheck(row) : homeInProgress(row)));
export function sortHomeAskRows(rows: readonly HomeRow[]): HomeRow[] {
  return sortHomeRows(rows).sort((a, b) => {
    const aa = openHomeAsks(a)[0], bb = openHomeAsks(b)[0];
    if (aa && bb) return Number(bb.blocking) - Number(aa.blocking) || aa.created_at - bb.created_at || aa.id - bb.id;
    return Number(Boolean(bb)) - Number(Boolean(aa)) || Number(homeNeedsCheck(b)) - Number(homeNeedsCheck(a)) || Number(homeInProgress(b)) - Number(homeInProgress(a));
  });
}
/** Retain previous positions while interacting; new projects append and removed projects disappear. */
export function retainHomeOrder(rows: readonly HomeRow[], previous: readonly string[], frozen: boolean): HomeRow[] {
  if (!frozen) return [...rows];
  const rank = new Map(previous.map((key, index) => [key, index]));
  return [...rows].sort((a, b) => (rank.get(a.project.key) ?? Infinity) - (rank.get(b.project.key) ?? Infinity));
}
