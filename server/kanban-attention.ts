import type { KanbanAttention, KanbanCard, KanbanDashboardProject, KanbanProjectStatus } from "../shared/kanban.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { assignProjects, projectOwns, type ProjectsConfig } from "./kanban-projects.ts";

/** Match displayed names before canonical repository keys, as project requests do. */
export const projectStatusKey = (project: Pick<KanbanDashboardProject, "name" | "key">, statuses: Record<string, KanbanProjectStatus>): string | null => Object.hasOwn(statuses, project.name) ? project.name : Object.hasOwn(statuses, project.key) ? project.key : null;

/** No git or service scans: shared by the status endpoint and dashboard. */
export function kanbanAttention(cards: KanbanCard[], statuses: Record<string, KanbanProjectStatus>, workspaces: SessionSnapshot["workspaces"], config: ProjectsConfig): KanbanAttention {
  const { projects } = assignProjects(cards, workspaces, config);
  const counts = new Map<string, number>();
  const matched = new Set<string>();
  for (const project of projects.values()) {
    const key = projectStatusKey(project, statuses);
    if (key) matched.add(key);
    const asks = key ? statuses[key]!.asks : [];
    const open = asks.filter((ask) => ask.state === "open");
    const count = open.length + cards.filter((card) => card.awaiting_approval && projectOwns(card, project, workspaces) && !open.some((ask) => ask.kind === "approval" && ask.card_id === card.id)).length;
    counts.set(project.name, (counts.get(project.name) ?? 0) + count);
  }
  for (const [project, status] of Object.entries(statuses)) if (!matched.has(project)) counts.set(project, (counts.get(project) ?? 0) + status.asks.filter((ask) => ask.state === "open").length);
  const attention = [...counts].filter(([, count]) => count > 0).map(([project, count]) => ({ project, count }));
  return { count: attention.reduce((sum, project) => sum + project.count, 0), projects: attention };
}
