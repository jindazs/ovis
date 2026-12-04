/** Status sections follow Conductor's grouped workspaces, with Ovis's pane and usage-limit states. */
import { useState } from "react";
import type { KanbanDashboard as Dashboard, KanbanDashboardState, KanbanDashboardEntry, KanbanProjectStatus, KanbanServiceStatus } from "../../shared/kanban.ts";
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
  const [view, setView] = useState<"projects" | "work">(() => {
    try { return window.localStorage.getItem("ovis:kanban-dashboard-view") === "work" ? "work" : "projects"; } catch { return "projects"; }
  });
  const now = Date.now();
  // Filter the visible time window first, so an old dispatcher card cannot hide current work.
  const visible = groupEntries(dashboard?.entries ?? [], now);
  const filtered = filterByOrigin(DASHBOARD_GROUPS.flatMap((group) => visible[group]), onlyDispatcher);
  const groups = groupEntries(filtered.entries, now);
  return (
    <div className="kanban-dashboard">
      <div className="kanban-tabs kanban-view-switch">
        {(["projects", "work"] as const).map((value) => <button key={value} type="button" className={`kanban-tab${view === value ? " is-selected" : ""}`} aria-pressed={view === value} onClick={() => {
          setView(value);
          try { window.localStorage.setItem("ovis:kanban-dashboard-view", value); } catch { /* keep this view in memory */ }
        }}>{t(value === "projects" ? "Projects" : "Work")}</button>)}
      </div>
      {error && <p className="field-hint kanban-error" role="alert">{error}</p>}
      {!dashboard && !error && <p className="field-hint" role="status">{t("Reading the dashboard…")}</p>}
      {dashboard?.config_error && <p className="field-hint kanban-error" role="alert">{dashboard.config_error}</p>}
      {view === "projects" && dashboard && <div className="kanban-project-grid">
        {dashboard.projects.length === 0 && <p className="field-hint">{t("Nothing here.")}</p>}
        {[...dashboard.projects].sort((a, b) => b.counts.attention - a.counts.attention || (b.counts.working + b.counts.review + b.counts.limit) - (a.counts.working + a.counts.review + a.counts.limit) || a.name.localeCompare(b.name)).map((project) => (
          <ProjectPanel key={project.key} project={project} entries={dashboard.entries} projects={projects} snapshot={snapshot} onOpenPane={onOpenPane} />
        ))}
      </div>}
      {view === "work" && <>
        <label className="kanban-check">
          <input type="checkbox" checked={onlyDispatcher} onChange={(event) => {
            setOnlyDispatcher(event.target.checked);
            try { window.localStorage.setItem(FILTER_KEY, event.target.checked ? "1" : "0"); } catch { /* private mode: keep the choice for this view */ }
          }} />
          {t("Dispatcher requests only")}
        </label>
        {filtered.fellBack && <p className="field-hint">{t("No dispatcher requests: showing all")}</p>}
        {dashboard && filtered.entries.length === 0 && <p className="field-hint">{t("Nothing here.")}</p>}
        {DASHBOARD_GROUPS.filter((group) => groups[group].length > 0).map((group) => (
          <section key={group} aria-label={t(GROUP_LABEL[group])}>
            <h3 className="kanban-column-title">{t(GROUP_LABEL[group])} <span className="kanban-count">{groups[group].length}</span></h3>
            <ul className="kanban-list">
              {groups[group].map((entry) => {
                return <li key={entry.card.id}><DashboardRow entry={entry} projects={projects} snapshot={snapshot} onOpenPane={onOpenPane} /></li>;
              })}
            </ul>
          </section>
        ))}
      </>}
    </div>
  );
}

type RowProps = Pick<Props, "projects" | "snapshot" | "onOpenPane">;

