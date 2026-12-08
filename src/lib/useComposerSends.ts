import { usePendingActions } from "./usePendingActions.ts";
import { useCallback, useMemo, useRef, type MutableRefObject } from "react";
import { ApiError } from "./api.ts";
import { answerFromText, answerRefusal, needsConfirmation, type TypedAnswer } from "./promptAnswer.ts";
import { composerDelivery, submitNote, submitRefusal, type DraftRefusal } from "./compose.ts";
import type { PaneSubmitRetention } from "./paneSubmitRetention.ts";
import { pendingMessages } from "./pendingMessages.ts";
import { paneStorageId } from "../../shared/machines.ts";
import { FALLBACK_ENTER_WITHHELD_MESSAGE } from "../../shared/submit-outcome.ts";
import { rememberWaitingSend, stampedBaseline, waitingBaseline, waitingKey } from "./sentWaiting.ts";
import { composerDraftKey, composerDrafts } from "./composerDraft.ts";
import type { AgentStatus, InteractivePrompt, PromptAnswer } from "../../shared/protocol.ts";
import type { HerdrSocket, SubmitDelivery, SubmitResult } from "./ws.ts";
import { plainError } from "./paneTerminalShared.ts";
import type { Translate } from "./i18n.ts";
import type { MachineSession } from "./machineSession.ts";

export interface ComposerSendsDeps {
  agent: string | null;
  agentStatus: AgentStatus | undefined;
  answerPanePrompt: (answer: { pane_id: string; prompt_id: string }) => Promise<unknown>;
  answering: InteractivePrompt | null;
  answerPending: boolean;
  draftHeldForRef: MutableRefObject<string | null>;
  dropSecondEscape: () => void;
  ended: boolean;
  heldByOpenQueue: boolean;
  heldRef: MutableRefObject<boolean>;
  inputRowNow: () => string | null;
  inputAtRest?: () => boolean;
  knownOutcomes: (pane: string | null) => readonly string[] | null;
  observeRef: MutableRefObject<boolean>;
  paneId: string | null;
  paneRef: MutableRefObject<string | null>;
  pendingAnswer: { pane: string; promptId: string; answer: TypedAnswer } | null;
  pendingScopeRef: MutableRefObject<string | null>;
  chatNavigation: MutableRefObject<number>;
  setChatLocalSend: (update: (current: { key: number; navigationGeneration: number }) => { key: number; navigationGeneration: number }) => void;
  sessionRef: MutableRefObject<MachineSession | null>;
  queueOwner: string | null;
  queueStore: unknown;
  machineId: string;
  secretRef: MutableRefObject<string | null>;
  setPendingAnswer: (answer: { pane: string; promptId: string; answer: Pick<PromptAnswer, "option_index" | "option_indices" | "custom_text"> } | null) => void;
  setPromptRefresh: (update: (key: number) => number) => void;
  settings: { autoSendQueued: boolean };
  showSentCommand: (pane: string, text: string, known: readonly string[] | null, seen: boolean) => void;
  socketRef: MutableRefObject<HerdrSocket | null>;
  stillOpenNote: (open: { pane: string; agent: string; command: string; named: boolean; history: string | undefined }) => string;
  stillOpenNotedRef: MutableRefObject<boolean>;
  stillOpenRef: MutableRefObject<{ pane: string; agent: string; command: string; named: boolean; history: string | undefined } | null>;
  submitComposerMessage: (text: string, delivery: SubmitDelivery, clearDraft?: string, sendAnyway?: boolean, pendingId?: string, resendGeneration?: number, agentOnly?: boolean, holdOnly?: boolean, commandKey?: string) => Promise<SubmitResult> | null;
  submitRetention: PaneSubmitRetention | null;
  t: Translate;
}

