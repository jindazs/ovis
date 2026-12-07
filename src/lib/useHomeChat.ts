/** A Home chat owns a normal socket attachment and never retries a submission. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ConversationTurn } from "../../shared/protocol.ts";
import type { HerdrSocket } from "./ws.ts";
import { MAX_COMPOSER_CHARS, composerMessage, composerPayload } from "./compose.ts";
import { fetchPaneConversation } from "./api.ts";
import { usePageVisible } from "./visibility.ts";
import { assistantRevision, detectApproval } from "./home.ts";
import { t } from "./i18n.ts";

// Memory only, per dispatcher: leaving Home or choosing another candidate keeps an unsent draft.
const drafts = new Map<string, string>();
const POLL_MS = 3000;
export type HomeSocket = Pick<HerdrSocket, "attach" | "detach" | "watchConversation" | "on" | "onDisconnect" | "outputAcknowledgement" | "connected" | "canInput" | "canQueueMessages" | "submit">;
export function useHomeChat(socket: HomeSocket | null, paneId: string | null, lifetime: string | undefined, chatVisible: boolean, agentStatus: string | null) {
  const [draft, setText] = useState(() => paneId ? drafts.get(paneId) ?? "" : "");
  const [turns, setTurns] = useState<ConversationTurn[]>([]);
  const [readError, setReadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [ready, setReady] = useState(false);
  const [unread, setUnread] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const lock = useRef(false);
  const generation = useRef(0);
  const visible = usePageVisible();
  const shown = useRef(chatVisible); shown.current = chatVisible;
  const modes = useRef({ tail: "", bracketed: false });
  const setDraft = useCallback((text: string) => {
    if (paneId) { if (text) drafts.set(paneId, text); else drafts.delete(paneId); }
    setText(text); setSent(false);
  }, [paneId]);
  useEffect(() => { setText(paneId ? drafts.get(paneId) ?? "" : ""); setTurns([]); setUnread(false); setError(null); setReadError(null); setDismissed(null); setSent(false); }, [paneId, lifetime]);
  useEffect(() => { if (chatVisible) setUnread(false); }, [chatVisible]);
  useEffect(() => {
    const current = ++generation.current;
    setReady(false); lock.current = false; setSending(false);
    if (!socket || !paneId) return;
    modes.current = { tail: "", bracketed: false };
    const refresh = () => setReady(socket.connected && socket.canInput(paneId) && socket.canQueueMessages());
    const off = socket.on((message) => {
      if (message.type === "pty-data" && message.pane_id === paneId) {
        const data = modes.current.tail + message.data;
        for (const mode of data.matchAll(/\u001b\[\?2004([hl])/g)) modes.current.bracketed = mode[1] === "h";
        modes.current.tail = data.slice(-10);
        socket.outputAcknowledgement(message)?.();
      }
      refresh();
    });
    const lost = socket.onDisconnect(() => { setReady(false); modes.current = { tail: "", bracketed: false }; });
    socket.attach(paneId, 80, 24, true);
    socket.watchConversation(paneId, true);
    refresh();
    return () => { if (generation.current === current) generation.current++; off(); lost(); socket.watchConversation(paneId, false); socket.detach(paneId); };
  }, [socket, paneId, lifetime]);
  useEffect(() => {
    if (!paneId || !visible) return;
    let live = true;
    let reading = false;
    let again = false;
    let previous: string | null = null;
    const abort = new AbortController();
    const read = async () => {
      if (reading) { again = true; return; }
      reading = true;
      try {
        const response = await fetchPaneConversation(paneId, "local", { signal: abort.signal });
        if (!live) return;
        const revision = assistantRevision(response.turns);
        if (previous !== null && revision !== previous && !shown.current) setUnread(true);
        previous = revision;
        setTurns(response.turns); setReadError(null);
      } catch { if (live) setReadError(t("Could not read dispatcher chat")); }
      finally { reading = false; if (again && live) { again = false; void read(); } }
    };
    const off = socket?.on((message) => { if (message.type === "conversation-changed" && message.pane_id === paneId) void read(); });
    void read();
    const timer = window.setInterval(() => void read(), POLL_MS);
    return () => { live = false; abort.abort(); off?.(); window.clearInterval(timer); };
  }, [paneId, lifetime, socket, visible]);
  const revision = assistantRevision(turns);
  const approval = dismissed === revision ? null : detectApproval(turns, agentStatus);
  const send = useCallback(async (provided?: string): Promise<boolean> => {
    const text = provided ?? draft;
    if (!socket || !paneId || lock.current || !text.trim()) return false;
    if (text.length > MAX_COMPOSER_CHARS || !socket.connected || !socket.canInput(paneId) || !socket.canQueueMessages()) {
      if (provided) setDraft(draft ? `${draft}\n${provided}` : provided);
      setError(t("Not sent. Your draft is kept.")); return false;
    }
    // Keep an explicit approval action as an ordinary draft until the queue accepts it. This
    // survives a pane change or unmount during the acknowledgement wait too.
    const retained = provided ? (draft ? `${draft}\n${provided}` : provided) : draft;
    if (provided) { drafts.set(paneId, retained); setText(retained); }
    lock.current = true; setSending(true); setError(null);
    const current = generation.current;
    try {
      const result = await socket.submit(paneId, composerMessage(text), composerPayload(text, modes.current.bracketed), false, "queue");
      if (!result?.ok) throw new Error("refused");
      if (drafts.get(paneId) === retained) { if (provided && draft !== text && draft) drafts.set(paneId, draft); else drafts.delete(paneId); }
      if (current !== generation.current) return false;
      if (provided === undefined || draft === text) setDraft("");
      else setDraft(draft);
      setDismissed(revision); setSent(true);
      return true;
    } catch {
      if (current === generation.current) {
        setError(t("Not sent. Your draft is kept."));
      }
      return false;
    } finally { if (current === generation.current) { lock.current = false; setSending(false); } }
  }, [socket, paneId, draft, revision, setDraft]);
  return { draft, setDraft, turns, error: error ?? readError, sending, ready, unread, approval, send, sent };
}
