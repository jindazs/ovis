/** A Home chat owns a normal socket attachment and never retries a submission. */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ConversationResponse, ConversationTurn, PendingMessage } from "../../shared/protocol.ts";
import type { HerdrSocket } from "./ws.ts";
import { withChatReadDeadline } from "./chatReadDeadline.ts";
import { MAX_COMPOSER_CHARS, composerMessage, composerPayload, imageMention } from "./compose.ts";
import { ApiError, approvePane, fetchPaneConversation, fetchPanePending } from "./api.ts";
import { usePageVisible } from "./visibility.ts";
import { assistantRevision, homeApprovalRequest } from "./home.ts";
import { addHomeAttachments, homeAttachments, removeHomeAttachments, watchHomeAttachments } from "./homeAttachments.ts";
import { appendFileMentions, MAX_FILES_PER_MESSAGE } from "../../shared/attachments.ts";
import { paneStorageId } from "../../shared/machines.ts";
import { pendingMessages } from "./pendingMessages.ts";
import { useMachineSessions } from "./machineSessionContext.tsx";
import { usePendingActions } from "./usePendingActions.ts";
import { t, currentLocale } from "./i18n.ts";

// Memory only, per dispatcher: leaving Home or choosing another candidate keeps an unsent draft.
const drafts = new Map<string, string>();
const agentOnlyDrafts = new Set<string>();
const POLL_MS = 3000;
const NO_TURNS: readonly ConversationTurn[] = [];
interface HomeTranscript {
  pane: string;
  lifetime: string | undefined;
  historyId?: string;
  turns: readonly ConversationTurn[];
  status: "available" | "request_failed" | "unavailable";
}
export type HomeSocket = Pick<HerdrSocket, "attach" | "detach" | "watchConversation" | "on" | "onDisconnect" | "outputAcknowledgement" | "connected" | "canInput" | "canQueueMessages" | "submit" | "pendingAction">;
export function useHomeChat(socket: HomeSocket | null, paneId: string | null, lifetime: string | undefined, chatVisible: boolean, agentStatus: string | null) {
  const [refreshApproval, setRefreshApproval] = useState(0);
  const sessions = useMachineSessions();
  const session = sessions?.peek("local") ?? null;
  const owner = paneId === null ? "" : paneStorageId("local", paneId);
  const ownPending = useSyncExternalStore(pendingMessages.subscribe, () => pendingMessages.read(owner));
  const [listed, setListed] = useState<{ pane: string; lifetime: string | undefined; messages: PendingMessage[] } | null>(null);
  const settled = useRef<{ owner: string; lifetime: string | undefined; ids: Set<string> }>({ owner, lifetime, ids: new Set() });
  if (settled.current.owner !== owner || settled.current.lifetime !== lifetime) settled.current = { owner, lifetime, ids: new Set() };
  const scope = session?.scope ?? null;
  const [dismissedRows, setDismissedRows] = useState<{ pane: string; lifetime: string | undefined; ids: ReadonlySet<string> } | null>(null);
  const { pending, readOnlyIds } = useMemo(() => {
    const ownIds = new Set(ownPending.map((message) => message.id));
    const hidden = dismissedRows?.pane === paneId && dismissedRows.lifetime === lifetime ? dismissedRows.ids : null;
    const foreign = (listed?.pane === paneId && listed.lifetime === lifetime ? listed.messages : []).filter((message) =>
      !ownIds.has(message.id) && !settled.current.ids.has(message.id) && !hidden?.has(message.id));
    return {
      pending: [...ownPending.map((message) => !message.serverOwned || pendingMessages.isOwned(owner, message.id, scope)
        ? message : { ...message, serverOwned: false, state: "uncertain" as const }), ...foreign.map((message) => ({ ...message, serverOwned: false }))],
      readOnlyIds: new Set(foreign.map((message) => message.id)),
    };
  }, [listed, paneId, lifetime, ownPending, owner, scope, dismissedRows]);
  const paneRef = useRef(paneId); paneRef.current = paneId;
  const socketRef = useRef<HomeSocket | null>(socket); socketRef.current = socket;
  const scopeRef = useRef(session?.scope ?? null); scopeRef.current = session?.scope ?? null;
  const heldRef = useRef(false); heldRef.current = !socket || !paneId || !socket.canInput(paneId);
  const secretRef = useRef<string | null>(null);
  const observeRef = useRef(false);
  const draftHeldForRef = useRef<string | null>(null);
  const stillOpenRef = useRef<null>(null);
  const attachments = useSyncExternalStore(watchHomeAttachments, () => homeAttachments(paneId));
  const [attachmentNote, setAttachmentNote] = useState<string | null>(null);
  const [draft, setText] = useState(() => paneId ? drafts.get(paneId) ?? "" : "");
  const [transcript, setTranscript] = useState<HomeTranscript | null>(null);
  const currentTranscript = transcript?.pane === paneId && transcript.lifetime === lifetime ? transcript : null;
  const turns = currentTranscript?.turns ?? NO_TURNS;
  const historyId = currentTranscript?.historyId;
  const transcriptStatus = currentTranscript?.status;
  const [connection, setConnection] = useState<"connecting" | "connected" | "disconnected">(socket?.connected ? "connected" : "connecting");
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
  const addFiles = useCallback((files: readonly File[], pasteImages = false) => {
    if (!paneId || lock.current) return;
    const result = addHomeAttachments(paneId, files, pasteImages);
    setAttachmentNote([
      result.rejected ? t("Only images can be attached.") : null,
      result.limited ? t("You can attach up to {count} files.", { count: MAX_FILES_PER_MESSAGE }) : null,
    ].filter(Boolean).join(" ") || null);
    setSent(false);
  }, [paneId]);
  const removeFile = useCallback((id: number) => { if (paneId && !lock.current) removeHomeAttachments(paneId, [id]); }, [paneId]);
  const setDraft = useCallback((text: string) => {
    if (paneId) { if (text) drafts.set(paneId, text); else { drafts.delete(paneId); agentOnlyDrafts.delete(paneId); } }
    setText(text); setSent(false);
  }, [paneId]);
  const restorePending = useCallback((_owner: string, text: string, agentOnly: boolean) => {
    if (!paneId) return;
    if (agentOnly) agentOnlyDrafts.add(paneId);
    const existing = drafts.get(paneId) ?? "";
    const restored = existing ? `${existing}\n\n${text}` : text;
    drafts.set(paneId, restored);
    if (paneRef.current === paneId) { setText(restored); setSent(false); }
  }, [paneId]);
  const pendingAction = usePendingActions({
    answering: null, dropSecondEscape: () => {}, ended: paneId === null,
    heldByOpenQueue: false, heldRef, secretRef, observeRef, draftHeldForRef,
    paneId, paneRef, pendingScopeRef: scopeRef, queueOwner: paneId === null ? null : owner,
    socketRef, stillOpenRef, stillOpenNote: () => "", submitRetention: null,
    showSentCommand: () => {}, inputRowNow: () => null, knownOutcomes: () => null,
    machineId: "local", t, restorePending,
    submitComposerMessage: (text, delivery, clearDraft, sendAnyway, pendingId, resendGeneration, agentOnly, holdOnly, commandKey) => {
      if (!socket || !paneId) return null;
      const epoch = session?.epoch;
      const result = socket.submit(paneId, composerMessage(text), composerPayload(text, modes.current.bracketed), false,
        delivery, clearDraft, sendAnyway, pendingId, resendGeneration, agentOnly, holdOnly, commandKey);
      return result?.then((answer) => {
        if (answer.ok && answer.pending && epoch !== undefined) session?.acceptPending(paneId, answer.pending, epoch, answer.replayed);
        return answer;
      }) ?? null;
    },
  });
  const actOnPending: typeof pendingAction = async (id, action) => {
    if (paneId && action === "dismiss" && readOnlyIds.has(id) && pending.some((row) => row.id === id && row.state === "uncertain")) {
      setDismissedRows((previous) => ({
        pane: paneId, lifetime, ids: new Set([...(previous?.pane === paneId && previous.lifetime === lifetime ? previous.ids : []), id]),
      }));
      return;
    }
    await pendingAction(id, action);
  };
  useEffect(() => { setListed(null); setDismissedRows(null); setText(paneId ? drafts.get(paneId) ?? "" : ""); setTranscript(null); setUnread(false); setError(null); setAttachmentNote(null); setDismissed(null); setSent(false); }, [paneId, lifetime]);
  useEffect(() => { if (chatVisible) setUnread(false); }, [chatVisible]);
  useEffect(() => {
    const current = ++generation.current;
    paneRef.current = paneId; socketRef.current = socket;
    setReady(false); setConnection(socket?.connected ? "connected" : "connecting"); lock.current = false; setSending(false);
    if (!socket || !paneId) return () => { paneRef.current = null; socketRef.current = null; };
    modes.current = { tail: "", bracketed: false };
    const refresh = () => {
      scopeRef.current = session?.scope ?? null;
      if (socket.connected) setConnection("connected");
      setReady(socket.connected && socket.canInput(paneId) && socket.canQueueMessages());
    };
    const off = socket.on((message) => {
      if (message.type === "pending-messages" && message.pane_id === paneId) {
        for (const removal of message.removed ?? []) {
          settled.current.ids.add(removal.id);
          if (settled.current.ids.size > 1024) settled.current.ids.delete(settled.current.ids.values().next().value!);
        }
      }
      if (message.type === "pty-data" && message.pane_id === paneId) {
        const data = modes.current.tail + message.data;
        for (const mode of data.matchAll(/\u001b\[\?2004([hl])/g)) modes.current.bracketed = mode[1] === "h";
        modes.current.tail = data.slice(-10);
        socket.outputAcknowledgement(message)?.();
      }
      refresh();
    });
    const lost = socket.onDisconnect(() => { setConnection("disconnected"); setReady(false); modes.current = { tail: "", bracketed: false }; });
    socket.attach(paneId, 80, 24, true);
    socket.watchConversation(paneId, true);
    refresh();
    return () => { if (generation.current === current) generation.current++; paneRef.current = null; socketRef.current = null; off(); lost(); socket.watchConversation(paneId, false); socket.detach(paneId); };
  }, [socket, paneId, lifetime, session]);
  useEffect(() => {
    if (!paneId || !visible) return;
    let live = true;
    let reading = false;
    let again = false;
    let change = 0;
    let previous: string | null = null;
    let deferred: { ids: string; skips: number; since: number } | null = null;
    const abort = new AbortController();
    const read = async () => {
      if (reading) { again = true; return; }
      reading = true;
      const observed = change;
      const current = () => live && paneRef.current === paneId && observed === change;
      const scope = session?.scope ?? null;
      const ownIds = () => pendingMessages.read(paneStorageId("local", paneId)).filter((message) =>
        message.serverOwned && pendingMessages.isOwned(paneStorageId("local", paneId), message.id, scope)).map((message) => message.id);
      try {
        const response = await withChatReadDeadline((signal) => fetchPaneConversation(paneId, "local", { signal }), undefined, abort.signal).catch(() => null);
        if (!current()) return;
        const available = response !== null && response.source !== "scrollback" && response.unavailable === undefined;
        const publish = (answer: ConversationResponse) => {
          const revision = transcriptRevision(answer.history_id, answer.turns);
          if (previous !== null && revision !== previous && !shown.current) setUnread(true);
          previous = revision;
          setTranscript({ pane: paneId, lifetime, historyId: answer.history_id, turns: answer.turns, status: "available" });
        };
        const waitsForQueue = available && socket?.connected === true && ownIds().length > 0;
        if (response === null) {
          setTranscript((shown) => shown?.pane === paneId && shown.lifetime === lifetime
            ? { ...shown, status: "request_failed" }
            : { pane: paneId, lifetime, turns: NO_TURNS, status: "request_failed" });
        } else if (!available) {
          previous = null;
          deferred = null;
          setTranscript({ pane: paneId, lifetime, turns: NO_TURNS, status: "unavailable" });
        } else if (waitsForQueue) {
          setTranscript((shown) => shown?.pane === paneId && shown.lifetime === lifetime && shown.historyId === response.history_id
            ? { ...shown, status: "available" }
            : null);
        } else {
          publish(response);
          deferred = null;
        }
        // Read behind delivery in the pane lane. A slow or failed list only delays the bounded
        // receipt check for messages this connection owns.
        const queue = await withChatReadDeadline((signal) => fetchPanePending(paneId, signal), POLL_MS, abort.signal).catch(() => null);
        if (!current()) return;
        if (queue?.pane_id === paneId) setListed({ pane: paneId, lifetime, messages: queue.messages });
        if (!waitsForQueue) return;
        const queueIds = queue?.pane_id === paneId ? new Set(queue.messages.map((message) => message.id)) : null;
        // Only this live connection can still supply an own receipt. Give it at most two
        // reads or six seconds for the same missing IDs, then resume the transcript without
        // settling the saved rows: an HTTP omission never proves delivery or withdrawal.
        const missing = queueIds && socket?.connected
          ? ownIds().filter((id) => !queueIds.has(id)).sort()
          : [];
        if (missing.length === 0) deferred = null;
        else {
          const ids = JSON.stringify(missing), now = performance.now();
          if (deferred?.ids !== ids) deferred = { ids, skips: 0, since: now };
          if (deferred.skips < 2 && now - deferred.since < 2 * POLL_MS) { deferred.skips++; return; }
        }
        publish(response);
      } finally { reading = false; if (again && live) { again = false; void read(); } }
    };
    const off = socket?.on((message) => {
      if ((message.type !== "conversation-changed" && message.type !== "pending-messages") || message.pane_id !== paneId) return;
      if (message.type === "conversation-changed") change++;
      void read();
    });
    void read();
    const timer = window.setInterval(() => void read(), POLL_MS);
    return () => { live = false; abort.abort(); off?.(); window.clearInterval(timer); };
  }, [paneId, lifetime, socket, visible, session, refreshApproval]);
  const revision = transcriptRevision(historyId, turns);
  const approvalRequest = dismissed === revision ? null : homeApprovalRequest(turns, agentStatus);
  const approval = approvalRequest?.text ?? null;
  const sendApproval = async (text: string, action: () => Promise<{ send?: import("../../shared/protocol.ts").PaneSendResponse; duplicate?: true }>, reload?: () => void): Promise<boolean> => {
    if (lock.current || !paneId) return false;
    lock.current = true; setSending(true); setError(null);
    const current = generation.current;
    const target = paneId;
    const before = drafts.get(target) ?? "";
    const retained = before ? `${before}\n${text}` : text;
    // Keep an unknown outcome across navigation, without submitting or retrying it.
    drafts.set(target, retained); setText(retained);
    const restore = () => {
      if (drafts.get(target) === retained) { if (before) drafts.set(target, before); else drafts.delete(target); }
      if (current === generation.current) setText(before);
    };
    try {
      const result = await action();
      if (!(result.send?.ok && ["sent", "queued", "held"].includes(result.send.state)) && !(!result.send && result.duplicate)) throw new Error("refused");
      restore(); reload?.();
      if (current === generation.current) { setDismissed(revision); setSent(true); }
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && ["stale_approval", "already_decided"].includes(error.code ?? "")) {
        restore(); reload?.(); setRefreshApproval((value) => value + 1);
      } else {
        agentOnlyDrafts.add(target);
        if (current === generation.current) setError(t("Not sent. Your draft is kept."));
      }
      return false;
    } finally { if (current === generation.current) { lock.current = false; setSending(false); } }
  };
  const decideApproval = (decision: "approve" | "hold") => {
    if (!paneId || !approvalRequest) return Promise.resolve(false);
    const text = decision === "approve" ? t("I approve ({request})", { request: approvalRequest.text }) : t("Please hold ({request})", { request: approvalRequest.text });
    return sendApproval(text, () => approvePane({ pane_id: paneId, revision: approvalRequest.revision, decision, request_id: crypto.randomUUID(), locale: currentLocale().split("-")[0] }));
  };
  const send = useCallback(async (provided?: string): Promise<boolean> => {
    const images = attachments.flatMap((item) => item.url && item.path ? [imageMention(item.path)] : []);
    const files = attachments.flatMap((item) => !item.url && item.path ? [{ path: item.path }] : []);
    const text = provided ?? appendFileMentions(images.join("") + draft, files);
    if (provided !== undefined && (!socket || !paneId || !text.trim())) return false;
    if (lock.current || (!text.trim() && !attachments.length)) return false;
    if (!socket || !paneId || (provided === undefined && attachments.some((item) => item.state !== "ready")) || text.length > MAX_COMPOSER_CHARS || !socket.connected || !socket.canInput(paneId) || !socket.canQueueMessages()) {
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
      const epoch = session?.epoch;
      const result = await (provided === undefined && agentOnlyDrafts.has(paneId)
        ? socket.submit(paneId, composerMessage(text), composerPayload(text, modes.current.bracketed), false, "queue", undefined, false, undefined, undefined, true)
        : socket.submit(paneId, composerMessage(text), composerPayload(text, modes.current.bracketed), false, "queue"));
      if (!result?.ok) throw new Error("refused");
      if (result.pending && epoch !== undefined) session?.acceptPending(paneId, result.pending, epoch, result.replayed);
      if (drafts.get(paneId) === retained) { if (provided && draft !== text && draft) drafts.set(paneId, draft); else { drafts.delete(paneId); agentOnlyDrafts.delete(paneId); } }
      if (provided === undefined) removeHomeAttachments(paneId, attachments.map(({ id }) => id), "sent");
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
  }, [socket, paneId, draft, revision, setDraft, attachments, session]);
  return { connected: connection === "connected", disconnected: connection === "disconnected", pending, readOnlyIds, actOnPending, queueUnsaved: pendingMessages.isUnsaved(owner), pendingBusy: (id: string) => pendingMessages.isBusy(owner, id), attachments, attachmentNote, addFiles, removeFile, draft, setDraft, turns, historyId, transcriptStatus, error, sending, ready, unread, approval, decideApproval, sendApproval, send, sent };
}

function transcriptRevision(historyId: string | undefined, turns: readonly ConversationTurn[]): string {
  return JSON.stringify([historyId, assistantRevision(turns)]);
}
