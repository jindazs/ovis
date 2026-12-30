import { randomUUID } from "node:crypto";
import { askMessage, type KanbanUserAsk } from "../shared/kanban.ts";
import { badRequest, conflictResponse, jsonResponse } from "./http.ts";
import { askInteger, askText, KanbanAskNotFound, publicAsk, type StoredAsk } from "./kanban-asks.ts";
import { dashboardContext } from "./kanban-dashboard.ts";
import { acceptedKanbanSend, dispatcherDelivery, type KanbanDeliveryOptions } from "./kanban-delivery.ts";
import type { KanbanDeps, KanbanStore } from "./kanban.ts";
import { PendingInputError } from "./pending-input.ts";

const LEASE_MS = 30_000;
const hash = (token: string) => new Bun.CryptoHasher("sha256").update(token).digest("hex");
const busy = () => conflictResponse("routing_conflict", "This answer is no longer available for that operation");
const stale = () => conflictResponse("stale_lease", "The token does not own this delivery");
const fallbackSends = new WeakMap<KanbanStore, Set<number>>();
const fallbackRequestId = (id: number, attemptId: string): string => `kanban-ask:${id}:${attemptId}`;

export function pendingCardAnswers(store: KanbanStore, now: number): KanbanUserAsk[] {
  return store.projectAnswers()
    .filter(({ routing }) => routing && now < routing.fallback_at && claimable(routing, now))
    .sort((a, b) => a.answer!.at - b.answer!.at || a.id - b.id);
}

function claimable(route: NonNullable<KanbanUserAsk["routing"]>, now: number): boolean {
  return route.phase === "pending" || route.phase === "claimed" && route.expires_at <= now;
}

export async function cardAnswerAction(store: KanbanStore, now: number, action: string, payload: Record<string, unknown>, options: KanbanDeliveryOptions): Promise<Response> {
  const id = payload["id"];
  if (!askInteger(id) || id === 0) return badRequest("invalid_ask", "id must be a positive integer");
  const ask = store.getStoredAsk(id);
  if (!ask) throw new KanbanAskNotFound();
  const route = ask.routing;
  if (!route) return busy();
  if (action === "fallback-retry") return retryFallback(store, ask, now, payload, options);
  const token = payload["token"];
  const lease_hash = typeof token === "string" && token.length === 36 ? hash(token) : "";
  const available = claimable(route, now);
  const owned = route.phase === "claimed" && !available && route.lease_hash === lease_hash;
  const save = (next: NonNullable<StoredAsk["routing"]>) => jsonResponse({ ask: store.changeRouting(ask, next) });
  const answer = ask.answer!;
  const delivery = answer.attachments?.length ? { delivery_text: askMessage(ask, answer.option, answer.text, answer.attachments) } : {};
  const { fallback_at } = route;

  if (action === "delivered") {
    if ((route.phase !== "started" && route.phase !== "delivered") || route.lease_hash !== lease_hash) return stale();
    if (askText(payload["pane_id"], "pane_id", 256, false) !== route.pane_id) return busy();
    if (route.phase === "delivered") return jsonResponse({ ask: publicAsk(ask), duplicate: true });
    return save({ phase: "delivered", fallback_at, lease_hash, pane_id: route.pane_id });
  }
  if (ask.state !== "answered") return busy();
  if (route.phase === "started" && route.lease_hash === lease_hash) {
    if (action === "start") return askText(payload["pane_id"], "pane_id", 256, false) === route.pane_id
      ? jsonResponse({ ask: publicAsk(ask), duplicate: true, ...delivery }) : busy();
    // The watcher may only attest this when it can prove its send never crossed the write boundary.
    if (payload["not_sent"] === true && (action === "release" || action === "no-lead")) {
      return save({ phase: "pending", fallback_at: action === "no-lead" ? now : fallback_at });
    }
  }
  if (action === "claim") {
    if (!available || now >= fallback_at) return busy();
    if ("delivery_text" in delivery && payload["accepts_delivery_text"] !== true) {
      return conflictResponse("routing_conflict", "This answer includes files and needs a watcher that uses delivery_text");
    }
    const token = randomUUID();
    const expires_at = now + LEASE_MS;
    const claimed = store.changeRouting(ask, { phase: "claimed", fallback_at, lease_hash: hash(token), expires_at });
    return jsonResponse({ ask: claimed, token, expires_at }, 200, { "cache-control": "no-store" });
  }
  if (action === "no-lead" && token === undefined && available) return save({ phase: "pending", fallback_at: now });
  if (!owned) return stale();
  if (action === "release" || action === "no-lead") return save({ phase: "pending", fallback_at: action === "no-lead" ? now : fallback_at });
  const pane_id = askText(payload["pane_id"], "pane_id", 256, false);
  return jsonResponse({ ask: store.changeRouting(ask, { phase: "started", fallback_at, lease_hash, pane_id }), ...delivery });
}

