/** Group and summarize the work dashboard without tying it to polling or rendering. */
import type { KanbanCard, KanbanDashboardEntry, KanbanDashboardState, KanbanDashboardProject, KanbanServiceStatus } from "../../shared/kanban.ts";
import { cardProject } from "./kanban.ts";

export const DASHBOARD_GROUPS = ["attention", "review", "working", "limit", "recent"] as const;
export type DashboardGroup = typeof DASHBOARD_GROUPS[number];
const GROUP: Record<Exclude<KanbanDashboardState, "parking">, DashboardGroup> = { needs_input: "attention", stuck: "attention", review: "review", working: "working", limit: "limit", done: "recent", closed: "recent" };

export function groupEntries(entries: KanbanDashboardEntry[], now: number): Record<DashboardGroup, KanbanDashboardEntry[]> {
  const groups: Record<DashboardGroup, KanbanDashboardEntry[]> = { attention: [], review: [], working: [], limit: [], recent: [] };
  for (const entry of entries) {
    if (entry.state === "parking") continue;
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

export const ACTIVE_STATES = ["needs_input", "stuck", "review", "working", "limit"] as const;
export const isActiveState = (state: KanbanDashboardState): boolean => ACTIVE_STATES.some((active) => active === state);
export const isAttentionState = (state: KanbanDashboardState): boolean => state === "needs_input" || state === "stuck";
export const resumeTime = (card: KanbanCard): number | null => card.limit?.resume_at ?? card.limit?.resets_at ?? null;

export type ProjectRowTier = "attention" | "inProgress" | "waitingClose" | "notStarted";
/** Closed cards have no project row. */
export function projectRowTier(state: KanbanDashboardState): ProjectRowTier | null {
  if (state === "closed") return null;
  if (isAttentionState(state)) return "attention";
  if (state === "done") return "waitingClose";
  if (state === "parking") return "notStarted";
  return "inProgress";
}
const TIER_ORDER: Record<ProjectRowTier, number> = { attention: 0, inProgress: 1, waitingClose: 2, notStarted: 3 };
const rowPriority = (state: KanbanDashboardState): number => ACTIVE_STATES.findIndex((active) => active === state);

export interface ActiveRow {
  entry: KanbanDashboardEntry;
  title: string;
  state: KanbanDashboardState;
  resumeAt: number | null;
  summary: string | null;
}
export interface ActiveProject {
  project: KanbanDashboardProject;
  rows: ActiveRow[];
  attention: number;
  inProgress: number;
  waitingClose: number;
  notStarted: number;
}

export function splitProjects(projects: KanbanDashboardProject[], entries: KanbanDashboardEntry[]): { active: ActiveProject[]; idle: KanbanDashboardProject[] } {
  const active: ActiveProject[] = [];
  const idle: KanbanDashboardProject[] = [];
  for (const project of projects) {
    const ids = new Set(project.card_ids);
    const rows = entries.filter((entry) => ids.has(entry.card.id) && entry.state !== "closed")
      .sort((a, b) => TIER_ORDER[projectRowTier(a.state)!] - TIER_ORDER[projectRowTier(b.state)!] || rowPriority(a.state) - rowPriority(b.state) || b.updated_at - a.updated_at)
      .map((entry): ActiveRow => ({ entry, title: titleWithoutProject(entry.card.title), state: entry.state,
        resumeAt: entry.state === "limit" ? resumeTime(entry.card) : null,
        summary: entry.progress ? progressSummary(entry.progress.text, 1) || null : null }));
    if (rows.length) {
      const counts: Record<ProjectRowTier, number> = { attention: 0, inProgress: 0, waitingClose: 0, notStarted: 0 };
      for (const row of rows) counts[projectRowTier(row.state)!]++;
      active.push({ project, rows, ...counts });
    }
    else idle.push(project);
  }
  active.sort((a, b) => b.attention - a.attention || b.inProgress - a.inProgress || b.waitingClose - a.waitingClose || b.notStarted - a.notStarted || a.project.name.localeCompare(b.project.name));
  idle.sort((a, b) => a.name.localeCompare(b.name));
  return { active, idle };
}

export function serviceTally(services: KanbanServiceStatus[]): { running: number; total: number } {
  return { running: services.filter((service) => service.state === "running").length, total: services.length };
}

export function projectOpenLink(services: KanbanServiceStatus[]): { href: string } | { localOnly: true } | null {
  for (const service of services) if (service.open.href !== null) return { href: service.open.href };
  return services.some((service) => service.open.href === null && service.open.reason === "this_pc_only") ? { localOnly: true } : null;
}

export const projectSummary = (project: Pick<KanbanDashboardProject, "summary">): string | null => project.summary?.trim() || null;
