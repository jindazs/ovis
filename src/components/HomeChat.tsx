import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ArrowDown, Paperclip, Send, X } from "lucide-react";
import type { DispatcherInfo } from "../../shared/kanban.ts";
import { MAX_COMPOSER_CHARS } from "../lib/compose.ts";
import type { useHomeChat } from "../lib/useHomeChat.ts";
import { isHomeImage } from "../lib/homeAttachments.ts";
import { homeTranscriptItems, turnText, type ActivityEntry } from "../lib/home.ts";
import { ExternalLink } from "../lib/externalLink.ts";
import { userMessageImages } from "../lib/chatImages.ts";
import { useMachineId } from "../lib/machineContext.tsx";
import { knownStatus, STATUS_WORD } from "../lib/status.ts";
import { useT } from "../lib/i18n.ts";
import { useSettings } from "../lib/settings.ts";
import { useMediaQuery } from "../lib/useMediaQuery.ts";
import { HomeFileLabel } from "./HomeFileLabel.tsx";
import { PendingMessages } from "./PendingMessages.tsx";
import { Markdown } from "./Markdown.tsx";
import { MicButton, VoiceRecordingPill, useDictation } from "./VoiceInput.tsx";

export interface HomeChatProps {
  shown: boolean; dispatcher: DispatcherInfo | null; paneId: string | null; chat: ReturnType<typeof useHomeChat>;
  inputRef: RefObject<HTMLTextAreaElement | null>; onChoose(pane: string): void; onOpenTerminal?: () => void;
}
export function HomeChat({ shown, dispatcher, paneId, chat, inputRef, onChoose, onOpenTerminal }: HomeChatProps) {
  const t = useT();
  const machineId = useMachineId();
  const files = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const transcript = useRef<HTMLDivElement>(null);
  const follows = useRef(true);
  const content = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const programmatic = useRef<number | null>(null);
  const { settings } = useSettings();
  const mobile = useMediaQuery("(max-width: 640px), (pointer: coarse)");
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  const draft = useRef(chat.draft);
  draft.current = chat.draft;
  const dictation = useDictation({
    mode: "chat",
    // a hidden Home tab or a box that cannot take text must not own the shortcut
    active: shown && paneId !== null && !chat.sending,
    connected: chat.connected,
    phone: mobile,
    polish: settings.voicePolishChat,
    box: inputRef,
    read: () => draft.current,
    // a dictation that does not fit is refused whole: cutting would drop the draft after the caret
    maxLength: MAX_COMPOSER_CHARS,
    write: (value, at) => {
      draft.current = value;
      chat.setDraft(value);
      setVoiceNote(null);
      window.requestAnimationFrame(() => {
        const element = inputRef.current;
        if (element) element.selectionStart = element.selectionEnd = at;
      });
    },
    onNote: setVoiceNote,
  });
  const toBottom = useCallback(() => {
    const element = transcript.current;
    if (!shown || !element || element.clientHeight === 0) return;
    element.scrollTop = element.scrollHeight;
    // Read back the clamped position so only our resulting scroll event is ignored.
    programmatic.current = element.scrollTop;
  }, [shown]);
  useLayoutEffect(() => {
    follows.current = true;
    setAway(false);
    programmatic.current = null;
    if (!shown) return;
    toBottom();
    const frame = window.requestAnimationFrame(() => { if (follows.current) toBottom(); });
    return () => window.cancelAnimationFrame(frame);
  }, [shown, paneId, chat.historyId, toBottom]);
  useLayoutEffect(() => { if (follows.current) toBottom(); }, [chat.turns, chat.pending, toBottom]);
  useEffect(() => {
    const resume = () => { if (follows.current) toBottom(); };
    const visible = () => { if (document.visibilityState === "visible") resume(); };
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("pageshow", resume);
    return () => {
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("pageshow", resume);
    };
  }, [toBottom]);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => { if (follows.current) toBottom(); });
    if (transcript.current) observer.observe(transcript.current);
    if (content.current) observer.observe(content.current);
    return () => observer.disconnect();
  }, [toBottom]);
  const candidate = dispatcher?.candidates.find((item) => item.pane_id === paneId);
  const request = chat.approval;
  const state = dispatcher?.state ?? "none";
  const status = knownStatus(candidate?.agent_status ?? "unknown");
  return <section className="home-chat" data-pane-owner={paneId ?? undefined} aria-label={t("Dispatcher chat")}>
    <header className="home-pane-head"><h2>{t("Dispatcher chat")}</h2>
      {candidate && <span>{candidate.label ?? candidate.pane_id} · {t(STATUS_WORD[status])}</span>}
    </header>
    {state === "ambiguous" && <label className="home-dispatcher-choice">{t("Choose a dispatcher")}<select value={paneId ?? ""} onChange={(event) => onChoose(event.target.value)}><option value="">{t("Choose a dispatcher")}</option>{dispatcher?.candidates.map((item) => <option key={item.pane_id} value={item.pane_id}>{item.label ?? item.pane_id} · {item.pane_id}</option>)}</select></label>}
    {state === "none" && <p className="home-chat-notice">{dispatcher?.root ? t("No Claude running in {root} was found. Set dispatcher in projects.json to choose one.", { root: dispatcher.root }) : t("No dispatcher found. Set dispatcher in projects.json to choose one.")}</p>}
    {state === "missing" && <p className="home-chat-notice">{t("The configured dispatcher is missing. Open it or update projects.json.")}</p>}
    <div className="home-transcript-container">
      <div ref={transcript} className="home-transcript" onLoadCapture={() => { if (follows.current) toBottom(); }} onScroll={(event) => {
        const element = event.currentTarget;
        if (!shown || element.clientHeight === 0) return;
        const ownScroll = programmatic.current === element.scrollTop;
        programmatic.current = null;
        if (ownScroll) return;
        follows.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
        setAway(!follows.current);
      }} role="log" aria-label={t("Dispatcher conversation")}>
        <div ref={content}>
          {homeTranscriptItems(chat.turns).map((item) => {
            if (item.kind === "activity") {
              const count = (kind: ActivityEntry["kind"]) => item.entries.filter((entry) => entry.kind === kind).reduce((sum, entry) => sum + entry.count, 0);
              const notices = count("notice"), tools = count("tools"), shells = count("shell");
              const label = [notices ? t("{count} notices", { count: notices }) : null, tools ? t("{count} tool runs", { count: tools }) : null, shells ? t("{count} shell commands", { count: shells }) : null].filter(Boolean).join(" · ");
              return <details key={item.key} className="home-activity"><summary>{label}</summary><ul>{item.entries.map((entry, index) => <li key={index}>{entry.fallback === "compact" ? t("Conversation summarized") : entry.fallback === "waiting" ? t("Waiting for background work") : entry.summary || (entry.kind === "tools" ? t("Assistant activity") : t("Conversation notice"))}</li>)}</ul></details>;
            }
            const { turn, index } = item;
            const text = turnText(turn);
            const images = turn.role === "user" && paneId ? userMessageImages(machineId, paneId, turn.parts, text, t).images : [];
            return <article key={`${index}:${turn.ts}`} className={`home-turn is-${turn.role}`}><span className="home-turn-role">{turn.role === "user" ? t("You") : t("Dispatcher")}</span>{text.trim() && <Markdown>{text}</Markdown>}{images.length > 0 && <div className="home-message-images">{images.map((image, imageIndex) => <ExternalLink key={`${imageIndex}:${image.src}`} href={image.src} kind="ovis"><img src={image.src} alt={image.name} loading="lazy" /></ExternalLink>)}</div>}</article>;
          })}
          {chat.pending.length > 0 && <PendingMessages messages={chat.pending} readOnlyIds={chat.readOnlyIds} reviewUnconfirmed
            active={shown} focusRoot=".home-chat" connected={chat.connected} blocked={!chat.ready || chat.sending}
            unsaved={chat.queueUnsaved} isBusy={chat.pendingBusy}
            onSendNow={(id) => chat.actOnPending(id, "steer")}
            onEdit={(id) => chat.actOnPending(id, "edit")}
            onDiscard={(id, displayOnly) => chat.actOnPending(id, displayOnly ? "dismiss" : "discard")} />}
        </div>
      </div>
      {away && (chat.turns.length > 0 || chat.pending.length > 0) && <button type="button" className="btn home-jump-latest" aria-label={t("Jump to latest")} onClick={() => { follows.current = true; setAway(false); toBottom(); }}><ArrowDown aria-hidden="true" />{t("Jump to latest")}</button>}
    </div>
    {paneId && chat.disconnected && <p className="home-chat-notice" role="status">{t("Disconnected")}</p>}
    {(chat.transcriptStatus === "request_failed" || chat.transcriptStatus === "unavailable") && <div className="home-chat-notice" role="status">
      {chat.transcriptStatus === "request_failed" ? t("Could not read dispatcher chat") : t("Dispatcher transcript unavailable")}
      {onOpenTerminal && <button type="button" className="btn btn-ghost" onClick={onOpenTerminal}>{t("Terminal")}</button>}
    </div>}
    {chat.error && <p className="home-chat-notice" role="alert">{chat.error}</p>}
    {chat.sent && <p className="home-chat-notice" role="status">{t("Message queued")}</p>}
    {request && <div className="home-approval-actions"><p className="home-approval-request">{request}</p><button type="button" className="btn" disabled={!chat.ready || chat.sending} onClick={() => void chat.decideApproval("approve")}>{t("Approve")}</button><button type="button" className="btn" disabled={!chat.ready || chat.sending} onClick={() => void chat.decideApproval("hold")}>{t("Hold")}</button></div>}
    <form className={`home-composer${dragging ? " is-dropping" : ""}`} onDragOver={(event) => { event.preventDefault(); setDragging(true); }} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }} onDrop={(event) => { event.preventDefault(); setDragging(false); chat.addFiles(Array.from(event.dataTransfer.files)); }} onSubmit={(event) => { event.preventDefault(); void chat.send().then((sent) => { if (sent) { dictation.forget(); setVoiceNote(null); } }); }}>
      {dragging && <p className="home-attachment-note" role="status">{t("Drop files here")}</p>}
      {chat.attachmentNote && <p className="home-attachment-note" role="status">{chat.attachmentNote}</p>}
      {voiceNote && <p className="home-attachment-note" role="alert">{voiceNote}</p>}
      {chat.attachments.length > 0 && <div className="home-attachments">{chat.attachments.map((item) => <div key={item.id} className={`home-attachment is-${item.state}`}>
        {item.url && <img src={item.url} alt={item.file.name} />}
        <HomeFileLabel file={item.file} />
        <span role="status">{item.state === "uploading" ? t("Uploading") : item.state === "ready" ? t("Ready") : item.error ?? (item.url ? t("Image upload failed") : t("File upload failed"))}</span>
        <button type="button" className="btn" disabled={chat.sending} aria-label={t("Remove {file}", { file: item.file.name })} onClick={() => chat.removeFile(item.id)}><X aria-hidden="true" /></button>
      </div>)}</div>}
      <div className="home-composer-input">
        <label className="visually-hidden" htmlFor="home-message">{t("Message dispatcher")}</label>
        <textarea onPaste={(event) => { const incoming = Array.from(event.clipboardData.files); if (incoming.some(isHomeImage)) event.preventDefault(); if (incoming.length) chat.addFiles(incoming, true); }} className="composer-text" id="home-message" ref={inputRef} value={chat.draft} maxLength={MAX_COMPOSER_CHARS} disabled={!paneId || chat.sending} onChange={(event) => { chat.setDraft(event.target.value); setVoiceNote(null); }} placeholder={t("Message dispatcher")} rows={3} />
        <input ref={files} type="file" multiple hidden onChange={(event) => { chat.addFiles(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ""; }} />
        <button type="button" className="btn" aria-label={t("Attach files")} disabled={!paneId || chat.sending} onClick={() => files.current?.click()}><Paperclip aria-hidden="true" /></button>
        {dictation.shown && <MicButton dictation={dictation} disabled={!paneId} />}
        <button type="submit" className="btn primary" disabled={!chat.ready || chat.sending || chat.attachments.some((item) => item.state !== "ready") || (!chat.draft.trim() && !chat.attachments.some((item) => item.state === "ready"))}><Send aria-hidden="true" />{t("Send")}</button>
      </div>
      {dictation.shown && <VoiceRecordingPill dictation={dictation} align="start" />}
    </form>
  </section>;
}