async function retryFallback(store: KanbanStore, ask: StoredAsk, now: number, payload: Record<string, unknown>, { peekPaneSend }: KanbanDeliveryOptions): Promise<Response> {
  const route = ask.routing;
  if (ask.state !== "answered" || (route?.phase !== "fallback_started" && route?.phase !== "fallback_accepted")
    || route.attempt_id !== payload["attempt_id"]) return busy();
  if (payload["not_sent"] !== undefined && payload["not_sent"] !== true) return badRequest("invalid_ask", "not_sent must be true when supplied");
  if (fallbackSends.get(store)?.has(ask.id)) return conflictResponse("fallback_busy", "The dispatcher send is still in flight");
  if (!peekPaneSend) return conflictResponse("fallback_unconfirmed", "Dispatcher receipts are unavailable");
  const send = await peekPaneSend(route.pane_id, fallbackRequestId(ask.id, route.attempt_id));
  if (store.getAsk(ask.id)?.revision !== ask.revision) return busy();
  if (send?.state === "sent") return conflictResponse("fallback_sent", "Delivery was recorded. Resolve the ask instead");
  if (send?.pending || send?.state === "queued" || send?.state === "held") return conflictResponse("fallback_busy", "The dispatcher still owns this queue row");
  if (send?.state !== "refused" && payload["not_sent"] !== true) {
    return conflictResponse("fallback_unconfirmed", "The prior attempt has no definite no-write receipt");
  }
  return jsonResponse({ ask: store.changeRouting(ask, { phase: "pending", fallback_at: Math.min(now, route.fallback_at) }) });
}

function due(ask: KanbanUserAsk, now: number): boolean {
  const route = ask.routing;
  return ask.state === "answered" && !!route && now >= route.fallback_at && claimable(route, now);
}

/** Persist the fence before crossing the send boundary. Only a definite refusal permits another attempt. */
export async function fallbackCardAnswers(store: KanbanStore, deps: KanbanDeps, options: KanbanDeliveryOptions): Promise<void> {
  const now = deps.now();
  const candidates = store.projectAnswers().filter((ask) => due(ask, now));
  if (!candidates.length) return;
  const { dispatcher } = await dashboardContext(deps, options);
  const delivery = dispatcherDelivery(dispatcher, undefined, options);
  if (delivery instanceof Response) return;
  const { paneId, sendPane } = delivery;
  let active = fallbackSends.get(store);
  if (!active) fallbackSends.set(store, active = new Set());
  for (const candidate of candidates) {
    const ask = store.getAsk(candidate.id);
    if (!ask || !due(ask, deps.now())) continue;
    const attempt_id = randomUUID();
    const fallback_at = ask.routing!.fallback_at;
    const started = store.changeRouting(ask, { phase: "fallback_started", pane_id: paneId, attempt_id, fallback_at });
    const answer = ask.answer!;
    active.add(ask.id);
    try {
      const send = await sendPane({ pane_id: paneId, request_id: fallbackRequestId(ask.id, attempt_id), text: askMessage(ask, answer.option, answer.text, answer.attachments), delivery: "queue", agent_only: true, ask_answer: true }).catch((error: unknown) => {
        if (error instanceof PendingInputError && error.code === "pending_limit") return undefined;
        console.warn("kanban: dispatcher delivery outcome is unknown for ask", ask.id);
        return null;
      });
      if (send === null) continue;
      // The dispatcher may already have resolved the ask from the marker it received.
      if (store.getAsk(ask.id)?.state === "resolved") continue;
      if (send && acceptedKanbanSend(send)) {
        store.changeRouting(started, { phase: "fallback_accepted", pane_id: paneId, attempt_id, fallback_at });
      } else if (!send || send.state === "refused") {
        store.changeRouting(started, { phase: "pending", fallback_at });
      }
    } finally {
      active.delete(ask.id);
    }
  }
}
