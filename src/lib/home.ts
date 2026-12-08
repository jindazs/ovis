/** Pure Home projection and responsive layout, shared by the screen and its tests. */
import type { DispatcherInfo, KanbanDashboard, KanbanDashboardEntry, KanbanParkedCard, KanbanProjectStatus } from "../../shared/kanban.ts";
import type { ConversationTurn } from "../../shared/protocol.ts";
import { linksSomewhere } from "./deepLink.ts";

export const homeLayout = (width: number): "split" | "tabs" => width >= 900 ? "split" : "tabs";
export const clampSplit = (ratio: number): number => Number.isFinite(ratio) ? Math.min(0.7, Math.max(0.3, ratio)) : 0.5;
export const startsAtHome = (search: string): boolean => !linksSomewhere(search);
export type HomeMark = "approval" | "stopped" | "review" | "working" | "done";
export interface HomeCard { entry: KanbanDashboardEntry; mark: HomeMark }
/** group: 0 open cards, 1 parked cards only, 2 the rest; tier orders marks in group 0, and is 6 only for a folded group-2 row. */
export interface HomeRow { project: KanbanProjectStatus; cards: HomeCard[]; parked: KanbanParkedCard[]; group: 0 | 1 | 2; tier: number; updated_at: number }
/** Parked titles shown before "n more"; parked cards never raise a row's tier or count as activity. */
export const HOME_PARKED_SHOWN = 3;
const priority: Record<HomeMark, number> = { approval: 0, stopped: 1, review: 2, working: 3, done: 4 };
export function homeMark(entry: KanbanDashboardEntry): HomeMark | null {
  if (entry.card.column === "closed" || entry.card.column === "parking") return null;
  if (entry.card.awaiting_approval) return "approval";
  if (entry.state === "stuck" || entry.state === "needs_input") return "stopped";
  if (entry.state === "review") return "review";
  if (entry.state === "working" || entry.state === "limit") return "working";
  return "done";
}
/** Group 1 sorts by its newest parked card, since parked cards are not project activity. */
const sortedAt = (row: HomeRow): number => row.group === 1 ? Math.max(...row.parked.map((card) => card.updated_at)) : row.updated_at;
export function sortHomeRows(rows: readonly HomeRow[]): HomeRow[] {
  return [...rows].sort((a, b) => a.group - b.group || a.tier - b.tier || sortedAt(b) - sortedAt(a) || a.project.name.localeCompare(b.project.name));
}
export const HOME_IDLE_FOLD_MS = 30 * 24 * 60 * 60 * 1000;
export function isHomeIdle(project: KanbanProjectStatus, now: number): boolean {
  return project.last_activity_at == null || now - project.last_activity_at >= HOME_IDLE_FOLD_MS;
}
export function buildHomeRows(dashboard: KanbanDashboard, now = dashboard.generated_at): HomeRow[] {
  return sortHomeRows(dashboard.projects.map((project) => {
    const ids = new Set(project.card_ids);
    const cards = dashboard.entries.flatMap((entry): HomeCard[] => {
      const mark = homeMark(entry);
      return ids.has(entry.card.id) && mark ? [{ entry, mark }] : [];
    }).sort((a, b) => priority[a.mark] - priority[b.mark] || b.entry.updated_at - a.entry.updated_at);
    const parked = project.parked ?? [], group = cards.length > 0 ? 0 : parked.length > 0 ? 1 : 2;
    return { project, cards, parked, group, tier: cards.reduce((tier, card) => Math.min(tier, priority[card.mark]), group === 2 && isHomeIdle(project, now) ? 6 : 5),
      updated_at: Math.max(project.last_activity_at ?? 0, project.request?.updated_at ?? 0, ...(project.recent_closed ?? []).map((card) => card.closed_at), ...cards.map(({ entry }) => entry.updated_at)) };
  }));
}
export const turnText = (turn: ConversationTurn): string => turn.parts.flatMap((part) => part.kind === "text" ? [part.text] : []).join("\n");
export function assistantRevision(turns: readonly ConversationTurn[]): string {
  let index = turns.length - 1;
  while (index >= 0 && turns[index]!.role !== "assistant") index--;
  const turn = turns[index];
  return turn ? `${index}:${turn.ts ?? ""}:${turnText(turn)}` : "";
}
export const APPROVAL_MARKER = "【承認依頼】";
export function detectApproval(turns: readonly ConversationTurn[], agentStatus: string | null | undefined): string | null {
  if (!["idle", "done", "blocked"].includes(agentStatus ?? "")) return null;
  const latest = turns.at(-1);
  if (!latest || latest.role !== "assistant") return null;
  const markerLine = turnText(latest).split("\n").map((line) => line.replace(/^[ \t]*/, "")).reverse().find((line) => line.startsWith(APPROVAL_MARKER));
  if (markerLine === undefined) return null;
  const body = markerLine.slice(APPROVAL_MARKER.length).trim().replace(/[\s？?。.!！]+$/, "");
  return body ? (body.length > 200 ? `${body.slice(0, 200)}…` : body) : null;
}
export function chosenDispatcher(info: DispatcherInfo | null | undefined, remembered: string | null): string | null {
  if (!info) return null;
  if (info.state === "ambiguous") return info.candidates.some((candidate) => candidate.pane_id === remembered) ? remembered : null;
  return info.state === "configured" || info.state === "detected" ? info.pane_id : null;
}
