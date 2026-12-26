/** Pure Home projection and responsive layout, shared by the screen and its tests. */
import type { DispatcherInfo, KanbanDashboard, KanbanDashboardEntry, KanbanParkedCard, KanbanDashboardProject, KanbanFollowup } from "../../shared/kanban.ts";
import { turnText } from "../../shared/home-approval.ts";
export { turnText, APPROVAL_MARKER, detectApproval, homeApprovalRequest } from "../../shared/home-approval.ts";
import type { ConversationTurn } from "../../shared/protocol.ts";
import { linksSomewhere } from "./deepLink.ts";

export const homeLayout = (width: number): "split" | "tabs" => width >= 900 ? "split" : "tabs";
export const clampSplit = (ratio: number): number => Number.isFinite(ratio) ? Math.min(0.7, Math.max(0.3, ratio)) : 0.5;
export const startsAtHome = (search: string): boolean => !linksSomewhere(search);
export type HomeMark = "approval" | "stopped" | "review" | "working" | "done";
export interface HomeCard { entry: KanbanDashboardEntry; mark: HomeMark }
/** group: 0 open cards, 1 parked cards only, 2 the rest; tier orders marks in group 0, and is 6 only for a folded group-2 row. */
export interface HomeRow { project: KanbanDashboardProject; cards: HomeCard[]; parked: KanbanParkedCard[]; group: 0 | 1 | 2; tier: number; updated_at: number }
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
export function isHomeIdle(project: KanbanDashboardProject, now: number): boolean {
  return !(project.status?.flags?.length) && (project.last_activity_at == null || now - project.last_activity_at >= HOME_IDLE_FOLD_MS);
}
/** Date-only follow-ups are local calendar dates, never UTC instants. */
export function homeFollowupDate(value: string): Date {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(0);
  date.setFullYear(year!, month! - 1, day!);
  date.setHours(0, 0, 0, 0);
  return date;
}
export const homeFollowupDue = (followup: KanbanFollowup, now: number): boolean => followup.state === "open" && homeFollowupDate(followup.due_date).getTime() <= now;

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
export interface ActivityEntry {
  kind: "notice" | "tools" | "shell";
  summary: string;
  count: number;
  fallback?: "compact" | "waiting";
}
export type HomeTranscriptItem = { kind: "message"; turn: ConversationTurn; index: number }
  | { kind: "activity"; entries: ActivityEntry[]; key: string };
const activityLine = (text: string): string => {
  const line = text.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
};
// Includes SENPI_WRAPPERS from server/claude-transcript.ts without importing server code.
const HOME_HARNESS_WRAPPERS = new Set([
  "system-reminder", "task-notification", "local-command-stdout", "local-command-stderr", "local-command-caveat",
  "command-name", "command-message", "command-args", "user-prompt-submit-hook", "bash-input", "bash-stdout", "bash-stderr",
  "recalled-memory", "memory_notice", "goal_stall_check", "system-interrupt", "environment_context",
  "ultrawork-mode", "kibitzer-wake", "kibitzer-seed", "kibitzer-reseed", "peer_message",
]);
/** Only whole harness wrapper blocks are runtime notices; inline mentions and other tags remain messages. */
const wrapperOnly = (text: string): boolean => {
  let rest = text.trim();
  if (rest === "") return false;
  while (rest !== "") {
    const match = /^\s*<([A-Za-z_][\w-]*)(\s[^>]*)?>([\s\S]*?)<\/\1>\s*/.exec(rest);
    if (!match || (!HOME_HARNESS_WRAPPERS.has(match[1]!) && !/^omo-[a-z0-9-]+$/.test(match[1]!))) return false;
    rest = rest.slice(match[0].length);
  }
  return true;
};
export function homeTranscriptItems(turns: readonly ConversationTurn[]): HomeTranscriptItem[] {
  const items: HomeTranscriptItem[] = [];
  turns.forEach((turn, index) => {
    const text = turnText(turn).trim();
    const image = turn.role === "user" && turn.parts.some((part) => part.kind === "image");
    if (image || (text !== "" && (turn.role !== "user" || !wrapperOnly(text)))) {
      items.push({ kind: "message", turn, index });
      return;
    }
    const entries: ActivityEntry[] = [];
    if (turn.role === "assistant") {
      const names = turn.parts.flatMap((part) => part.kind === "tool" ? [part.name] : part.kind === "skill" ? [part.skill.name] : []);
      entries.push({ kind: "tools", summary: names.join(", "), count: Math.max(1, turn.parts.filter((part) => part.kind === "tool").length) });
    } else {
      for (const part of turn.parts) {
        if (part.kind === "shell") entries.push({ kind: "shell", summary: `$ ${part.command}`, count: 1 });
        if (part.kind === "task_result") for (const task of part.tasks) entries.push({ kind: "notice", summary: `${activityLine(task.title)} · ${task.status}`, count: 1 });
        if (part.kind === "notice") entries.push({ kind: "notice", summary: [part.source, activityLine(part.text)].filter(Boolean).join(" · "), count: 1 });
        if (part.kind === "compact") entries.push({ kind: "notice", summary: "", fallback: "compact", count: 1 });
        if (part.kind === "goal_wait") entries.push({ kind: "notice", summary: "", fallback: "waiting", count: 1 });
      }
      if (entries.length === 0) entries.push({ kind: "notice", summary: activityLine(text), count: 1 });
    }
    const last = items.at(-1);
    if (last?.kind === "activity") last.entries.push(...entries);
    else items.push({ kind: "activity", entries, key: `${index}:${turn.ts ?? ""}` });
  });
  return items;
}
export function assistantRevision(turns: readonly ConversationTurn[]): string {
  let index = turns.length - 1;
  while (index >= 0 && turns[index]!.role !== "assistant") index--;
  const turn = turns[index];
  return turn ? `${index}:${turn.ts ?? ""}:${turnText(turn)}` : "";
}
export function chosenDispatcher(info: DispatcherInfo | null | undefined, remembered: string | null): string | null {
  if (!info) return null;
  if (info.state === "ambiguous") return info.candidates.some((candidate) => candidate.pane_id === remembered) ? remembered : null;
  return info.state === "configured" || info.state === "detected" ? info.pane_id : null;
}
