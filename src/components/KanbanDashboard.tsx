import { ExternalLink } from "../lib/externalLink.ts";
/** Status sections follow Conductor's grouped workspaces, with Ovis's pane and usage-limit states. */
import { useId, useState } from "react";
import { ChevronDown, Circle, CircleAlert, CircleCheck, CircleDot, Eye, Hourglass, OctagonX } from "lucide-react";
import type { KanbanDashboard as Dashboard, KanbanDashboardState, KanbanDashboardEntry, KanbanDashboardProject, KanbanServiceStatus } from "../../shared/kanban.ts";
import type { ProviderUsage, SessionSnapshot } from "../../shared/protocol.ts";
import { useT } from "../lib/i18n.ts";
import { agentLabel } from "../lib/kanban.ts";
import { DASHBOARD_GROUPS, entryProject, filterByOrigin, formatElapsed, groupEntries, progressSummary, titleWithoutProject, splitProjects, serviceTally, projectOpenLink, projectSummary, type ActiveProject, type ActiveRow, type DashboardGroup } from "../lib/kanbanDashboard.ts";
import { useSettings } from "../lib/settings.ts";
import { AgentMark } from "./AgentMark.tsx";
import { formatResetIn, formatResetShort, glanceWindow, HIGH_PERCENT, meterPercent, meterText, orderProviders, resetCreditsSummary, usageSlotLabel, PROVIDER_NAME, useUsage, windowLabel } from "../lib/usage.ts";

