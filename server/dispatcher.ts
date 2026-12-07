/** Dispatcher selection is pure: callers resolve symlinks in cwd and root before calling. */
import type { DispatcherInfo } from "../shared/kanban.ts";

export interface DispatcherConfig { pane_id?: string; workspace_id?: string; cwd?: string }
export interface DispatcherPane {
  pane_id: string; workspace_id: string; agent?: string | null; agent_status?: string | null;
  label?: string | null; cwd?: string | null; foreground_cwd?: string | null;
}

export function findDispatcher(panes: readonly DispatcherPane[], config: DispatcherConfig | null | undefined, projectsRoot: string | null): DispatcherInfo {
  const root = config?.cwd ?? projectsRoot;
  const source = config?.pane_id !== undefined || config?.workspace_id !== undefined || config?.cwd !== undefined ? "config" : "auto";
  const result: DispatcherInfo = { state: source === "config" ? "missing" : "none", pane_id: null, workspace_id: null, root, candidates: [], source };
  let matches: readonly DispatcherPane[];
  if (config?.pane_id !== undefined) matches = panes.filter((pane) => pane.pane_id === config.pane_id);
  else if (config?.workspace_id !== undefined) {
    const candidates = panes.filter((pane) => pane.workspace_id === config.workspace_id && pane.agent === "claude");
    // herdr names the workspace's original root pane <workspace>:p1. If it is gone, use the
    // first surviving Claude pane in pane-id order, independently of snapshot ordering.
    const sorted = [...candidates].sort((a, b) => a.pane_id.localeCompare(b.pane_id, "en", { numeric: true }));
    const selected = candidates.find((pane) => pane.pane_id === `${config.workspace_id}:p1`) ?? sorted[0];
    matches = selected ? [selected] : [];
  } else matches = root === null ? [] : panes.filter((pane) => pane.agent === "claude" && (pane.cwd || pane.foreground_cwd) === root);
  result.candidates = matches.map((pane) => ({ pane_id: pane.pane_id, workspace_id: pane.workspace_id, label: pane.label ?? null, agent_status: pane.agent_status ?? null }));
  if (matches.length > 1) result.state = "ambiguous";
  else if (matches.length === 1) {
    result.state = source === "config" ? "configured" : "detected";
    result.pane_id = matches[0]!.pane_id;
    result.workspace_id = matches[0]!.workspace_id;
  }
  return result;
}
