import { MAX_FILES_PER_MESSAGE } from "../shared/attachments.ts";
import { MAX_ASK_OPTION_CHARS, type KanbanUserAsk } from "../shared/kanban.ts";
import { readAskAttachment, uploadFileAttachment } from "./file-attachments.ts";
import { readProjectConfig } from "./kanban-projects.ts";
import { askInteger, askText, KanbanAskValidation } from "./kanban-asks.ts";
import { dashboardContext } from "./kanban-dashboard.ts";
import { acceptedKanbanSend, deliveryIdentity, dispatcherDelivery, dispatcherInput, kanbanDeliveryError, kanbanFlight, type KanbanDeliveryOptions } from "./kanban-delivery.ts";
import { badRequest, conflictResponse, jsonResponse } from "./http.ts";
import type { KanbanDeps, KanbanStore } from "./kanban.ts";
import { fallbackRequestId, sendDispatcherAnswer } from "./kanban-card-answers.ts";

const missing = () => jsonResponse({ error: { code: "ask_not_found", message: "no ask with that id" } }, 404);
const stale = (ask: KanbanUserAsk) => jsonResponse({ error: { code: "stale_ask", message: "The ask has changed" }, ask }, 409);

const askAttachmentCwd = (stateDir: string | undefined) => readProjectConfig(stateDir).projectsRoot ?? stateDir;

export async function kanbanAskAttachment(request: Request, store: KanbanStore, options: KanbanDeliveryOptions): Promise<Response> {
  const id = Number(new URL(request.url).searchParams.get("id"));
  if (!askInteger(id) || id === 0) return badRequest("invalid_ask", "id must be a positive integer");
  const ask = store.getAsk(id);
  if (!ask) return missing();
  if (ask.state !== "open") return conflictResponse("stale_ask", "The ask has changed");
  return uploadFileAttachment(request, () => askAttachmentCwd(options.stateDir), id);
}

function attachmentRefs(value: unknown): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_FILES_PER_MESSAGE || new Set(value).size !== value.length) {
    throw new KanbanAskValidation("invalid_attachment_refs", `provide at most ${MAX_FILES_PER_MESSAGE} distinct attachment references`);
  }
  return value;
}

export async function kanbanAskAnswer(payload: Record<string, unknown>, store: KanbanStore, deps: KanbanDeps, options: KanbanDeliveryOptions): Promise<Response> {
  try {
    const id = payload["id"];
    if (!askInteger(id) || id === 0) throw new KanbanAskValidation("invalid_ask", "id must be a positive integer");
    const revision = payload["revision"];
    if (!askInteger(revision)) return badRequest("invalid_revision", "revision must be a non-negative integer");
    const identity = deliveryIdentity(payload);
    if (identity instanceof Response) return identity;
    const dispatcherFault = dispatcherInput(payload);
    if (dispatcherFault) return dispatcherFault;
    const option = payload["option"] === undefined ? null : askText(payload["option"], "option", MAX_ASK_OPTION_CHARS, false);
    const text = payload["text"] === undefined || payload["text"] === "" ? "" : askText(payload["text"], "answer text");
    const refs = attachmentRefs(payload["attachment_refs"]);
    if (!option && !text && !refs.length) throw new KanbanAskValidation("invalid_ask", "option, text or an attachment is required");
    return kanbanFlight(store, `ask:${id}`, identity.request_id, { code: "ask_in_flight", message: "An answer for this ask is in flight" }, async () => {
      let ask = store.getAsk(id);
      if (!ask) return missing();
      if (ask.answer?.request_id === identity.request_id) {
        if (ask.route === "card") return jsonResponse({ ask, duplicate: true, dispatcher_pane_id: null });
        const routing = ask.routing;
        const attempt = routing && "attempt_id" in routing ? routing : undefined;
        const paneId = attempt?.pane_id ?? (payload["dispatcher_pane_id"] as string | undefined) ?? null;
        const requestId = fallbackRequestId(id, attempt?.attempt_id ?? identity.request_id);
        let send;
        try { send = paneId ? await options.peekPaneSend?.(paneId, requestId) : undefined; } catch { /* a durable answer outlives its volatile receipt */ }
        return jsonResponse({ ask, duplicate: true, dispatcher_pane_id: paneId, ...(send ? { send } : {}) });
      }
      if (ask.state !== "open" || ask.revision !== revision) return stale(ask);
      if (option !== null && !ask.options.includes(option)) throw new KanbanAskValidation("invalid_ask", "option must match an ask option");
      const cwd = refs.length ? askAttachmentCwd(options.stateDir) : undefined;
      const attachments = refs.map((ref) => {
        const attachment = readAskAttachment(cwd, id, ref);
        if (!attachment) throw new KanbanAskValidation("invalid_attachment_refs", "an attachment was not found for this ask");
        return attachment;
      });
      const answer = { text, option, ...(attachments.length ? { attachments } : {}), request_id: identity.request_id, source: "ui" as const };
      if (ask.route === "card") {
        ask = store.answerAsk(id, revision, { ...answer, at: deps.now() });
        return jsonResponse({ ask, dispatcher_pane_id: null });
      }
      const { dispatcher } = await dashboardContext(deps, options);
      const delivery = dispatcherDelivery(dispatcher, payload["dispatcher_pane_id"], options);
      if (delivery instanceof Response) return delivery;
      const { paneId, sendPane } = delivery;
      ask = store.getAsk(id);
      if (!ask) return missing();
      if (ask.state !== "open" || ask.revision !== revision) return stale(ask);
      const at = deps.now();
      const started = store.answerAsk(id, revision, { ...answer, at }, { phase: "fallback_started",
        pane_id: paneId, attempt_id: identity.request_id, fallback_at: at, write_started: false });
      const send = await sendDispatcherAnswer(store, started, sendPane);
      ask = store.getAsk(id);
      if (!ask) return missing();
      // Older clients recognize acceptance through send.state. This answer is in the durable
      // Kanban queue even when the native attempt could not be accepted.
      const receipt = send && acceptedKanbanSend(send) ? send : {
        ok: true, state: "queued", request_id: fallbackRequestId(id, identity.request_id), pane_id: paneId, duplicate: false,
      };
      return jsonResponse({ ask, send: receipt, dispatcher_pane_id: paneId });
    });
  } catch (error) { return kanbanDeliveryError(error); }
}