const GROUP_LABEL: Record<DashboardGroup, string> = {
  attention: "Needs attention",
  review: "Ready for review",
  working: "Working",
  limit: "Waiting for usage limit",
  recent: "Done or closed (last 7 days)",
};
const STATE_LABEL: Record<KanbanDashboardState, string> = {
  parking: "Not started",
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
  const split = splitProjects(dashboard?.projects ?? [], dashboard?.entries ?? []);
  // Filter the visible time window first, so an old dispatcher card cannot hide current work.
  const visible = groupEntries(dashboard?.entries ?? [], now);
  const filtered = filterByOrigin(DASHBOARD_GROUPS.flatMap((group) => visible[group]), onlyDispatcher);
  const groups = groupEntries(filtered.entries, now);
  return (
    <div className="kanban-dashboard">
      <DashboardUsage />
      <div className="kanban-tabs kanban-view-switch">
        {(["projects", "work"] as const).map((value) => <button key={value} type="button" className={`kanban-tab${view === value ? " is-selected" : ""}`} aria-pressed={view === value} onClick={() => {
          setView(value);
          try { window.localStorage.setItem("ovis:kanban-dashboard-view", value); } catch { /* keep this view in memory */ }
        }}>{t(value === "projects" ? "Projects" : "Work")}</button>)}
      </div>
      {error && <p className="field-hint kanban-error" role="alert">{error}</p>}
      {!dashboard && !error && <p className="field-hint" role="status">{t("Reading the dashboard…")}</p>}
      {dashboard?.config_error && <p className="field-hint kanban-error" role="alert">{dashboard.config_error}</p>}
      {view === "projects" && dashboard && <>
        {dashboard.projects.length === 0 ? <p className="field-hint">{t("Nothing here.")}</p> : <>
          <section className="kanban-active-projects" aria-label={t("Active projects")}>
            <h3 className="kanban-column-title">{t("Active projects")} <span className="kanban-count">{split.active.length}</span></h3>
            {split.active.length === 0 && <p className="field-hint">{t("No projects with open cards")}</p>}
            <div className="kanban-project-grid">{split.active.map((active) => <ActiveProjectPanel key={active.project.key} active={active} snapshot={snapshot} onOpenPane={onOpenPane} />)}</div>
          </section>
          {split.idle.length > 0 && <details className="kanban-idle-projects" open={split.active.length === 0}>
            <summary>{t("Other projects ({n})", { n: split.idle.length })}</summary>
            <ul className="kanban-list">{split.idle.map((project) => <IdleProjectRow key={project.key} project={project} />)}</ul>
          </details>}
        </>}
      </>}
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

/** Codex's usage overview, kept read-only beside the dashboard's work states. */
export function DashboardUsage({ compact = false }: { compact?: boolean }) {
  const t = useT();
  const { settings } = useSettings();
  const { report } = useUsage(settings.showUsage);
  const shown = orderProviders(report?.providers ?? [], settings.usageOrder)
    .filter((usage) => (usage.id === "claude" || usage.id === "codex") && !settings.usageHidden.includes(usage.key));
  if (!settings.showUsage || shown.length === 0) return null;
  return <section className={`kanban-usage${compact ? " home-usage" : ""}`} aria-label={t("Usage")}>
    <h3 className="visually-hidden">{t("Usage")}</h3>
    <div className="kanban-usage-list">{shown.map((usage) => <DashboardUsageAccount key={usage.key} usage={usage} label={usageSlotLabel(usage, shown)} />)}</div>
  </section>;
}

function DashboardUsageAccount({ usage, label }: { usage: ProviderUsage; label: string }) {
  const t = useT();
  const { settings } = useSettings();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const now = Date.now();
  const window = glanceWindow(usage, settings.usageGlance);
  const summary = resetCreditsSummary(usage);
  const expiry = (value: string | null) => value === null ? t("expires unknown") : t("expires {date}", { date: new Date(value).toLocaleString() });
  const creditDetails = usage.resets?.credits?.map((credit) => `${[credit.title, credit.type].filter(Boolean).join(" · ")} · ${expiry(credit.expires_at)}`) ?? [];
  const creditText = summary.state === "some"
    ? t("Reset credits: {n} available · {expiry}", { n: summary.count, expiry: expiry(summary.earliest) })
    : summary.state === "none" ? t("Reset credits: none") : t("Reset credits: unknown");
  const reset = window && formatResetIn(window.resets_at, now);
  const level = window && window.used_percent >= 95 ? " is-danger" : window && window.used_percent >= HIGH_PERCENT ? " is-warning" : "";
  return <div className="kanban-usage-account">
    <button type="button" className={`kanban-usage-toggle${level}`} aria-label={`${PROVIDER_NAME[usage.id]} ${label}`} aria-expanded={expanded} aria-controls={detailsId} onClick={() => setExpanded(!expanded)}>
      <span className="kanban-usage-icon" aria-hidden="true"><AgentMark agent={usage.id} size={16} /></span>
      <strong className="kanban-usage-name">{label}</strong>
      <span className="kanban-usage-bar" aria-hidden="true"><span style={{ width: `${window ? meterPercent(window, settings.usageCount) : 0}%` }} /></span>
      <span className="kanban-usage-value">{window ? meterText(window, settings.usageCount) : "—"}</span>
      <span className="kanban-usage-reset" title={reset ? t("Resets in {time}", { time: reset }) : undefined}>{window ? formatResetShort(window.resets_at, now) ?? "—" : "—"}</span>
      <span className="kanban-usage-credits" aria-label={creditText} title={[creditText, ...creditDetails].join("\n")}>{summary.state === "some" ? summary.count : summary.state === "none" ? 0 : "?"}</span>
      <ChevronDown aria-hidden="true" />
    </button>
    <div id={detailsId} className="kanban-usage-details" hidden={!expanded}>
      <strong>{PROVIDER_NAME[usage.id]} {label}</strong>
      {usage.windows.map((window, index) => {
        const reset = formatResetIn(window.resets_at, now);
        return <div key={index}>{windowLabel(window)} · {meterText(window, settings.usageCount)}{reset && ` · ${t("Resets in {time}", { time: reset })}`}</div>;
      })}
      <div title={creditDetails.join("\n")}>{creditText}</div>
      {creditDetails.map((detail, index) => <div key={index}>{detail}</div>)}
    </div>
  </div>;
}

type RowProps = Pick<Props, "projects" | "snapshot" | "onOpenPane">;

function ProjectFacts({ project }: { project: KanbanDashboardProject }) {
  const t = useT();
  const { running, total } = serviceTally(project.services);
  return <span className="kanban-project-facts">
    {project.git?.dirty && <span>{t("Uncommitted")}</span>}
    {project.git?.ahead != null && project.git.ahead > 0 && <span>{t("{n} unpushed", { n: project.git.ahead })}</span>}
    {project.git && !project.git.upstream && <span>{t("No upstream")}</span>}
    {total > 0 && <span><span className={`kanban-service-dot is-${running > 0 ? "running" : "stopped"}`} aria-hidden="true" /> {t("{running}/{total} running", { running, total })}</span>}
  </span>;
}

function StateBadge({ state }: { state: KanbanDashboardState }) {
  const t = useT();
  const Icon = state === "needs_input" ? CircleAlert : state === "stuck" ? OctagonX : state === "review" ? Eye : state === "limit" ? Hourglass : state === "done" ? CircleCheck : state === "parking" ? Circle : CircleDot;
  return <span className={`kanban-state is-${state}`}><Icon aria-hidden="true" />{state === "done" ? t("Waiting to close") : t(STATE_LABEL[state])}</span>;
}

function ActiveWorkRow({ row, snapshot, onOpenPane }: Pick<RowProps, "snapshot" | "onOpenPane"> & { row: ActiveRow }) {
  const t = useT();
  const { entry } = row;
  const paneOpen = entry.card.pane_id !== null && snapshot?.panes.some((pane) => pane.pane_id === entry.card.pane_id);
  const started = new Date(entry.started_at);
  return <li className="kanban-active-row">
    <div className="kanban-active-row-head"><span className="kanban-card-title">{row.title}</span><StateBadge state={row.state} /></div>
    <div className="kanban-card-meta">
      <time dateTime={started.toISOString()} title={started.toLocaleString()}>{t(row.state === "parking" ? "Added {time} ago" : "Started {time} ago", { time: formatElapsed(entry.elapsed_ms) })}</time>
      {row.resumeAt !== null && <time dateTime={new Date(row.resumeAt).toISOString()}>{t("Resumes {time}", { time: new Date(row.resumeAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) })}</time>}
      {paneOpen && <button type="button" className="btn" onClick={() => onOpenPane(entry.card.pane_id as string)}>{t("Open workspace")}</button>}
    </div>
    {row.summary && <p className="kanban-active-summary">{row.summary}</p>}
  </li>;
}

function ActiveProjectPanel({ active, snapshot, onOpenPane }: Pick<RowProps, "snapshot" | "onOpenPane"> & { active: ActiveProject }) {
  const t = useT();
  const { project, rows, attention, inProgress, waitingClose } = active;
  const summary = projectSummary(project);
  const git = project.git;
  const gitParts = git ? [git.branch, git.dirty ? t("uncommitted changes") : null,
    !git.upstream ? t("No upstream") : git.ahead !== null && git.ahead > 0 ? t("{n} unpushed", { n: git.ahead }) : null].filter(Boolean) : [];
  return <section className={`kanban-card kanban-project-panel${attention > 0 ? " is-attention" : inProgress > 0 ? "" : waitingClose > 0 ? " is-waiting-close" : " is-not-started"}`} aria-label={project.name}>
    <div className="kanban-card-head"><h3 className="kanban-card-title">{project.name}</h3>{project.testflight && <span className="pill">{t("TestFlight")}</span>}</div>
    {summary !== null && <p className="kanban-project-summary" title={summary}>{summary}</p>}
    {project.missing && <p className="field-hint">{t("Project path missing")}</p>}
    <ProjectFacts project={project} />
    <ul className="kanban-list kanban-active-rows">{rows.map((row) => <ActiveWorkRow key={row.entry.card.id} row={row} snapshot={snapshot} onOpenPane={onOpenPane} />)}</ul>
    <details><summary>{t("Project details")}</summary>
      {git && <>
        <p className="kanban-card-meta">{gitParts.join(" · ")}</p>
        {git.last_merge_at !== null && <p className="kanban-card-meta">{t("Last merge: {branch}", { branch: git.base_branch ?? "" })} · {git.last_merge_subject} · <time dateTime={new Date(git.last_merge_at).toISOString()}>{new Date(git.last_merge_at).toLocaleString()}</time></p>}
      </>}
      <ul className="kanban-list">{project.services.map((service, index) => <ServiceRow key={index} service={service} />)}</ul>
    </details>
  </section>;
}

function IdleProjectRow({ project }: { project: KanbanDashboardProject }) {
  const t = useT();
  const summary = projectSummary(project);
  const open = projectOpenLink(project.services);
  const merged = project.git?.last_merge_at;
  return <li className="kanban-idle-row">
    <strong>{project.name}</strong>
    {summary !== null && <span className="kanban-project-summary" title={summary}>{summary}</span>}
    {merged != null && <time dateTime={new Date(merged).toISOString()}>{t("Merged {date}", { date: new Date(merged).toLocaleDateString(undefined, { month: "short", day: "numeric" }) })}</time>}
    <ProjectFacts project={project} />
    {project.missing && <span>{t("Path missing")}</span>}
    {open && ("href" in open ? <ExternalLink kind="link" className="btn" href={open.href}>{t("Open")}</ExternalLink> : <button type="button" className="btn" disabled title={t("Opens on this PC only")}>{t("Open")}</button>)}
  </li>;
}

function ServiceRow({ service }: { service: KanbanServiceStatus }) {
  const t = useT();
  const metadata = [service.description, service.command, t("Checked {time}", { time: new Date(service.checked_at).toLocaleTimeString() })].filter(Boolean).join(" · ");
  const localOnly = service.open.href === null && service.open.reason === "this_pc_only";
  return (
    <li className="kanban-project-service">
      <div className="kanban-service-head">
        <div className="kanban-card-meta kanban-service-label"><span className={`kanban-service-dot is-${service.state}`} aria-hidden="true" />{t(service.state === "running" ? "Running" : service.state === "stopped" ? "Stopped" : "Unknown")} · {service.name}{service.port !== null && ` :${service.port}`}{service.source === "detected" && <span className="pill">{t("Detected")}</span>}</div>
        {service.open.href !== null ? <ExternalLink kind="link" className="btn" href={service.open.href}>{t("Open")}</ExternalLink> : localOnly && <button type="button" className="btn" disabled>{t("Open")}</button>}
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
