/** Status sections follow Conductor's grouped workspaces, with Ovis's pane and usage-limit states. */
import { useState } from "react";
import type { KanbanDashboard as Dashboard, KanbanDashboardState } from "../../shared/kanban.ts";
import type { SessionSnapshot } from "../../shared/protocol.ts";
import { useT } from "../lib/i18n.ts";
import { agentLabel } from "../lib/kanban.ts";
import { DASHBOARD_GROUPS, entryProject, filterByOrigin, formatElapsed, groupEntries, progressSummary, titleWithoutProject, type DashboardGroup } from "../lib/kanbanDashboard.ts";

const GROUP_LABEL: Record<DashboardGroup, string> = {
  attention: "Needs attention",
  review: "Ready for review",
  working: "Working",
  limit: "Waiting for usage limit",
  recent: "Done or closed (last 7 days)",
};
const STATE_LABEL: Record<KanbanDashboardState, string> = {
  working: "Working",
  review: "Ready for review",
  needs_input: "Needs input",
  limit: "Usage limit",
  stuck: "Stopped",
  done: "Done",
  closed: "Closed",
};
const AGENT_STATUS_LABEL: Record<string, string> = {
  working: "Working",
  idle: "Idle",
  done: "Done",
  blocked: "Needs input",
  waiting: "Background work running",
};
const FILTER_KEY = "ovis:kanban-dashboard-dispatcher";
function remembered(): boolean {
  try { return window.localStorage.getItem(FILTER_KEY) !== "0"; } catch { return true; }
}

interface Props {
  dashboard: Dashboard | null;
  error: string | null;
  snapshot: SessionSnapshot | null;
  projects: SessionSnapshot["workspaces"];
  onOpenPane: (paneId: string) => void;
}

export function KanbanDashboard({ dashboard, error, snapshot, projects, onOpenPane }: Props) {
  const t = useT();
  const [onlyDispatcher, setOnlyDispatcher] = useState(remembered);
  const now = Date.now();
  // Filter the visible time window first, so an old dispatcher card cannot hide current work.
  const visible = groupEntries(dashboard?.entries ?? [], now);
  const filtered = filterByOrigin(DASHBOARD_GROUPS.flatMap((group) => visible[group]), onlyDispatcher);
  const groups = groupEntries(filtered.entries, now);
  return (
    <div className="kanban-dashboard">
      <label className="kanban-check">
        <input type="checkbox" checked={onlyDispatcher} onChange={(event) => {
          setOnlyDispatcher(event.target.checked);
          try { window.localStorage.setItem(FILTER_KEY, event.target.checked ? "1" : "0"); } catch { /* private mode: keep the choice for this view */ }
        }} />
        {t("Dispatcher requests only")}
      </label>
      {filtered.fellBack && <p className="field-hint">{t("No dispatcher requests: showing all")}</p>}
      {error && <p className="field-hint kanban-error" role="alert">{error}</p>}
      {!dashboard && !error && <p className="field-hint" role="status">{t("Reading the dashboard…")}</p>}
      {dashboard && filtered.entries.length === 0 && <p className="field-hint">{t("Nothing here.")}</p>}
      {DASHBOARD_GROUPS.filter((group) => groups[group].length > 0).map((group) => (
        <section key={group} aria-label={t(GROUP_LABEL[group])}>
          <h3 className="kanban-column-title">{t(GROUP_LABEL[group])} <span className="kanban-count">{groups[group].length}</span></h3>
          <ul className="kanban-list">
            {groups[group].map((entry) => {
              const { card, git, progress } = entry;
              const project = entryProject(card, projects);
              const paneOpen = card.pane_id !== null && snapshot?.panes.some((pane) => pane.pane_id === card.pane_id);
              return (
                <li key={card.id}>
                  <article className="kanban-card kanban-dashboard-row">
                    <div className="kanban-card-head">
                      {project && <span className="pill kanban-card-project">{project}</span>}
                      <span className="kanban-card-title">{titleWithoutProject(card.title)}</span>
                      <span className={`pill kanban-attention is-${entry.state === "needs_input" ? "input" : entry.state}`}>{t(STATE_LABEL[entry.state])}</span>
                    </div>
                    <p className="kanban-card-meta">
                      {entry.lead && <span>{t("Lead: {agent} · {status}", { agent: agentLabel(entry.lead.agent), status: entry.lead.status === null ? t("Workspace closed") : t(AGENT_STATUS_LABEL[entry.lead.status] ?? entry.lead.status) })}</span>}
                      {entry.implementer && <span>{t("Implementer: {agent} · {status}", { agent: agentLabel(entry.implementer.agent), status: entry.implementer.status === null ? t("Workspace closed") : t(AGENT_STATUS_LABEL[entry.implementer.status] ?? entry.implementer.status) })}</span>}
                      <span>{formatElapsed(entry.elapsed_ms)}</span>
                      {git && <span>{t("Commits: {n}", { n: git.commits })}{git.dirty && ` · ${t("uncommitted changes")}`}</span>}
                      {card.column === "closed" && card.merge_commit && <span>{card.merge_commit.slice(0, 7)}</span>}
                    </p>
                    {git?.last_commit_subject && <p className="kanban-card-meta">{git.last_commit_subject}{git.last_commit_at !== null && <> · <time dateTime={new Date(git.last_commit_at).toISOString()}>{new Date(git.last_commit_at).toLocaleString()}</time></>}</p>}
                    {progress && <details className="kanban-progress"><summary>{progressSummary(progress.text) || t("Progress")}</summary><pre>{progress.text}</pre>{progress.truncated && <p className="field-hint">{t("Showing the end of the progress file")}</p>}</details>}
                    {paneOpen && <div className="kanban-actions"><button type="button" className="btn" onClick={() => onOpenPane(card.pane_id as string)}>{t("Open workspace")}</button></div>}
                  </article>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}
