/** Soft project hygiene signals, deliberately independent of explicit user attention. */
import type { KanbanCard, KanbanCheck, KanbanFollowup, KanbanProjectFlag, KanbanProjectStatus } from "../shared/kanban.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { emptyProjectStatus } from "./kanban-asks.ts";
import { projectStatusKey } from "./kanban-attention.ts";
import { assignProjects, projectOwns, type ProjectsConfig } from "./kanban-projects.ts";

/** Same in-progress meaning as Home marks: active cards, or done cards still awaiting approval. */
export const cardInProgress = (card: KanbanCard): boolean => card.column === "active" || (card.column === "done" && card.awaiting_approval);
export const STALE_REPORT_MS = 24 * 60 * 60 * 1000;
export function localDate(now: number): string {
  const date = new Date(now);
  return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
export const followupDue = (followup: KanbanFollowup, now: number): boolean => followup.state === "open" && followup.due_date <= localDate(now);
export function projectChecks(status: KanbanProjectStatus, working: boolean, now: number) {
  const open_todo_count = status.todos.filter((todo) => todo.state === "open").length;
  const due_followup_count = status.followups.filter((followup) => followupDue(followup, now)).length;
  const flags: KanbanProjectFlag[] = [];
  if ((open_todo_count > 0 || working) && (status.reported_at === null || status.reported_at < now - STALE_REPORT_MS)) flags.push("stale_report");
  if (open_todo_count > 0 && !status.next?.trim()) flags.push("todo_without_next");
  if (status.asks.some((ask) => ask.state === "answered")) flags.push("answered_unhandled");
  if (due_followup_count > 0) flags.push("followup_due");
  return { flags, open_todo_count, due_followup_count };
}
export function kanbanChecks(cards: KanbanCard[], statuses: Record<string, KanbanProjectStatus>, workspaces: SessionSnapshot["workspaces"], config: ProjectsConfig, now: number) {
  const { projects } = assignProjects(cards, workspaces, config);
  const byStatus = new Map<string, ReturnType<typeof projectChecks>>();
  const byProject = new Map<string, ReturnType<typeof projectChecks>>();
  const summaries = new Map<string, { project: string; flags: KanbanProjectFlag[]; due_followups: number }>();
  const add = (name: string, value: ReturnType<typeof projectChecks>) => {
    if (!value.flags.length) return;
    const previous = summaries.get(name);
    summaries.set(name, { project: name, flags: [...new Set([...(previous?.flags ?? []), ...value.flags])], due_followups: (previous?.due_followups ?? 0) + value.due_followup_count });
  };
  for (const project of projects.values()) {
    const key = projectStatusKey(project, statuses);
    const value = projectChecks(key === null ? emptyProjectStatus() : statuses[key]!, cards.some((card) => cardInProgress(card) && projectOwns(card, project, workspaces)), now);
    byProject.set(project.key, value);
    if (key !== null) byStatus.set(key, value);
    add(project.name, value);
  }
  for (const [key, status] of Object.entries(statuses)) if (!byStatus.has(key)) {
    const value = projectChecks(status, false, now);
    byStatus.set(key, value);
    add(key, value);
  }
  const check: KanbanCheck = { count: summaries.size, projects: [...summaries.values()] };
  return { check, byStatus, byProject };
}
