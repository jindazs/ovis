import type { KanbanAttention, KanbanCard, KanbanProjectStatus } from "../shared/kanban.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { assignProjects, projectOwns, type ProjectsConfig } from "./kanban-projects.ts";

/** No git or service scans: shared by the status endpoint and dashboard. */
export function kanbanAttention(cards: KanbanCard[], statuses: Record<string, KanbanProjectStatus>, workspaces: SessionSnapshot["workspaces"], config: ProjectsConfig): KanbanAttention {
  const { projects } = assignProjects(cards, workspaces, config);
  const counts = new Map<string, number>();
  const matched = new Set<string>();
  for (const project of projects.values()) {
    const key = statuses[project.name] ? project.name : statuses[project.key] ? project.key : null;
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
