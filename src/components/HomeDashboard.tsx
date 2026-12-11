import { Check, Circle, CircleCheck, CirclePause, OctagonAlert, RefreshCw, ShieldCheck } from "lucide-react";
import type { KanbanDashboard, KanbanDashboardEntry } from "../../shared/kanban.ts";
import { Fragment, useState } from "react";
import { buildHomeRows, HOME_PARKED_SHOWN, type HomeMark, type HomeRow } from "../lib/home.ts";
import { useLocale, useT } from "../lib/i18n.ts";
import { DashboardUsage } from "./KanbanDashboard.tsx";

export interface HomeDashboardProps {
  dashboard: KanbanDashboard | null; error: string | null; sending: boolean; canSend: boolean;
  onProject(name: string): void; onCard(entry: KanbanDashboardEntry): void; onParked(cardId: string): void;
  onSend(text: string, entry: KanbanDashboardEntry, decision: "approve" | "hold"): Promise<boolean>; onReload(): void;
}
export function HomeDashboard({ dashboard, error, sending, canSend, onProject, onCard, onParked, onSend, onReload }: HomeDashboardProps) {
  const t = useT();
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const locale = useLocale();
  const rows = dashboard ? buildHomeRows(dashboard) : [];
  const active = rows.filter((row) => row.tier < 6);
  const idle = rows.filter((row) => row.tier === 6);
  const label = (mark: HomeMark) => mark === "approval" ? t("Awaiting approval|home") : mark === "stopped" ? t("Stopped|home") : mark === "review" ? t("Ready for review|home") : mark === "working" ? t("Working|home") : t("Waiting to close|home");
  const icons = { approval: ShieldCheck, stopped: OctagonAlert, review: CircleCheck, working: Circle, done: CirclePause };
  const groups = [t("Working|home group"), t("Parked|home group"), t("Other|home group")];
  const table = (projects: HomeRow[]) => { const headed = new Set(projects.map((row) => row.group)).size > 1;
    return <table className="home-projects"><thead><tr><th scope="col">{t("Project")}</th><th scope="col">{t("Status")}</th></tr></thead><tbody>{projects.map(({ project, cards, parked, group }, index) => <Fragment key={project.key}>
    {headed && projects[index - 1]?.group !== group && <tr className="home-group"><th colSpan={2} scope="colgroup">{groups[group]}</th></tr>}<tr>
    <th scope="row"><button type="button" className="home-project-name" onClick={() => onProject(project.name)}>{project.name}</button>
    </th><td>{project.request && <p className="home-request">{project.request.summary}</p>}
      {cards.map(({ entry, mark }) => { const Icon = icons[mark]; const decided = entry.card.approval_decision && entry.card.approval_decision.revision === entry.card.approval_revision ? entry.card.approval_decision.decision : null; return <div key={entry.card.id} className={`home-card home-mark-${mark}`}>
        <button type="button" className="home-card-open" onClick={() => onCard(entry)}><span>{entry.card.title}</span><span className="home-state" title={entry.card.approval_prompt ?? label(mark)}><Icon aria-hidden="true" />{label(mark)}</span></button>
        {entry.state === "needs_input" && <small>{t("Needs input")}</small>}{entry.state === "limit" && <small>{t("Usage limit")}</small>}
        {entry.card.awaiting_approval && <div className="home-approval-actions">
          {decided && <p role="status">{decided === "approve" ? t("Approval sent") : t("Hold sent")}</p>}
          {decided !== "approve" && <button type="button" className="btn" disabled={!canSend || sending} onClick={() => void onSend(t("[{project}] Approve {title}", { project: project.name, title: entry.card.title }), entry, "approve")}><Check aria-hidden="true" />{t("Approve")}</button>}
          {!decided && <button type="button" className="btn" disabled={!canSend || sending} onClick={() => void onSend(t("[{project}] Hold {title}", { project: project.name, title: entry.card.title }), entry, "hold")}>{t("Hold")}</button>}
        </div>}
      </div>; })}
      {parked.length > 0 && <div className="home-parked"><span className="home-parked-label">{t("Parked ({n})|home", { n: parked.length })}</span>
        <ul>{(unfolded.has(project.key) ? parked : parked.slice(0, HOME_PARKED_SHOWN)).map((card) => <li key={card.id}>
          <button type="button" className="home-parked-open" title={card.title} aria-label={t("Open parked card: {title}", { title: card.title })} onClick={() => onParked(card.id)}>{card.short_title}</button></li>)}</ul>
        {parked.length > HOME_PARKED_SHOWN && !unfolded.has(project.key) && <button type="button" className="home-parked-more" onClick={() => setUnfolded((keys) => new Set(keys).add(project.key))}>{t("{n} more|home", { n: parked.length - HOME_PARKED_SHOWN })}</button>}
      </div>}
      {(project.recent_closed?.length ?? 0) > 0 && <div className="home-recent">{(project.recent_closed ?? []).map((card) => <div key={card.id}>{t("Recent")}: {card.title} · <time dateTime={new Date(card.closed_at).toISOString()}>{new Date(card.closed_at).toLocaleDateString(locale, { month: "short", day: "numeric" })}</time></div>)}</div>}
    </td></tr></Fragment>)}</tbody></table>; };
  return <section className="home-dashboard" aria-label={t("Dashboard")}>
    <div className="home-pane-head"><DashboardUsage compact /><button type="button" className="icon-button" aria-label={t("Refresh")} title={t("Refresh")} onClick={onReload}><RefreshCw aria-hidden="true" /></button></div>
    {error && <p role="alert">{error}</p>}
    {!dashboard && !error && <p>{t("Loading…")}</p>}
    {dashboard?.config_error && <p role="alert">{dashboard.config_error}</p>}
    {active.length > 0 && table(active)}
    {idle.length > 0 && <details className="home-idle"><summary>{t("No activity for 30+ days ({n})", { n: idle.length })}</summary>{table(idle)}</details>}
    {dashboard && rows.length === 0 && <p>{t("No projects yet")}</p>}
  </section>;
}
