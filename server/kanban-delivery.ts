import type { DispatcherInfo } from "../shared/kanban.ts";
import type { PaneSendRequest, PaneSendResponse } from "../shared/protocol.ts";
import { badRequest, conflictResponse, errorResponse, jsonResponse } from "./http.ts";
import { KanbanAskNotFound, KanbanAskValidation } from "./kanban-asks.ts";
import type { ProjectOptions } from "./kanban-projects.ts";
import type { KanbanStore } from "./kanban.ts";
import { PendingInputError } from "./pending-input.ts";

export interface KanbanDeliveryOptions extends ProjectOptions {
  sendPane?: (request: PaneSendRequest & { ask_answer?: true; beforeWrite?: () => void }) => Promise<PaneSendResponse>;
  peekPaneSend?: (paneId: string, requestId: string) => Promise<PaneSendResponse> | undefined;
}
const flights = new WeakMap<KanbanStore, Map<string, { requestId: string; answer: Promise<Response> }>>();

/** Target keys include their domain so a card and an ask never share a flight. */
export async function kanbanFlight(store: KanbanStore, target: string, requestId: string, conflict: { code: string; message: string }, run: () => Promise<Response>): Promise<Response> {
  let book = flights.get(store);
  if (!book) { book = new Map(); flights.set(store, book); }
  const flight = book.get(target);
  if (flight) return flight.requestId === requestId ? (await flight.answer).clone() : conflictResponse(conflict.code, conflict.message);
  const answer = Promise.resolve().then(run).catch(kanbanDeliveryError);
  book.set(target, { requestId, answer });
  try { return (await answer).clone(); } finally { book.delete(target); }
}

export function deliveryIdentity(payload: Record<string, unknown>): { request_id: string; locale: "en" | "ja" | "ko" | "zh" } | Response {
  if (typeof payload["request_id"] !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(payload["request_id"])) return badRequest("invalid_request_id", "request_id must be 1 to 128 letters, digits, dots, underscores, colons or hyphens");
  if (payload["locale"] !== undefined && (typeof payload["locale"] !== "string" || !["en", "ja", "ko", "zh"].includes(payload["locale"]))) return badRequest("invalid_locale", "locale must be en, ja, ko or zh");
  return { request_id: payload["request_id"], locale: (payload["locale"] ?? "en") as "en" | "ja" | "ko" | "zh" };
}

export function dispatcherInput(payload: Record<string, unknown>): Response | null {
  return payload["dispatcher_pane_id"] !== undefined && (typeof payload["dispatcher_pane_id"] !== "string" || !payload["dispatcher_pane_id"].trim())
    ? badRequest("invalid_dispatcher_pane_id", "dispatcher_pane_id must be a non-empty string") : null;
}

export function dispatcherDelivery(dispatcher: DispatcherInfo, requested: unknown, options: KanbanDeliveryOptions): { paneId: string; sendPane: NonNullable<KanbanDeliveryOptions["sendPane"]> } | Response {
  let paneId = dispatcher.pane_id;
  if (dispatcher.state === "ambiguous") {
    if (!dispatcher.candidates.some((candidate) => candidate.pane_id === requested)) return conflictResponse("dispatcher_ambiguous", "Choose a dispatcher candidate");
    paneId = requested as string;
  } else if (dispatcher.state === "none" || dispatcher.state === "missing" || !paneId) return conflictResponse("dispatcher_not_found", "No dispatcher is available");
  else if (requested !== undefined && requested !== paneId) return conflictResponse("dispatcher_mismatch", "The dispatcher has changed");
  if (!options.sendPane) return jsonResponse({ error: { code: "not_found", message: "Native pane sends are unavailable" } }, 404);
  return { paneId: paneId!, sendPane: options.sendPane };
}

export const acceptedKanbanSend = (send: PaneSendResponse): boolean => send.ok && ["sent", "queued", "held"].includes(send.state);

export function kanbanDeliveryError(error: unknown): Response {
  if (error instanceof KanbanAskValidation) return badRequest(error.code, error.message);
  if (error instanceof KanbanAskNotFound) return jsonResponse({ error: { code: error.code, message: error.message } }, 404);
  return error instanceof PendingInputError ? jsonResponse({ error: { code: error.code, message: error.message } }, error.code === "request_id_conflict" ? 409 : 503) : errorResponse(error);
}
