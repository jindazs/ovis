/** Read-only progress for the open dashboard; the header's board poll does none of these file or git reads. */
import { existsSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { MAX_PROGRESS_BYTES, type KanbanAgentState, type KanbanCard, type KanbanDashboard, type KanbanDashboardState, type KanbanGitState, type KanbanProgressFile } from "../shared/kanban.ts";
import { organizationPath, organizationStatus } from "./kanban-organization.ts";
import { mapCards } from "./kanban-concurrency.ts";
import { findDispatcher } from "./dispatcher.ts";
import { readProjectConfig, projectDashboard, type ProjectOptions } from "./kanban-projects.ts";
import { agentBusy, type KanbanDeps } from "./kanban.ts";

/** A bounded tail, confined to the worktree even when .ovis or the file is a symlink. */
async function progressFile(worktree: string): Promise<KanbanProgressFile | null> {
  try {
    const root = await realpath(worktree);
    const path = await realpath(join(root, ".ovis", "progress.md"));
    if (!path.startsWith(root.endsWith(sep) ? root : root + sep)) return null;
    if (!(await stat(path)).isFile()) return null;
    const file = await open(path, "r");
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return null;
      const truncated = stat.size > MAX_PROGRESS_BYTES;
      const bytes = Buffer.alloc(Math.min(stat.size, MAX_PROGRESS_BYTES));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, Math.max(0, stat.size - MAX_PROGRESS_BYTES));
      const tail = bytes.subarray(0, bytesRead);
      // Cut bytes before decoding: a tail may start in the middle of a UTF-8 character.
      const newline = tail.indexOf(10);
      const text = (truncated ? tail.subarray(newline < 0 ? tail.length : newline + 1) : tail).toString("utf8");
      return { text, truncated, size: stat.size, modified_at: stat.mtimeMs };
    } finally { await file.close(); }
  } catch { return null; }
}

async function gitState(card: KanbanCard, deps: KanbanDeps): Promise<KanbanGitState | null> {
  if (card.column === "closed" || !card.worktree_path || !card.branch || !card.base_branch || !existsSync(card.worktree_path)) return null;
  try {
    const range = `refs/heads/${card.base_branch}..HEAD`;
    const count = await deps.git(card.worktree_path, ["rev-list", "--count", range]);
    const log = await deps.git(card.worktree_path, ["log", "-1", "--format=%ct%x1f%s", range]);
    const status = await deps.git(card.worktree_path, ["status", "--porcelain"]);
    if ([count, log, status].some((result) => result.code !== 0)) return null;
    const [at, ...subject] = log.stdout.trim().split("\x1f");
    return { commits: Number(count.stdout.trim()), last_commit_at: at ? Number(at) * 1000 : null, last_commit_subject: at ? subject.join("\x1f") : null, dirty: status.stdout.trim() !== "" };
  } catch { return null; }
}

export async function kanbanDashboard(cards: KanbanCard[], deps: KanbanDeps, options: ProjectOptions = {}): Promise<KanbanDashboard> {
  const now = deps.now();
  const { snapshot, config, dispatcher } = await dashboardContext(deps, options);
  const organization = organizationStatus(organizationPath(options.stateDir), snapshot.panes, deps.now(), deps.paneProcessInfo);
  const entries = await mapCards(cards.filter((card) => card.column === "parking" || card.column === "active" || card.column === "done" || (card.column === "closed" && card.closed_at !== null && card.closed_at >= now - 30 * 86_400_000)), async (card) => {
    const panes = [card.pane_id, card.implementer_pane_id].map((id) => snapshot.panes?.find((pane) => pane.pane_id === id));
    const agent = (kind: string | null, id: string | null, index: number): KanbanAgentState | null => kind ? { agent: kind, pane_id: id, status: panes[index]?.background_wait ? "waiting" : panes[index]?.agent_status ?? null } : null;
    const present = snapshot.workspaces.some((workspace) => workspace.workspace_id === card.workspace_id) || panes.some(Boolean);
    const state: KanbanDashboardState = card.column === "parking" ? "parking" : card.column === "closed" ? "closed" : card.column === "done" ? "done" : card.limit ? card.limit.state === "waiting" ? "limit" : "stuck" : !present ? "stuck" : panes.some((pane) => pane?.agent_status === "blocked") ? "needs_input" : agentBusy(card, snapshot) ? "working" : "review";
    let progress: KanbanProgressFile | null = null;
    let git: KanbanGitState | null = null;
    try {
      if (card.column !== "parking") [progress, git] = await Promise.all([card.worktree_path && card.column !== "closed" ? progressFile(card.worktree_path) : Promise.resolve(null), gitState(card, deps)]);
    } catch { /* an unreadable card does not hide the rest of the dashboard */ }
    const started = card.started_at ?? card.created_at;
    return { card, state, lead: agent(card.agent, card.pane_id, 0), implementer: agent(card.implementer_agent, card.implementer_pane_id, 1), progress, git, started_at: started, elapsed_ms: (card.closed_at ?? now) - started, updated_at: Math.max(card.updated_at, progress?.modified_at ?? 0, git?.last_commit_at ?? 0) };
  });
  return { dispatcher, entries, generated_at: now, organization: await organization,
    ...await projectDashboard(cards, entries, snapshot.workspaces, deps, options, config) };
}

/** The dashboard and approval routes resolve the same canonical dispatcher snapshot. */
export async function dashboardContext(deps: Pick<KanbanDeps, "sessionSnapshot">, options: ProjectOptions = {}) {
  const snapshot = await deps.sessionSnapshot();
  const config = readProjectConfig(options.stateDir);
  const canonical = async (path: string | null | undefined) => { try { return path ? await realpath(path) : null; } catch { return null; } };
  const panes = await Promise.all((snapshot.panes ?? []).map(async (pane) => ({ ...pane,
    cwd: await canonical(pane.cwd), foreground_cwd: await canonical(pane.foreground_cwd),
  })));
  return { snapshot, config, dispatcher: findDispatcher(panes, config.dispatcher, config.projectsRoot) };
}
