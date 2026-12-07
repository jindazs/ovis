import { useEffect, useRef, useState, type RefObject } from "react";
import { Paperclip, Send, X } from "lucide-react";
import type { DispatcherInfo } from "../../shared/kanban.ts";
import { MAX_COMPOSER_CHARS } from "../lib/compose.ts";
import type { useHomeChat } from "../lib/useHomeChat.ts";
import { isHomeImage } from "../lib/homeAttachments.ts";
import { turnText } from "../lib/home.ts";
import { knownStatus, STATUS_WORD } from "../lib/status.ts";
import { useT } from "../lib/i18n.ts";
import { Markdown } from "./Markdown.tsx";

export interface HomeChatProps {
  dispatcher: DispatcherInfo | null; paneId: string | null; chat: ReturnType<typeof useHomeChat>;
  inputRef: RefObject<HTMLTextAreaElement | null>; onChoose(pane: string): void;
}
export function HomeChat({ dispatcher, paneId, chat, inputRef, onChoose }: HomeChatProps) {
  const t = useT();
  const files = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const transcript = useRef<HTMLDivElement>(null);
  const follows = useRef(true);
  useEffect(() => { follows.current = true; }, [paneId]);
  useEffect(() => { const element = transcript.current; if (element && follows.current) element.scrollTop = element.scrollHeight; }, [chat.turns, paneId]);
  const candidate = dispatcher?.candidates.find((item) => item.pane_id === paneId);
  const request = chat.approval;
  const state = dispatcher?.state ?? "none";
  const status = knownStatus(candidate?.agent_status ?? "unknown");
  return <section className="home-chat" aria-label={t("Dispatcher chat")}>
    <header className="home-pane-head"><h2>{t("Dispatcher chat")}</h2>
      {candidate && <span>{candidate.label ?? candidate.pane_id} · {t(STATUS_WORD[status])}</span>}
    </header>
    {state === "ambiguous" && <label className="home-dispatcher-choice">{t("Choose a dispatcher")}<select value={paneId ?? ""} onChange={(event) => onChoose(event.target.value)}><option value="">{t("Choose a dispatcher")}</option>{dispatcher?.candidates.map((item) => <option key={item.pane_id} value={item.pane_id}>{item.label ?? item.pane_id} · {item.pane_id}</option>)}</select></label>}
    {state === "none" && <p className="home-chat-notice">{dispatcher?.root ? t("No Claude running in {root} was found. Set dispatcher in projects.json to choose one.", { root: dispatcher.root }) : t("No dispatcher found. Set dispatcher in projects.json to choose one.")}</p>}
    {state === "missing" && <p className="home-chat-notice">{t("The configured dispatcher is missing. Open it or update projects.json.")}</p>}
    <div ref={transcript} className="home-transcript" onScroll={(event) => { const element = event.currentTarget; follows.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48; }} role="log" aria-label={t("Dispatcher conversation")}>
      {chat.turns.map((turn, index) => <article key={`${index}:${turn.ts}`} className={`home-turn is-${turn.role}`}><span className="home-turn-role">{turn.role === "user" ? t("You") : t("Dispatcher")}</span><Markdown>{turnText(turn)}</Markdown></article>)}
    </div>
    {chat.error && <p className="home-chat-notice" role="alert">{chat.error}</p>}
    {chat.sent && <p className="home-chat-notice" role="status">{t("Message queued")}</p>}
    {request && <div className="home-approval-actions"><p className="home-approval-request">{request}</p><button type="button" className="btn" disabled={!chat.ready || chat.sending} onClick={() => void chat.send(t("I approve ({request})", { request }))}>{t("Approve")}</button><button type="button" className="btn" disabled={!chat.ready || chat.sending} onClick={() => void chat.send(t("Please hold ({request})", { request }))}>{t("Hold")}</button></div>}
    <form className={`home-composer${dragging ? " is-dropping" : ""}`} onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }} onDrop={(event) => { event.preventDefault(); setDragging(false); chat.addImages(Array.from(event.dataTransfer.files)); }} onSubmit={(event) => { event.preventDefault(); void chat.send(); }}>
      {dragging && <p className="home-attachment-note" role="status">{t("Drop images here")}</p>}
      {chat.attachmentNote && <p className="home-attachment-note" role="status">{chat.attachmentNote}</p>}
      {chat.attachments.length > 0 && <div className="home-attachments">{chat.attachments.map((item) => <div key={item.id} className={`home-attachment is-${item.state}`}>
        <img src={item.url} alt={item.file.name} />
        <span role="status">{item.state === "uploading" ? t("Uploading") : item.state === "ready" ? t("Ready") : item.error ?? t("Image upload failed")}</span>
        <button type="button" className="btn" disabled={chat.sending} aria-label={t("Remove {file}", { file: item.file.name })} onClick={() => chat.removeImage(item.id)}><X aria-hidden="true" /></button>
      </div>)}</div>}
      <div className="home-composer-input">
        <label className="visually-hidden" htmlFor="home-message">{t("Message dispatcher")}</label>
        <textarea onPaste={(event) => { const incoming = Array.from(event.clipboardData.files); if (incoming.some(isHomeImage)) event.preventDefault(); if (incoming.length) chat.addImages(incoming); }} id="home-message" ref={inputRef} value={chat.draft} maxLength={MAX_COMPOSER_CHARS} disabled={!paneId || chat.sending} onChange={(event) => chat.setDraft(event.target.value)} placeholder={t("Message dispatcher")} rows={3} />
        <input ref={files} type="file" accept="image/*" multiple hidden onChange={(event) => { chat.addImages(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ""; }} />
        <button type="button" className="btn" aria-label={t("Attach images")} disabled={!paneId || chat.sending} onClick={() => files.current?.click()}><Paperclip aria-hidden="true" /></button>
        <button type="submit" className="btn primary" disabled={!chat.ready || chat.sending || chat.attachments.some((item) => item.state !== "ready") || (!chat.draft.trim() && !chat.attachments.some((item) => item.state === "ready"))}><Send aria-hidden="true" />{t("Send")}</button>
      </div>
    </form>
  </section>;
}
