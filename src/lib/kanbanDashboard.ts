/** Group and summarize the work dashboard without tying it to polling or rendering. */
import type { KanbanCard, KanbanDashboardEntry, KanbanDashboardState } from "../../shared/kanban.ts";
import { cardProject } from "./kanban.ts";

export const DASHBOARD_GROUPS = ["attention", "review", "working", "limit", "recent"] as const;
export type DashboardGroup = typeof DASHBOARD_GROUPS[number];
const GROUP: Record<KanbanDashboardState, DashboardGroup> = { needs_input: "attention", stuck: "attention", review: "review", working: "working", limit: "limit", done: "recent", closed: "recent" };

export function groupEntries(entries: KanbanDashboardEntry[], now: number): Record<DashboardGroup, KanbanDashboardEntry[]> {
  const groups: Record<DashboardGroup, KanbanDashboardEntry[]> = { attention: [], review: [], working: [], limit: [], recent: [] };
  for (const entry of entries) {
    if (entry.state === "closed" && (entry.card.closed_at === null || entry.card.closed_at < now - 7 * 86_400_000)) continue;
    groups[GROUP[entry.state]].push(entry);
  }
  for (const group of DASHBOARD_GROUPS) groups[group].sort((a, b) => b.updated_at - a.updated_at);
  return groups;
}

const PROJECT_PREFIX = /^\s*\[([^\]]+)\]\s*/;
export const entryProject = (card: KanbanCard, projects: Parameters<typeof cardProject>[1]): string | null => PROJECT_PREFIX.exec(card.title)?.[1] ?? cardProject(card, projects);
export const titleWithoutProject = (title: string): string => title.replace(PROJECT_PREFIX, "");
export const progressSummary = (text: string, lines = 3): string => text.split("\n").map((line) => line.trim()).filter(Boolean).slice(0, lines).join("\n");

export function filterByOrigin(entries: KanbanDashboardEntry[], onlyDispatcher: boolean): { entries: KanbanDashboardEntry[]; fellBack: boolean } {
  if (!onlyDispatcher) return { entries, fellBack: false };
  const filtered = entries.filter((entry) => entry.card.origin === "dispatcher");
  return filtered.length > 0 ? { entries: filtered, fellBack: false } : { entries, fellBack: entries.length > 0 };
}

export function formatElapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  const hours = Math.floor(minutes / 60);
  return hours >= 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h` : hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}
