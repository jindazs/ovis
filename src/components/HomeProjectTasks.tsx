/** Read-only project instructions and dated follow-ups; expansion stays local to the card. */
import { AlarmClock, ChevronDown, ChevronRight, ChevronUp } from "lucide-react";
import { useState } from "react";
import type { KanbanDashboardProjectStatus } from "../../shared/kanban.ts";
import { homeFollowupDate, homeFollowupDue } from "../lib/home.ts";
import { useLocale, useT } from "../lib/i18n.ts";

const FOLLOWUPS_SHOWN = 3;
export function HomeProjectTasks({ status, now }: { status: KanbanDashboardProjectStatus; now: number }) {
  const t = useT(), locale = useLocale();
  const [todosExpanded, setTodosExpanded] = useState(false);
  const [followupsExpanded, setFollowupsExpanded] = useState(false);
  const todos = status.todos?.filter((todo) => todo.state === "open") ?? [];
  const followups = [...(status.followups?.filter((followup) => followup.state === "open") ?? [])].sort((a, b) => a.due_date.localeCompare(b.due_date) || a.id - b.id);
  return <>
    {todos.length > 0 && <section className="home-todos" aria-label={t("Open instructions")}>
      <button type="button" className="home-task-toggle" aria-expanded={todosExpanded} onClick={() => setTodosExpanded((value) => !value)}>
        {t("Open instructions {n}", { n: todos.length })}{todosExpanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
      </button>
      {todosExpanded ? <ul>{todos.map((todo) => <li key={todo.id}><span className="home-task-id">T#{todo.id}</span> {todo.text}{todo.card_ids.map((id) => <span className="home-todo-card-id" key={id} title={id}>{id.slice(0, 8)}</span>)}</li>)}</ul> : <p className="home-todo-preview">{todos[0]!.text}</p>}
    </section>}
    {followups.length > 0 && <section className="home-followups" aria-label={t("Follow-ups")}>
      <ul>{(followupsExpanded ? followups : followups.slice(0, FOLLOWUPS_SHOWN)).map((followup) => <li className={homeFollowupDue(followup, now) ? "is-due" : undefined} key={followup.id}>
        <AlarmClock aria-hidden="true" /><time dateTime={followup.due_date}>{homeFollowupDate(followup.due_date).toLocaleDateString(locale, { month: "numeric", day: "numeric" })}</time> <span>{followup.text}</span>{homeFollowupDue(followup, now) && <span className="home-followup-due">{t("Due|followup")}</span>}
      </li>)}</ul>
      {followups.length > FOLLOWUPS_SHOWN && <button type="button" className="home-task-toggle" aria-expanded={followupsExpanded} onClick={() => setFollowupsExpanded((value) => !value)}>
        {followupsExpanded ? t("Show fewer follow-ups") : t("{n} more follow-ups", { n: followups.length - FOLLOWUPS_SHOWN })}{followupsExpanded ? <ChevronDown aria-hidden="true" /> : <ChevronRight aria-hidden="true" />}
      </button>}
    </section>}
  </>;
}
