import { useCallback, type MutableRefObject } from "react";
import { pendingMessages, UNCONFIRMED_SEND } from "./pendingMessages.ts";
import { composerDrafts } from "./composerDraft.ts";
import { pendingActionUncertain, submitNotTyped } from "./compose.ts";
import { rememberWaitingSend, stampedBaseline, waitingBaseline, waitingKey } from "./sentWaiting.ts";
import type { HerdrSocket } from "./ws.ts";
import type { ComposerSendsDeps } from "./useComposerSends.ts";

type PendingActionsDeps = Pick<ComposerSendsDeps,
  "answering" | "dropSecondEscape" | "ended" | "heldByOpenQueue" | "heldRef" | "secretRef" | "observeRef" | "draftHeldForRef" | "paneId" | "paneRef" | "pendingScopeRef" | "queueOwner" | "stillOpenRef" | "stillOpenNote" | "submitComposerMessage" | "submitRetention" | "showSentCommand" | "inputRowNow" | "knownOutcomes" | "machineId" | "t"> & {
  socketRef: MutableRefObject<Pick<HerdrSocket, "connected" | "pendingAction" | "on"> | null>;
  restorePending?: (owner: string, text: string, agentOnly: boolean) => void;
};

/** One action path for pane and Home, including exact withdrawal receipts and saved-copy sends. */
export function usePendingActions(deps: PendingActionsDeps) {
  const { answering, dropSecondEscape, ended, heldByOpenQueue, heldRef, secretRef, observeRef, draftHeldForRef, paneId, paneRef, pendingScopeRef, queueOwner, socketRef, stillOpenRef, stillOpenNote, submitComposerMessage, submitRetention, showSentCommand, inputRowNow, knownOutcomes, machineId, t, restorePending } = deps;
  const actOnPending = useCallback(async (id: string, action: "steer" | "discard" | "edit" | "dismiss"): Promise<void> => {
    const perform = async (): Promise<void> => {
      const owner = queueOwner, pane = paneId;
      const socket = socketRef.current, scope = pendingScopeRef.current;
      if (owner === null || pane === null || paneRef.current !== pane) return;
      pendingMessages.refresh(owner);
      const message = pendingMessages.read(owner).find((item) => item.id === id);
      if (!message || message.state === "sending") return;
      // The X on an uncertain row dismisses only that copy, even offline, and never
      // turns into a queue discard if a later publish changed the row to queued/held.
      const dismiss = action === "dismiss" || action === "discard" && message.state === "uncertain";
      if (dismiss && message.state !== "uncertain") return;
      // This connection's own record goes to the bridge: its discard of an uncertain record is a "dismissed"
      // outcome (no withdrawal, no draft restore) and lifts that record's hold on the pane's queue. A copy no
      // live connection here owns, or one the bridge cannot dismiss, is hidden on this page alone.
      if (dismiss && !(message.serverOwned && socket?.connected && pendingMessages.isOwned(owner, id, scope))) {
        pendingMessages.dismissCopy(owner, id);
        return;
      }
      let hideLocally = false;
      // Editing needs this connection's withdrawal authority, not just a saved held copy.
      if (action === "edit" && (!message.serverOwned || message.state !== "queued" && message.state !== "held" || message.resendInFlight)) return;
      if (action === "steer" && (message.state === "uncertain" || !socket?.connected || heldRef.current || secretRef.current !== null || observeRef.current || ended || heldByOpenQueue || answering !== null)) return;
      if (message.serverOwned && !pendingMessages.isOwned(owner, id, scope)) return;
      // keys held back in the terminal draft would run in front of the message: the server pastes a
      // server-owned row's text and sends Enter without looking for a partial line (only Claude's box
      // is checked there). The row stays as it is, so Send now after the draft is settled, or Discard, still works.
      if (action === "steer" && draftHeldForRef.current === pane) {
        pendingMessages.fail(owner, id, { code: "held_input", message: "send or discard the held input first" }, false);
        return;
      }
      const open = stillOpenRef.current;
      if (action === "steer" && open !== null && open.pane === pane) {
        pendingMessages.fail(owner, id, { code: "still_open", message: stillOpenNote(open) }, false);
        return;
      }
      if (!pendingMessages.begin(owner, id)) return;
      try {
        if (message.serverOwned) {
          // A successful action can replay a prior discard. Only the matching sent removal,
          // published before the action result, proves that this explicit Send now ran anything.
          let delivered = false, edited = false;
          const off = socket?.on((frame) => {
            if (frame.type !== "pending-messages" || frame.pane_id !== pane) return;
            if (frame.removed?.some((item) => item.id === id && item.outcome === "sent")) delivered = true;
            // The serialized discard receipt, not an ok result (which can replay a send),
            // is the atomic withdrawal authority. Restore immediately even if WS closes
            // before pending-result arrives. A concurrent delivery never restores text.
            if (action === "edit" && !edited && frame.removed?.some((item) => item.id === id && item.outcome === "discarded")) {
              edited = true;
              if (restorePending) restorePending(owner, message.text, message.agent_only === true);
              else composerDrafts.restorePending(`ovis:composer-draft:${owner}`, message.text, message.agent_only === true);
            }
          });
          try {
            const known = knownOutcomes(pane);
            const seen = inputRowNow() === "ready";
            const generation = message.resendGeneration ?? 0;
            const result = action === "steer"
              ? socket?.pendingAction(pane, id, "steer", generation, false, () => {
                if (paneRef.current === pane && socketRef.current === socket) dropSecondEscape();
              })
              : socket?.pendingAction(pane, id, "discard", generation, action === "edit");
            if (!result && dismiss) { hideLocally = true; return; }
            if (!result) {
              pendingMessages.fail(owner, id, { code: "not_transmitted", message: "the connection dropped before this message was sent" }, pendingActionUncertain("not_transmitted", message.state));
              return;
            }
            const releaseSubmit = submitRetention?.retain(pane);
            const answer = await result.finally(() => releaseSubmit?.());
            if (answer.ok && action === "steer" && delivered) showSentCommand(pane, message.text, known, seen);
            // still in flight on the bridge, no longer there, or its connection ended (the bridge settles that one's
            // records itself): the copy goes from this page only
            if (!answer.ok && dismiss && ["pending_uncertain", "pending_not_found", "disconnected", "not_transmitted"].includes(answer.code)) hideLocally = true;
            else if (!answer.ok) pendingMessages.fail(owner, id, { code: answer.code, message: answer.message }, pendingActionUncertain(answer.code, message.state),
              action === "steer" ? message.resendGeneration ?? 0 : undefined);
          } finally {
            off?.();
          }
          // Only the matching server removal receipt removes an authoritative item.
        } else if (action === "discard") {
          pendingMessages.removeCopy(owner, id);
        } else if (message.state === "held") {
          if (!pendingMessages.unconfirm(owner, id)) {
            return;
          }
          const known = knownOutcomes(pane);
          const seen = inputRowNow() === "ready";
          const sentAt = Date.now(), sentAfter = waitingBaseline(waitingKey(machineId, pane));
          const result = submitComposerMessage(message.text, "immediate", undefined, false, id, message.resendGeneration ?? 0, message.agent_only === true);
          if (!result) {
            pendingMessages.fail(owner, id, { code: "not_transmitted", message: "the connection dropped before this message was sent" }, false);
            return;
          }
          const answer = await result;
          // an older bridge's raw input has no receipt: the copy stays, not confirmed, rather than going as sent
          if (answer.ok && answer.unconfirmed) pendingMessages.fail(owner, id, UNCONFIRMED_SEND, true, message.resendGeneration ?? 0);
          else if (answer.ok) {
            pendingMessages.removeCopy(owner, id);
            if (answer.pending === undefined) {
              if (answer.typedNow === true) rememberWaitingSend(waitingKey(machineId, pane), message.text, sentAt, stampedBaseline(sentAfter, answer.sendingAt, sentAt));
              showSentCommand(pane, message.text, known, seen);
            }
          }
          // A concurrent Edit can remove storage while this copy is busy. Its exact
          // withdrawal refusal settles that copy instead of recreating a held row.
          else if (answer.code === "pending_discarded") pendingMessages.removeCopy(owner, id);
          else pendingMessages.fail(owner, id, { code: answer.code, message: answer.message }, !submitNotTyped(answer.code), message.resendGeneration ?? 0);
        }
      } catch {
        if (dismiss) hideLocally = true;
        else pendingMessages.fail(owner, id, { code: "disconnected", message: t("Not confirmed. Check the terminal before sending again.") }, true);
      } finally {
        const now = pendingMessages.end(owner, id);
        if (hideLocally) pendingMessages.dismissCopy(now, id);
      }
    };
    // Web Locks reduce contention where supported; the bridge's stable resend ID is the
    // authority on LAN HTTP and when two tabs have already read the same held copy.
    if (navigator.locks) await navigator.locks.request(`pending:${queueOwner}:${id}`, perform);
    else await perform();
  }, [answering, dropSecondEscape, ended, heldByOpenQueue, paneId, queueOwner, submitComposerMessage, submitRetention, showSentCommand, inputRowNow, stillOpenNote, restorePending]);

  return actOnPending;
}