function ProjectPanel({ project, entries, projects, snapshot, onOpenPane }: RowProps & { project: KanbanProjectStatus; entries: KanbanDashboardEntry[] }) {
  const t = useT();
  const own = entries.filter((entry) => project.card_ids.includes(entry.card.id));
  const representative = own.find((entry) => entry.card.id === project.representative_card_id);
  const git = project.git;
  const gitParts = git ? [
    git.branch,
    git.dirty ? t("uncommitted changes") : null,
    !git.upstream ? t("No upstream") : git.ahead !== null ? t("{n} unpushed", { n: git.ahead }) : null,
  ].filter(Boolean) : [];
  return <section className="kanban-card kanban-project-panel" aria-label={project.name}>
    <div className="kanban-card-head"><h3 className="kanban-card-title">{project.name}</h3>{project.testflight && <span className="pill">{t("TestFlight")}</span>}</div>
    {project.missing && <p className="field-hint">{t("Project path missing")}</p>}
    <div className="kanban-project-counts">
      {([["working", "Working"], ["review", "Ready for review"], ["limit", "Usage limit"], ["attention", "Needs attention"]] as const).map(([key, label]) => project.counts[key] > 0 && <span className="pill" key={key}>{t(label)} {project.counts[key]}</span>)}
      {Object.values(project.counts).every((count) => count === 0) && <span className="field-hint">{t("No active work")}</span>}
    </div>
    {representative && <p className="kanban-card-meta">{titleWithoutProject(representative.card.title)} <span className="pill">{t(STATE_LABEL[representative.state])}</span></p>}
    {git && <>
      <p className="kanban-card-meta">{gitParts.join(" · ")}</p>
      {git.last_merge_at !== null && <p className="kanban-card-meta">{t("Last merge: {branch}", { branch: git.base_branch ?? "" })} · {git.last_merge_subject} · <time dateTime={new Date(git.last_merge_at).toISOString()}>{new Date(git.last_merge_at).toLocaleString()}</time></p>}
    </>}
    <ul className="kanban-list">{project.services.map((service, index) => <ServiceRow key={index} service={service} />)}</ul>
    <details><summary>{t("Work ({n})", { n: own.length })}</summary><ul className="kanban-list">{own.map((entry) => <li key={entry.card.id}><DashboardRow entry={entry} projects={projects} snapshot={snapshot} onOpenPane={onOpenPane} /></li>)}</ul></details>
  </section>;
}

function ServiceRow({ service }: { service: KanbanServiceStatus }) {
  const t = useT();
  const metadata = [service.description, service.command, t("Checked {time}", { time: new Date(service.checked_at).toLocaleTimeString() })].filter(Boolean).join(" · ");
  const localOnly = service.open.href === null && service.open.reason === "this_pc_only";
  return (
    <li className="kanban-project-service">
      <div className="kanban-service-head">
        <div className="kanban-card-meta kanban-service-label"><span className={`kanban-service-dot is-${service.state}`} aria-hidden="true" />{t(service.state === "running" ? "Running" : service.state === "stopped" ? "Stopped" : "Unknown")} · {service.name}{service.port !== null && ` :${service.port}`}{service.source === "detected" && <span className="pill">{t("Detected")}</span>}</div>
        {service.open.href !== null ? <a className="btn" href={service.open.href} target="_blank" rel="noopener noreferrer">{t("Open")}</a> : localOnly && <button type="button" className="btn" disabled>{t("Open")}</button>}
      </div>
      <p className="field-hint">{metadata}</p>
      {localOnly && <p className="field-hint">{t("Opens on this PC only")}</p>}
      {service.error && <p className="field-hint kanban-error">{service.error}</p>}
    </li>
  );
}

function DashboardRow({ entry, projects, snapshot, onOpenPane }: RowProps & { entry: KanbanDashboardEntry }) {
  const t = useT();
  const { card, git, progress } = entry;
  const project = entryProject(card, projects);
  const paneOpen = card.pane_id !== null && snapshot?.panes.some((pane) => pane.pane_id === card.pane_id);
  return (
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
  );
}
