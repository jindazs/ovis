import { MAX_ASK_OPTION_CHARS, type KanbanUserAsk } from "../shared/kanban.ts";
import { askInteger, askText, KanbanAskValidation } from "./kanban-asks.ts";
import { dashboardContext } from "./kanban-dashboard.ts";
import { acceptedKanbanSend, deliveryIdentity, dispatcherDelivery, dispatcherInput, kanbanDeliveryError, kanbanFlight, type KanbanDeliveryOptions } from "./kanban-delivery.ts";
import { badRequest, jsonResponse } from "./http.ts";
import type { KanbanDeps, KanbanStore } from "./kanban.ts";

export function askMessage(ask: KanbanUserAsk, option: string | null, text: string): string {
  const content = option ? option + (text ? ` — ${text}` : "") : text;
  return `[${ask.project}] Q#${ask.id}: ${content} [ask:${ask.id}]`;
}

const answerPanes = new WeakMap<KanbanStore, Map<number, { requestId: string; paneId: string }>>();
const missing = () => jsonResponse({ error: { code: "ask_not_found", message: "no ask with that id" } }, 404);
const stale = (ask: KanbanUserAsk) => jsonResponse({ error: { code: "stale_ask", message: "The ask has changed" }, ask }, 409);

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
    if (!option && !text) throw new KanbanAskValidation("invalid_ask", "option or text is required");
    return kanbanFlight(store, `ask:${id}`, identity.request_id, { code: "ask_in_flight", message: "An answer for this ask is in flight" }, async () => {
      let ask = store.getAsk(id);
      if (!ask) return missing();
      const requestId = `kanban-ask:${id}:${identity.request_id}`;
      if (ask.answer?.request_id === identity.request_id) {
        if (ask.route === "card") return jsonResponse({ ask, duplicate: true, dispatcher_pane_id: null });
        const receipt = answerPanes.get(store)?.get(id);
        const paneId = (receipt?.requestId === identity.request_id ? receipt.paneId : undefined) ?? (payload["dispatcher_pane_id"] as string | undefined) ?? null;
        let send;
        try { send = paneId ? await options.peekPaneSend?.(paneId, requestId) : undefined; } catch { /* a durable answer outlives its volatile receipt */ }
        return jsonResponse({ ask, duplicate: true, dispatcher_pane_id: paneId, ...(send ? { send } : {}) });
      }
      if (ask.state !== "open" || ask.revision !== revision) return stale(ask);
      if (option !== null && !ask.options.includes(option)) throw new KanbanAskValidation("invalid_ask", "option must match an ask option");
      if (ask.route === "card") {
        ask = store.answerAsk(id, revision, { text, option, at: deps.now(), request_id: identity.request_id, source: "ui" });
        return jsonResponse({ ask, dispatcher_pane_id: null });
      }
      const { dispatcher } = await dashboardContext(deps, options);
      const delivery = dispatcherDelivery(dispatcher, payload["dispatcher_pane_id"], options);
      if (delivery instanceof Response) return delivery;
      const { paneId, sendPane } = delivery;
      ask = store.getAsk(id);
      if (!ask) return missing();
      if (ask.state !== "open" || ask.revision !== revision) return stale(ask);
      const send = await sendPane({ pane_id: paneId, request_id: requestId, text: askMessage(ask, option, text), delivery: "queue", agent_only: true, ask_answer: true });
      ask = store.getAsk(id);
      if (!ask) return missing();
      if (ask.state !== "open" || ask.revision !== revision) return stale(ask);
      if (acceptedKanbanSend(send)) {
        ask = store.answerAsk(id, revision, { text, option, at: deps.now(), request_id: identity.request_id, source: "ui" });
        let receipts = answerPanes.get(store);
        if (!receipts) { receipts = new Map(); answerPanes.set(store, receipts); }
        for (const key of receipts.keys()) if (!store.getAsk(key)) receipts.delete(key);
        receipts.set(id, { requestId: identity.request_id, paneId });
      }
      return jsonResponse({ ask, send, dispatcher_pane_id: paneId });
    });
  } catch (error) { return kanbanDeliveryError(error); }
}
