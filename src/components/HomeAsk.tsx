import { useRef, useState, type ReactNode } from "react";
import type { KanbanUserAsk } from "../../shared/kanban.ts";
import { answerKanbanAsk, ApiError, KanbanAskAnswerError, type KanbanAskAnswerRequest } from "../lib/api.ts";
import { useLocale, useT } from "../lib/i18n.ts";

export interface HomeAskProps {
  heading: ReactNode; expanded: boolean; ask: KanbanUserAsk; paneId: string | null; onUpdate(ask: KanbanUserAsk): void; onReload(): void;
  onDiscuss(ask: KanbanUserAsk): void; onChooseDispatcher(): void; onInteraction(): void;
}
/** Each ask owns its draft and explicit retry payload; polling never resends. */
export function HomeAsk({ heading, expanded, ask, paneId, onUpdate, onReload, onDiscuss, onChooseDispatcher, onInteraction }: HomeAskProps) {
  const t = useT(), locale = useLocale();
  const [comment, setComment] = useState("");
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState<"failed" | "stale" | "dispatcher" | null>(null);
  const [retry, setRetry] = useState<KanbanAskAnswerRequest | null>(null);
  const submit = async (body: KanbanAskAnswerRequest) => {
    if (!paneId || busy.current || ask.state !== "open") return;
    busy.current = true; setSending(true); setError(null); onInteraction();
    try {
      const result = await answerKanbanAsk({ ...body, dispatcher_pane_id: paneId });
      if (!result.duplicate && !(result.send?.ok && ["sent", "queued", "held"].includes(result.send.state ?? ""))) throw new Error("delivery failed");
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
  if (!expanded) return <div className="home-ask-content">{heading}</div>;
  return <div className="home-ask-content">
    {heading}
    <p className="home-ask-question">{ask.text}</p>
    {ask.state === "answered" ? <div className="home-ask-answered" role="status"><span>{t("Answered · waiting for action")}</span>{givenAnswer && <span className="home-ask-answer" title={givenAnswer}>{givenAnswer}</span>}</div> : ask.state === "open" ? <>
      <fieldset disabled={sending || !paneId}>
        <div className="home-ask-actions">{[...new Set([...fixed, ...ask.options])].map((option) => <button type="button" className="btn" key={option} onClick={() => answer(option)}>{option}</button>)}</div>
        <label>{t("Comment|ask")}<textarea rows={2} value={comment} maxLength={1000} onChange={(event) => { setComment(event.target.value); setRetry(null); }} /></label>
      </fieldset>
      <div className="home-ask-submit-actions">
        <button type="button" className="btn" disabled={sending || !paneId || !comment.trim()} onClick={() => answer()}>{sending ? t("Sending…") : t("Send")}</button>
        <button type="button" className="btn" disabled={sending} onClick={() => onDiscuss(ask)}>{t("Discuss")}</button>
        {retry && <button type="button" className="btn" disabled={sending || !paneId} onClick={() => void submit(retry)}>{t("Retry")}</button>}
      </div>
      {(!paneId || error === "dispatcher") && <button type="button" className="home-dispatcher-hint" onClick={onChooseDispatcher}>{t("Choose a dispatcher")}</button>}
    </> : <p role="status">{ask.state === "cancelled" ? t("Cancelled") : t("Resolved|ask")}</p>}
    {error && <p role="alert">{error === "stale" ? t("This question was updated") : error === "dispatcher" ? t("Choose a dispatcher") : t("Not sent. Your draft is kept.")}</p>}
  </div>;
}
