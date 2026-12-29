import { createPortal } from "react-dom";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Star, X } from "lucide-react";
import type { KanbanUserAsk } from "../../shared/kanban.ts";
import { answerKanbanAsk, ApiError, KanbanAskAnswerError, type KanbanAskAnswerRequest } from "../lib/api.ts";
import { useLocale, useT } from "../lib/i18n.ts";
import { usePhoneSheetBack } from "../lib/sheetHistory.ts";
import { Markdown } from "./Markdown.tsx";

interface DetailProps {
  ask: KanbanUserAsk;
  cardTitle?: string;
  onClose(): void;
}

/** The sheet an ask opens in: its Markdown detail (raw HTML off, as in chat) and the same answer controls. */
function HomeAskDetail({ ask, cardTitle, onClose, children }: DetailProps & { children: ReactNode }) {
  const t = useT(), locale = useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  usePhoneSheetBack(onClose);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal?.();
    return () => element.close?.();
  }, []);
  const kind = ask.kind === "question" ? t("Question|ask") : ask.kind === "approval" ? t("Approval|ask") : t("Action|ask");
  return createPortal(<dialog ref={dialog} className="modal home-ask-detail" aria-labelledby={title}
    onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="modal-header">
      <h2 id={title} className="modal-title">Q#{ask.id} · {kind}</h2>
      <button type="button" className="icon-button" aria-label={t("Close")} onClick={onClose}><X aria-hidden="true" /></button>
    </header>
    <div className="modal-body">
      <dl className="home-ask-meta">
        <div><dt>{t("Project|ask")}</dt><dd>{ask.project}</dd></div>
        {ask.card_id && <div><dt>{t("Card|ask")}</dt><dd>{cardTitle || ask.card_id.slice(0, 8)}</dd></div>}
        <div><dt>{t("Asked|ask")}</dt><dd><time dateTime={new Date(ask.created_at).toISOString()}>{new Date(ask.created_at).toLocaleString(locale)}</time></dd></div>
      </dl>
      {children}
    </div>
  </dialog>, document.body);
}

export interface HomeAskProps {
  detail?: Omit<DetailProps, "ask">;
  heading: ReactNode; expanded: boolean; ask: KanbanUserAsk; paneId: string | null; onUpdate(ask: KanbanUserAsk): void; onReload(): void;
  onDiscuss(ask: KanbanUserAsk): void; onChooseDispatcher(): void; onInteraction(): void;
}
/** Each ask owns its draft and explicit retry payload; polling never resends. */
export function HomeAsk({ detail, heading, expanded, ask, paneId, onUpdate, onReload, onDiscuss, onChooseDispatcher, onInteraction }: HomeAskProps) {
  const t = useT(), locale = useLocale();
  const [comment, setComment] = useState("");
  const canAnswer = ask.route === "card" || !!paneId;
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState<"failed" | "stale" | "dispatcher" | null>(null);
  const [retry, setRetry] = useState<KanbanAskAnswerRequest | null>(null);
  const submit = async (body: KanbanAskAnswerRequest) => {
    if (!canAnswer || busy.current || ask.state !== "open") return;
    busy.current = true; setSending(true); setError(null); onInteraction();
    try {
      const result = await answerKanbanAsk({ ...body, ...(ask.route === "card" ? {} : { dispatcher_pane_id: paneId! }) });
      if (!result.duplicate && !(result.ask.route === "card" && result.ask.state === "answered") && !(result.send?.ok && ["sent", "queued", "held"].includes(result.send.state ?? ""))) throw new Error("delivery failed");
      onUpdate(result.ask); setRetry(null); setComment(""); onReload();
    } catch (failure) {
      if (failure instanceof KanbanAskAnswerError && failure.code === "stale_ask" && failure.ask) {
        onUpdate(failure.ask); setError("stale"); setRetry(null);
      } else if (failure instanceof ApiError && failure.code === "dispatcher_ambiguous") {
        setError("dispatcher"); setRetry(body);
      } else { setError("failed"); setRetry(body); }
    } finally { busy.current = false; setSending(false); onInteraction(); }
  };
  const answer = (value?: string) => {
    const option = value && ask.options.includes(value) ? value : undefined;
    const text = option ? comment.trim() : [value, comment.trim()].filter(Boolean).join(" — ");
    if (!option && !text) return;
    void submit({ id: ask.id, revision: ask.revision, request_id: crypto.randomUUID(), ...(option ? { option } : {}), ...(text ? { text } : {}), locale: locale.split("-")[0] });
  };
  const fixed = ask.kind === "approval" ? [t("Approve"), t("Hold")] : ask.kind === "action" ? [t("Done|ask"), t("Can't now")] : [];
  const givenAnswer = [ask.answer?.option, ask.answer?.text].filter(Boolean).join(" — ");
  if (!expanded && !detail) return <div className="home-ask-content">{heading}</div>;
  const content = <div className="home-ask-content">
    {!detail && heading}
    <p className="home-ask-question">{ask.text}</p>
    {detail && ask.detail && <Markdown className="home-ask-markdown">{ask.detail}</Markdown>}
    {ask.state === "answered" ? <div className="home-ask-answered" role="status"><span>{t("Answered · waiting for action")}</span>{givenAnswer && <span className="home-ask-answer" title={givenAnswer}>{givenAnswer}</span>}</div> : ask.state === "open" ? <>
      <fieldset disabled={sending || !canAnswer}>
        <div className={detail ? "home-ask-options" : "home-ask-actions"}>{[...new Set([...fixed, ...ask.options])].map((option) => {
          const description = detail ? ask.option_details?.[ask.options.indexOf(option)] : null;
          const button = <button type="button" className="btn" key={option} onClick={() => answer(option)}>{option}</button>;
          const recommended = ask.recommended === option && <span className="home-ask-recommended"><Star aria-hidden="true" />{t("Recommended|ask")}</span>;
          if (!detail) return recommended ? <span className="home-ask-option" key={option}>{button}{recommended}</span> : button;
          return <div className="home-ask-option" key={option}>{button}{recommended}{description && <p>{description}</p>}</div>;
        })}</div>
        <label>{t("Comment|ask")}<textarea rows={2} value={comment} maxLength={1000} onChange={(event) => { setComment(event.target.value); setRetry(null); }} /></label>
      </fieldset>
      <div className="home-ask-submit-actions">
        <button type="button" className="btn" disabled={sending || !canAnswer || !comment.trim()} onClick={() => answer()}>{sending ? t("Sending…") : t("Send")}</button>
        <button type="button" className="btn" disabled={sending} onClick={() => { detail?.onClose(); onDiscuss(ask); }}>{t("Discuss")}</button>
        {retry && <button type="button" className="btn" disabled={sending || !canAnswer} onClick={() => void submit(retry)}>{t("Retry")}</button>}
      </div>
      {(!canAnswer || error === "dispatcher") && <button type="button" className="home-dispatcher-hint" onClick={() => { detail?.onClose(); onChooseDispatcher(); }}>{t("Choose a dispatcher")}</button>}
    </> : <p role="status">{ask.state === "cancelled" ? t("Cancelled") : t("Resolved|ask")}</p>}
    {error && <p role="alert">{error === "stale" ? t("This question was updated") : error === "dispatcher" ? t("Choose a dispatcher") : t("Not sent. Your draft is kept.")}</p>}
  </div>;
  return detail ? <>
    <div className="home-ask-content">{heading}</div>
    <HomeAskDetail {...detail} ask={ask}>{content}</HomeAskDetail>
  </> : content;
}