export function useComposerSends(deps: ComposerSendsDeps) {
  const { agent, agentStatus, answerPanePrompt, answering, answerPending, chatNavigation, heldByOpenQueue, heldRef, inputAtRest, inputRowNow, knownOutcomes, paneId, paneRef, pendingAnswer, queueStore, machineId, secretRef, sessionRef, setChatLocalSend, setPendingAnswer, setPromptRefresh, settings, showSentCommand, socketRef, stillOpenNote, stillOpenNotedRef, stillOpenRef, submitComposerMessage, t } = deps;

  const sendAnswer = useCallback((pane: string, prompt: InteractivePrompt, choice: TypedAnswer): Promise<boolean | string> => {
    setPendingAnswer(null);
    return answerPanePrompt({ pane_id: pane, prompt_id: prompt.id, ...choice }).then(
      () => { setPromptRefresh((key) => key + 1); return true; },
      (cause: unknown) => {
        setPromptRefresh((key) => key + 1);
        if (cause instanceof ApiError && cause.code === "reply_unconfirmed") return t("OpenCode did not confirm the answer. Check the question before sending again.");
        return cause instanceof ApiError && cause.status === 409 ? t("The question on screen changed; check it and answer again.") : plainError(cause);
      },
    );
  }, [answerPanePrompt, setPendingAnswer, setPromptRefresh, t]);

  const waitingAnswer = useMemo(() => {
    if (answerPending || paneId === null || answering === null || pendingAnswer === null || pendingAnswer.pane !== paneId || pendingAnswer.promptId !== answering.id) return null;
    const pane = paneId, choice = pendingAnswer.answer;
    return {
      confirm: (): Promise<boolean | string> => sendAnswer(pane, answering, choice),
      cancel: (): void => setPendingAnswer(null),
    };
  }, [answering, answerPending, paneId, pendingAnswer, sendAnswer, setPendingAnswer]);

  const sendNowRef = useRef<(id: string) => Promise<void>>(async () => {});

  const composerSend = useCallback(
    // `hold`: Alt+Enter, kept in the queued list for its Send now alone, whatever automatic sending or the agent's state says
    (text: string, clearDraft?: string, sendAnyway = false, agentOnly = false, now = false, hold = false): boolean | string | DraftRefusal | Promise<boolean | string | DraftRefusal> => {
      const pane = paneRef.current;
      if (pane !== null && answerPending) return false;
      // Codex's queue open in the terminal holds the input: a message would become the answer
      if (pane !== null && heldByOpenQueue) {
        return t("Codex has a question open in the terminal: answer it above, or close it there (alt+↓) to message Codex.");
      }
      // Send it: the draft a refusal named goes as the message, over itself (the server clears it, then
      // sends the same text). A menu opened since would take it as a choice, so it is never an answer
      const asDraft = clearDraft !== undefined && text === clearDraft;
      if (pane !== null && asDraft && answering !== null) return submitNote("agent_blocked", "");
      // a hold is typed into nothing now: it is never an answer, and its Send now checks the menu then
      if (pane !== null && answering !== null && !hold) {
        // never typed into the agent's menu: only as one of its options, or its own reply row
        const choice = answerFromText(answering, text);
        if (choice === null) return answerRefusal(answering);
        if (needsConfirmation(answering, choice)) {
          setPendingAnswer({ pane, promptId: answering.id, answer: choice });
          return true;
        }
        return sendAnswer(pane, answering, choice);
      }
      if (!socketRef.current?.connected || heldRef.current || secretRef.current !== null) return false;
      // A screen a peek left open in the terminal would take the message: Send says so and keeps it,
      // and the note's Send anyway sends it once (the recognizer may be wrong), as a plain send: it
      // answers this guard, never a box the server showed
      const notedStillOpen = stillOpenNotedRef.current;
      stillOpenNotedRef.current = false;
      const open = stillOpenRef.current;
      if (sendAnyway && notedStillOpen) sendAnyway = false;
      else if (!sendAnyway && !hold && open !== null && open.pane === pane) {
        stillOpenNotedRef.current = true;
        return { note: stillOpenNote(open), anyway: true, plain: true };
      }
      // herdr reads an idle Claude with a live subagent as working (a braille title spinner, and
      // "Waiting for N background agents to finish"); its own box at rest says it can take the message
      // a herdr-core server (`terminal-modes`) also shows a pane blocked while it reads a card its agent did not report.
      // Until this connection's features are known that cannot be told apart: a blocked pane is then taken as one
      const listening = socketRef.current;
      const cardWaits = listening?.featuresListed?.() === true ? listening.typesArrows() : true;
      const settled = composerDelivery(agent, agentStatus, cardWaits);
      const queued = settled === "queue" && inputAtRest?.() === true ? "immediate" : settled;
      const delivery: SubmitDelivery = hold ? "hold" : queued === "queue" && !settings.autoSendQueued ? "hold" : queued;
      // Send anyway answered a box seen at once: an agent that started working since would queue it unchecked.
      // Send it too: queued, the draft's text could go again after the draft itself was sent in the terminal
      if ((sendAnyway || asDraft) && delivery !== "immediate") return t("Not sent: the agent started working since. Check the terminal, then send again.");
      const known = knownOutcomes(pane);
      const seen = inputRowNow() === "ready";
      const navigation = chatNavigation.current;
      const socket = socketRef.current, session = sessionRef.current;
      const sentAt = Date.now();
      const sentAfter = pane === null ? null : waitingBaseline(waitingKey(machineId, pane));
      // a PC that cannot hold refuses a hold rather than queuing it to go on its own (HerdrSocket `holdOnly`)
      const draftKey = pane === null ? null : composerDraftKey(paneStorageId(machineId, pane));
      const command = draftKey === null ? undefined : composerDrafts.commandKey(draftKey, text);
      const result = submitComposerMessage(text, delivery, delivery === "immediate" ? clearDraft : undefined, sendAnyway, undefined, undefined, agentOnly, hold, command);
      return result === null ? false : result.then((answer) => {
        // Neither a dropped connection nor a cleared old draft proves this message was typed.
        // Without a receipt, leave the retryable composer text and report the uncertainty.
        if (!answer.ok) {
          if (draftKey !== null && command !== undefined && answer.code === "submit_partial" && answer.message === FALLBACK_ENTER_WITHHELD_MESSAGE) {
            composerDrafts.forgetCommand(draftKey, command);
          }
          return submitRefusal(answer.code, answer.message, answer.draft, answer.box, agent);
        }
        if (answer.unconfirmed && pane !== null) pendingMessages.keepUnconfirmed(paneStorageId(machineId, pane), text);
        // A queued follow-up was typed now only when its receipt says so: an ok with no `pending` also
        // answers a replayed id, or a row sent or discarded since
        const typedNow = answer.pending === undefined && !answer.unconfirmed && !answer.replayed && (delivery === "immediate" || answer.typedNow === true);
        if (typedNow) {
          if (paneRef.current === pane && socketRef.current === socket && sessionRef.current === session) {
            setChatLocalSend((current) => ({ key: current.key + 1, navigationGeneration: navigation }));
          }
          if (pane !== null) rememberWaitingSend(waitingKey(machineId, pane), text, sentAt, stampedBaseline(sentAfter, answer.sendingAt, sentAt));
        }
        if (pane !== null && typedNow) showSentCommand(pane, text, known, seen);
        if (now && !answer.replayed && answer.pending !== undefined) void sendNowRef.current(answer.pending.id);
        return true;
      });
    },
    [agent, agentStatus, answering, answerPending, heldByOpenQueue, sendAnswer, submitComposerMessage, queueStore, machineId, settings.autoSendQueued, showSentCommand, inputAtRest, inputRowNow, stillOpenNote],
  );

  const actOnPending = usePendingActions(deps);

  sendNowRef.current = (id) => actOnPending(id, "steer");

  return { composerSend, actOnPending, waitingAnswer };
}
