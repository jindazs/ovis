import { Check, ChevronDown, ChevronRight, Circle, CircleCheck, CirclePause, ClipboardCheck, FileText, Maximize2, MessageCircleQuestion, OctagonAlert, RefreshCw, ShieldCheck } from "lucide-react";
import type { KanbanDashboard, KanbanDashboardEntry, KanbanUserAsk, OrganizationStatus } from "../../shared/kanban.ts";
import { useEffect, useRef, useState } from "react";
import { buildHomeRows, HOME_PARKED_SHOWN, type HomeMark, type HomeRow } from "../lib/home.ts";
import { filterHomeRows, homeNeedsCheck, openHomeAsks, prioritizeAsks, retainHomeOrder, sortHomeAskRows, type HomeFilter } from "../lib/home-asks.ts";
import { useLocale, useT } from "../lib/i18n.ts";
import { DashboardUsage } from "./KanbanDashboard.tsx";
import { HomeProjectTasks } from "./HomeProjectTasks.tsx";
import { HomeAsk } from "./HomeAsk.tsx";

export interface HomeDashboardProps {
  dashboard: KanbanDashboard | null; error: string | null; sending: boolean; canSend: boolean; paneId?: string | null;
  onProject(name: string): void; onCard(entry: KanbanDashboardEntry): void; onParked(cardId: string): void;
  onSend(text: string, entry: KanbanDashboardEntry, decision: "approve" | "hold"): Promise<boolean>; onReload(): void;
  onDiscuss?(ask: KanbanUserAsk): void; onChooseDispatcher?(): void;
}
const ORDER_RELEASE_MS = 5000;
export function HomeDashboard({ dashboard, error, sending, canSend, paneId = null, onProject, onCard, onParked, onSend, onReload, onDiscuss, onChooseDispatcher }: HomeDashboardProps) {
  const t = useT(), locale = useLocale();
  const [detailId, setDetailId] = useState<number | null>(null);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [filter, setFilter] = useState<HomeFilter>("all");
  const [localAsks, setLocalAsks] = useState<ReadonlyMap<number, KanbanUserAsk>>(new Map());
  const [frozen, setFrozen] = useState<string | null>(null);
  const order = useRef<string[]>([]), previousIdle = useRef<Set<string>>(new Set());
  const host = useRef<HTMLElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const nextId = useRef<number | null>(null);
  const interact = (key: string) => {
    setFrozen(key);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { setFrozen(null); }, ORDER_RELEASE_MS);
  };
  useEffect(() => {
    const outside = (event: Event) => {
      const target = event.target as Element | null;
      const key = target?.closest?.("[data-project-key]")?.getAttribute("data-project-key");
      if (key && host.current?.contains(target)) interact(key);
      else { setFrozen(null); if (timer.current) clearTimeout(timer.current); }
    };
    document.addEventListener("pointerdown", outside); document.addEventListener("focusin", outside);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("focusin", outside); if (timer.current) clearTimeout(timer.current); };
  }, []);
  // Keep a returned newer revision visible until polling catches up, even after a stale response.
  useEffect(() => {
    if (!dashboard) return;
    setLocalAsks((previous) => {
      const next = new Map(previous);
      for (const project of dashboard.projects) for (const ask of project.status?.asks ?? []) if (ask.revision >= (next.get(ask.id)?.revision ?? Infinity)) next.delete(ask.id);
      return next.size === previous.size ? previous : next;
    });
  }, [dashboard]);
  const projected = dashboard ? { ...dashboard, projects: dashboard.projects.map((project) => project.status ? { ...project, status: { ...project.status, asks: project.status.asks.map((ask) => {
    const local = localAsks.get(ask.id); return local && local.revision > ask.revision ? local : ask;
  }) } } : project) } : null;
  const rows = retainHomeOrder(sortHomeAskRows(projected ? buildHomeRows(projected) : []), order.current, frozen !== null);
  const idleKey = (row: HomeRow) => !homeNeedsCheck(row) && (frozen && order.current.includes(row.project.key) ? previousIdle.current.has(row.project.key) : row.tier === 6 && !row.project.status?.attention_count && !row.project.status?.asks.some((ask) => ask.state === "open" || ask.state === "answered"));
  const supportsCheck = dashboard?.check !== undefined || rows.some((row) => row.project.status?.flags !== undefined);
  const selectedFilter = filter === "check" && !supportsCheck ? "all" : filter;
  const filtered = filterHomeRows(rows, selectedFilter);
  const active = filtered.filter((row) => !idleKey(row)), idle = filtered.filter(idleKey);
  useEffect(() => { order.current = rows.map((row) => row.project.key); if (!frozen) previousIdle.current = new Set(rows.filter(idleKey).map((row) => row.project.key)); });
  const detailsButton = (ask: KanbanUserAsk) => <button type="button" className={`home-ask-details${ask.detail ? " has-detail" : ""}`} aria-label={t("Open details of Q#{id}", { id: ask.id })} onClick={() => setDetailId(ask.id)}>
    {ask.detail ? <FileText aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}{t("Details|ask")}</button>;
  const label = (mark: HomeMark) => mark === "approval" ? t("Awaiting approval|home") : mark === "stopped" ? t("Stopped|home") : mark === "review" ? t("Ready for review|home") : mark === "working" ? t("Working|home") : t("Waiting to close|home");
  const icons = { approval: ShieldCheck, stopped: OctagonAlert, review: CircleCheck, working: Circle, done: CirclePause };
  const scroll = (element: HTMLElement | null) => {
    element?.closest<HTMLDetailsElement>("details.home-idle")?.setAttribute("open", "");
    element?.scrollIntoView?.({ block: "nearest" }); element?.focus({ preventScroll: true });
  };
  const nextAsk = () => {
    // Next traverses all open asks, including those outside the current filter.
    const asks = rows.flatMap(openHomeAsks);
    const index = asks.findIndex((ask) => ask.id === nextId.current);
    const ask = asks[(index + 1) % asks.length];
    if (!ask) return;
    nextId.current = ask.id; setFilter("all"); setExpanded((previous) => new Set(previous).add(ask.id));
    window.requestAnimationFrame(() => scroll(host.current?.querySelector<HTMLElement>(`[data-ask-id="${ask.id}"]`) ?? null));
  };
  const filters: [HomeFilter, string][] = [
    ["all", t("All {n}|projects", { n: rows.length })],
    ["waiting", t("Waiting for answer {n}", { n: filterHomeRows(rows, "waiting").length })],
    ["progress", t("In progress {n}", { n: filterHomeRows(rows, "progress").length })],
  ];
  if (supportsCheck) filters.splice(2, 0, ["check", t("Needs check {n}", { n: filterHomeRows(rows, "check").length })]);
  const grid = (projects: HomeRow[]) => <div className="home-project-grid">{projects.map(({ project, cards, parked }) => {
    const asks = prioritizeAsks(project.status?.asks.filter((ask) => ask.state === "open") ?? []);
    const answered = project.status?.asks.filter((ask) => ask.state === "answered") ?? [];
    const updatedClosed = project.status?.asks.filter((ask) => (ask.state === "resolved" || ask.state === "cancelled") && localAsks.has(ask.id)) ?? [];
    const flags = project.status?.flags ?? [];
    const checkReasons = flags.map((flag) => flag === "stale_report" ? t("No report in 24 hours") : flag === "todo_without_next" ? t("Instructions without a next step") : flag === "answered_unhandled" ? t("Answered · waiting for action") : t("{n} follow-ups due", { n: project.status?.due_followup_count ?? 0 }));
    const reported = project.status?.reported_at;
    const minutes = reported == null ? 0 : Math.round((reported - (dashboard?.generated_at ?? Date.now())) / 60000);
    return <article className={`home-project-card${project.status?.attention_count ? " has-attention" : flags.length ? " has-check" : ""}`} data-project-key={project.key} key={project.key} tabIndex={-1} onInput={() => interact(project.key)} onKeyDown={() => interact(project.key)} onClick={() => interact(project.key)}>
      <header><button type="button" className="home-project-name" onClick={() => onProject(project.name)}>{project.name}</button>
        {!!project.status?.attention_count && <span className="home-waiting"><OctagonAlert aria-hidden="true" />{t("Waiting {n}|ask", { n: project.status.attention_count })}</span>}
        {flags.length > 0 && <div className="home-project-check"><span className="home-check-badge"><ClipboardCheck aria-hidden="true" />{t("Needs check|home")}</span><span className="home-check-reasons">{checkReasons.map((reason, index) => <span className="home-check-reason" key={flags[index]}>{reason}{index < checkReasons.length - 1 && " · "}</span>)}</span></div>}</header>
      {(project.status?.goal || project.request?.summary) && <p className="home-request">{project.status?.goal || project.request?.summary}</p>}
      <div className="home-project-asks">{[...asks, ...answered, ...updatedClosed].map((ask, index) => {
        const full = ask.state !== "open" || index === 0 || expanded.has(ask.id);
        const label = <><span>Q#{ask.id}</span>{ask.blocking && <span className="home-ask-blocking"><OctagonAlert aria-hidden="true" />{t("Blocking|ask")}</span>}</>;
        const heading = ask.state === "open" && index > 0 ? <button className={`home-ask-heading${full ? "" : " is-collapsed"}`} type="button" aria-expanded={full} onClick={() => setExpanded((previous) => { const next = new Set(previous); if (next.has(ask.id)) next.delete(ask.id); else next.add(ask.id); return next; })}>
          {full ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}{label}{!full && <span className="home-ask-preview">{ask.text}</span>}
        </button> : <h3 className="home-ask-heading">{label}</h3>;
        const top = <div className="home-ask-top">{heading}{detailsButton(ask)}</div>;
        return <section className="home-ask" key={ask.id} data-ask-id={ask.id} tabIndex={-1}>
          <HomeAsk detail={detailId === ask.id ? { cardTitle: dashboard?.entries.find((entry) => entry.card.id === ask.card_id)?.card.title, onClose: () => setDetailId(null) } : undefined} expanded={full} heading={top} ask={ask} paneId={paneId} onUpdate={(current) => setLocalAsks((previous) => new Map(previous).set(current.id, current))} onReload={onReload} onDiscuss={(current) => onDiscuss?.(current)} onChooseDispatcher={() => onChooseDispatcher?.()} onInteraction={() => interact(project.key)} />
        </section>;

      })}</div>
      {project.status?.report && <p className="home-project-report">{project.status.report}</p>}
      {project.status?.next && <p className="home-project-next">{t("Next|project")}: {project.status.next}</p>}
      {project.status && <HomeProjectTasks status={project.status} now={dashboard!.generated_at} />}
      <footer>
      <p className="home-project-counts">{t("Working|home")}: {project.counts?.working ?? 0} · {t("Ready for review|home")}: {project.counts?.review ?? 0} · {t("Usage limit")}: {project.counts?.limit ?? 0}</p>
      {cards.map(({ entry, mark }) => { const Icon = icons[mark]; const cardAsks = [...asks, ...answered].filter((ask) => ask.card_id === entry.card.id); const decided = entry.card.approval_decision && entry.card.approval_decision.revision === entry.card.approval_revision ? entry.card.approval_decision.decision : null; return <div key={entry.card.id} className={`home-card home-mark-${mark}`}>
        <button type="button" className="home-card-open" onClick={() => onCard(entry)}><span>{entry.card.title}</span><span className="home-state" title={entry.card.approval_prompt ?? label(mark)}><Icon aria-hidden="true" />{label(mark)}</span></button>
        {cardAsks.length > 0 && <div className="home-card-asks">{cardAsks.map((ask) =>
          <button type="button" key={ask.id} className="home-card-ask" aria-label={t("Open details of Q#{id}", { id: ask.id })} onClick={() => setDetailId(ask.id)}><MessageCircleQuestion aria-hidden="true" />Q#{ask.id}{ask.detail && <FileText aria-hidden="true" />}</button>)}</div>}
        {entry.state === "needs_input" && <small>{t("Needs input")}</small>}{entry.state === "limit" && <small>{t("Usage limit")}</small>}
        {entry.card.awaiting_approval && <div className="home-approval-actions">
          {decided && <p role="status">{decided === "approve" ? t("Approval sent") : t("Hold sent")}</p>}
          {decided !== "approve" && <button type="button" className="btn" disabled={!canSend || sending} onClick={() => void onSend(t("[{project}] Approve {title}", { project: project.name, title: entry.card.title }), entry, "approve")}><Check aria-hidden="true" />{t("Approve")}</button>}
          {!decided && <button type="button" className="btn" disabled={!canSend || sending} onClick={() => void onSend(t("[{project}] Hold {title}", { project: project.name, title: entry.card.title }), entry, "hold")}>{t("Hold")}</button>}
        </div>}
      </div>; })}

      {reported != null && <time className="home-reported" dateTime={new Date(reported).toISOString()} title={new Date(reported).toLocaleString(locale)}>{new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(Math.abs(minutes) < 60 ? minutes : Math.abs(minutes) < 1440 ? Math.round(minutes / 60) : Math.round(minutes / 1440), Math.abs(minutes) < 60 ? "minute" : Math.abs(minutes) < 1440 ? "hour" : "day")}</time>}
      </footer>
      {parked.length > 0 && <details className="home-parked"><summary className="home-parked-label">{t("Parked ({n})|home", { n: parked.length })}</summary>
        <ul>{(unfolded.has(project.key) ? parked : parked.slice(0, HOME_PARKED_SHOWN)).map((card) => <li key={card.id}><button type="button" className="home-parked-open" title={card.title} aria-label={t("Open parked card: {title}", { title: card.title })} onClick={() => onParked(card.id)}>{card.short_title}</button></li>)}</ul>
        {parked.length > HOME_PARKED_SHOWN && !unfolded.has(project.key) && <button type="button" className="home-parked-more" onClick={() => setUnfolded((keys) => new Set(keys).add(project.key))}>{t("{n} more|home", { n: parked.length - HOME_PARKED_SHOWN })}</button>}
      </details>}
      {(project.recent_closed?.length ?? 0) > 0 && <details className="home-recent"><summary>{t("Recent")}</summary>{project.recent_closed.map((card) => <div key={card.id}>{t("Recent")}: {card.title} · <time dateTime={new Date(card.closed_at).toISOString()}>{new Date(card.closed_at).toLocaleDateString(locale, { month: "short", day: "numeric" })}</time></div>)}</details>}
    </article>;
  })}</div>;
  return <section ref={host} className="home-dashboard" aria-label={t("Dashboard")}>
    <div className="home-pane-head"><DashboardUsage compact /><button type="button" className="icon-button" aria-label={t("Refresh")} title={t("Refresh")} onClick={onReload}><RefreshCw aria-hidden="true" /></button></div>
    {dashboard?.attention && <div className="home-answers-bar" role="region" aria-label={t("Waiting for your answer")}>
      <span className="home-answer-count">{dashboard.attention.count > 0 ? <><Circle className="home-attention-dot" aria-hidden="true" />{t("Waiting for your answer: {n} · {m} projects", { n: dashboard.attention.count, m: dashboard.attention.projects.length })}</> : t("No answers needed")}</span>
      {dashboard.attention.projects.map((project) => <button type="button" className="btn" key={project.project} onClick={() => { setFilter("all"); window.requestAnimationFrame(() => scroll(Array.from(host.current?.querySelectorAll<HTMLElement>("[data-project-key]") ?? []).find((element) => rows.find((row) => row.project.key === element.dataset.projectKey)?.project.name === project.project) ?? null)); }}>{project.project} · {project.count}</button>)}
      {dashboard.attention.count > 0 && <button type="button" className="btn" disabled={!rows.some((row) => openHomeAsks(row).length)} onClick={nextAsk}>{t("Next →")}</button>}
    </div>}
    <HomeOrganization source={dashboard?.organization} />
    {dashboard && <div className="home-project-filters">{filters.map(([value, text]) => <button type="button" className="btn" key={value} aria-pressed={selectedFilter === value} onClick={() => setFilter(value)}>{text}</button>)}</div>}
    {error && <p role="alert">{error}</p>}
    {!dashboard && !error && <p>{t("Loading…")}</p>}
    {dashboard?.config_error && <p role="alert">{dashboard.config_error}</p>}
    {active.length > 0 && grid(active)}
    {idle.length > 0 && <details className="home-idle"><summary>{t("No activity for 30+ days ({n})", { n: idle.length })}</summary>{grid(idle)}</details>}
    {dashboard && rows.length === 0 && <p>{t("No projects yet")}</p>}
  </section>;
}

function HomeOrganization({ source }: { source: OrganizationStatus | undefined }) {
  const t = useT(), locale = useLocale();
  if (!source || source.status === "unconfigured") return null;
  const runStart = (value: string | number | null) => {
    if (value === null) return null;
    // Organization may store Unix seconds or milliseconds alongside ISO timestamps.
    const started = new Date(typeof value === "number" && value < 10_000_000_000 ? value * 1000 : value);
    if (!Number.isFinite(started.getTime())) return null;
    return <time dateTime={started.toISOString()}>{t("Started {when}", { when: started.toLocaleString(locale) })}</time>;
  };
  const checked = source.status === "ok" ? source.checked_at : source.last_ok_at;
  const groups = [
    ["working", t("Working|home")],
    ["waiting", t("Preparing / waiting")],
    ["needs_check", t("Needs check / stopped")],
  ] as const;
  const labels = {
    confirmed: t("Confirmed live"), unconfirmed: t("Running per the run log · not confirmed live"),
    pane_missing: t("Pane missing"), herdr_unavailable: t("Cannot check|home"),
    blocked: t("Blocked|home"), attention: t("Stopped|home"), waiting: null,
  };
  return <section className="home-organization" aria-label={t("Organization")}>
    <header className="home-pane-head"><h2>{t("Organization")}</h2>
      <span>{source.status === "unavailable" && t("Cannot check|home")}{source.status === "unavailable" && checked !== null && " · "}
        {checked !== null && <time dateTime={new Date(checked).toISOString()}>{t("Last checked {when}|home", { when: new Date(checked).toLocaleString(locale) })}</time>}
      </span>
    </header>
    {source.status === "ok" && (source.rows.length === 0 ? <p>{t("No delegated work")}</p> : groups.map(([group, title]) => {
      // Older servers grouped unconfirmed runs under Working.
      const rows = source.rows.filter((row) => (row.liveness === "unconfirmed" ? "needs_check" : row.group) === group);
      return rows.length > 0 && <div key={group}>
        <h3>{title}</h3>
        <ul>{rows.map((row) => <li key={row.message_id}>
          <strong>#{row.message_id} {row.project}</strong>
          <span>{row.assignee ?? "—"}</span><span>{row.stage ?? row.phase ?? "—"}</span><code>{row.pane_id ?? "—"}</code>
          {runStart(row.started_at)}
          {labels[row.liveness] && <span className={row.liveness === "confirmed" ? "is-live" : "is-warning"}>{labels[row.liveness]}</span>}
        </li>)}</ul>
      </div>;
    }))}
  </section>;
}
