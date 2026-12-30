import { randomUUID } from "node:crypto";
import { askMessage, type KanbanUserAsk } from "../shared/kanban.ts";
import { badRequest, conflictResponse, jsonResponse } from "./http.ts";
import type { PaneSendResponse } from "../shared/protocol.ts";
import { askInteger, askText, KanbanAskNotFound, publicAsk, type StoredAsk } from "./kanban-asks.ts";
import { dashboardContext } from "./kanban-dashboard.ts";
import { acceptedKanbanSend, dispatcherDelivery, type KanbanDeliveryOptions } from "./kanban-delivery.ts";
import type { KanbanDeps, KanbanStore } from "./kanban.ts";
import { PendingInputError } from "./pending-input.ts";

const LEASE_MS = 30_000;
export const ANSWER_DELIVERY_GRACE_MS = 5 * 60_000;
const hash = (token: string) => new Bun.CryptoHasher("sha256").update(token).digest("hex");
const busy = () => conflictResponse("routing_conflict", "This answer is no longer available for that operation");
const stale = () => conflictResponse("stale_lease", "The token does not own this delivery");
const fallbackSends = new WeakMap<KanbanStore, Set<number>>();
export const fallbackRequestId = (id: number, attemptId: string): string => `kanban-ask:${id}:${attemptId}`;

export function pendingCardAnswers(store: KanbanStore, now: number): KanbanUserAsk[] {
  return store.projectAnswers()
    .filter(({ route, routing }) => route === "card" && routing && now < routing.fallback_at && claimable(routing, now))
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
  if (ask.route !== "card") return busy();
  const token = payload["token"];
  const lease_hash = typeof token === "string" && token.length === 36 ? hash(token) : "";
  const available = claimable(route, now);
  const owned = route.phase === "claimed" && !available && route.lease_hash === lease_hash;
  const save = (next: NonNullable<StoredAsk["routing"]>) => jsonResponse({ ask: store.changeRouting(ask, next) });
  const answer = ask.answer!;
  const delivery = answer.attachments?.length ? { delivery_text: askMessage(ask, answer.option, answer.text, answer.attachments) } : {};
  const { fallback_at } = route;

  if (action === "delivered") {
    const lead = "lease_hash" in route && (route.phase === "started" || route.phase === "delivered")
      ? { pane: route.pane_id, hash: route.lease_hash }
      : "lead_lease_hash" in route ? { pane: route.lead_pane_id, hash: route.lead_lease_hash } : undefined;
    if (!lead?.pane || lead.hash !== lease_hash) return stale();
    if (askText(payload["pane_id"], "pane_id", 256, false) !== lead.pane) return busy();
    if (route.phase === "delivered") return jsonResponse({ ask: publicAsk(ask), duplicate: true });
    return save({ phase: "delivered", fallback_at, lease_hash, pane_id: lead.pane });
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
  if (route.sent) return conflictResponse("fallback_sent", "Delivery was recorded. Resolve the ask instead");
  if (!peekPaneSend) return conflictResponse("fallback_unconfirmed", "Dispatcher receipts are unavailable");
  const send = await peekPaneSend(route.pane_id, fallbackRequestId(ask.id, route.attempt_id));
  if (store.getAsk(ask.id)?.revision !== ask.revision) return busy();
  if (send?.state === "sent") return conflictResponse("fallback_sent", "Delivery was recorded. Resolve the ask instead");
  if (send?.pending || send?.state === "queued" || send?.state === "held") return conflictResponse("fallback_busy", "The dispatcher still owns this queue row");
  if (send?.state !== "refused" && payload["not_sent"] !== true) {
    return conflictResponse("fallback_unconfirmed", "The prior attempt has no definite no-write receipt");
  }
  return jsonResponse({ ask: resetDispatcherAttempt(store, ask, Math.min(now, route.fallback_at)) });
}

type DispatcherAttempt = Extract<NonNullable<StoredAsk["routing"]>, { attempt_id: string }>;
const dispatcherAttempt = (route: KanbanUserAsk["routing"]): route is DispatcherAttempt =>
  route?.phase === "fallback_started" || route?.phase === "fallback_accepted";

function resetDispatcherAttempt(store: KanbanStore, ask: StoredAsk, fallback_at: number): KanbanUserAsk {
  const route = ask.routing;
  if (dispatcherAttempt(route) && route.lead_pane_id && route.lead_lease_hash) {
    return store.changeRouting(ask, { phase: "started", fallback_at, pane_id: route.lead_pane_id, lease_hash: route.lead_lease_hash });
  }
  return store.changeRouting(ask, { phase: "pending", fallback_at });
}

function due(ask: KanbanUserAsk, now: number): boolean {
  const route = ask.routing;
  if (ask.state !== "answered" || !route || now < route.fallback_at) return false;
  return claimable(route, now) || route.phase === "started" && now >= ask.answer!.at + ANSWER_DELIVERY_GRACE_MS;
}

const deliveryWarnings = new WeakMap<KanbanStore, Map<number, string>>();
function warnDelivery(store: KanbanStore, ask: KanbanUserAsk, reason: string, pane?: string): void {
  let warnings = deliveryWarnings.get(store);
  if (!warnings) deliveryWarnings.set(store, warnings = new Map());
  const attempt = dispatcherAttempt(ask.routing) ? ask.routing.attempt_id : undefined;
  const entry = JSON.stringify({ ask_id: ask.id, pane_id: pane, reason, attempt_id: attempt });
  if (warnings.get(ask.id) === entry) return;
  warnings.set(ask.id, entry);
  console.warn("kanban: answer delivery", entry);
}

export async function sendDispatcherAnswer(store: KanbanStore, started: KanbanUserAsk, sendPane: NonNullable<KanbanDeliveryOptions["sendPane"]>): Promise<PaneSendResponse | undefined> {
  const route = started.routing as DispatcherAttempt;
  const { pane_id, attempt_id, fallback_at, lead_pane_id } = route;
  const answer = started.answer!;
  const request_id = fallbackRequestId(started.id, attempt_id);
  let active = fallbackSends.get(store);
  if (!active) fallbackSends.set(store, active = new Set());
  active.add(started.id);
  const currentAttempt = () => {
    const current = store.getStoredAsk(started.id);
    return current?.state === "answered" && dispatcherAttempt(current.routing) && current.routing.attempt_id === attempt_id ? current : undefined;
  };
  try {
    const message = askMessage(started, answer.option, answer.text, answer.attachments);
    const text = lead_pane_id ? `Delivery to lead ${lead_pane_id} could not be confirmed. Please review this answer.

${message}` : message;
    const send = await sendPane({ pane_id, request_id, text, delivery: "queue", agent_only: true, ask_answer: true, beforeWrite: () => {
      const current = currentAttempt();
      if (!current) return;
      const attempt = current.routing as DispatcherAttempt;
      if (!attempt.write_started) store.changeRouting(current, { ...attempt, write_started: true });
    } });
    const current = currentAttempt();
    if (!current) return send;
    if (acceptedKanbanSend(send)) {
      store.changeRouting(current, { ...current.routing as DispatcherAttempt, phase: "fallback_accepted",
        ...(send.state === "sent" ? { sent: true } : {}) });
    } else {
      warnDelivery(store, current, send.code ?? send.state, pane_id);
      if (send.state === "refused") resetDispatcherAttempt(store, current, fallback_at);
      else if (send.state === "uncertain") store.changeRouting(current, { ...current.routing as DispatcherAttempt, write_started: true });
    }
    return send;
  } catch (error) {
    const current = currentAttempt();
    if (current) {
      const code = error instanceof PendingInputError ? error.code : "send_outcome_unknown";
      warnDelivery(store, current, code, pane_id);
      if (code === "pending_limit") resetDispatcherAttempt(store, current, fallback_at);
    }
    return undefined;
  } finally { active.delete(started.id); }
}

async function reconcileDispatcherAttempt(store: KanbanStore, ask: KanbanUserAsk, options: KanbanDeliveryOptions): Promise<void> {
  const route = ask.routing;
  if (!dispatcherAttempt(route) || route.sent || fallbackSends.get(store)?.has(ask.id) || !options.peekPaneSend) return;
  const send = await options.peekPaneSend(route.pane_id, fallbackRequestId(ask.id, route.attempt_id));
  const current = store.getStoredAsk(ask.id);
  if (!current || current.revision !== ask.revision) return;
  if (send?.state === "sent") {
    store.changeRouting(current, { ...current.routing as DispatcherAttempt, phase: "fallback_accepted", sent: true });
  } else if (send?.state === "refused" || (!send && route.write_started === false)) {
    warnDelivery(store, ask, send?.code ?? "queue_lost_before_write", route.pane_id);
    resetDispatcherAttempt(store, current, route.fallback_at);
  }
}

/** Reconcile volatile native receipts before booking another dispatcher send. */
export async function fallbackCardAnswers(store: KanbanStore, deps: KanbanDeps, options: KanbanDeliveryOptions): Promise<void> {
  const answers = store.projectAnswers();
  const warnings = deliveryWarnings.get(store);
  if (warnings) {
    const ids = new Set(answers.map(({ id }) => id));
    for (const id of warnings.keys()) if (!ids.has(id)) warnings.delete(id);
  }
  for (const ask of answers) {
    try { await reconcileDispatcherAttempt(store, ask, options); }
    catch { warnDelivery(store, ask, "receipt_reconciliation_failed", ask.routing && "pane_id" in ask.routing ? ask.routing.pane_id : undefined); }
  }

  const now = deps.now();
  const candidates = store.projectAnswers();
  for (const ask of candidates) {
    if (now < ask.answer!.at + ANSWER_DELIVERY_GRACE_MS || (dispatcherAttempt(ask.routing) && ask.routing.sent)) continue;
    if (!due(ask, now)) warnDelivery(store, ask, "delivery_unconfirmed", ask.routing && "pane_id" in ask.routing ? ask.routing.pane_id : undefined);
  }
  if (!candidates.some((ask) => due(ask, now))) return;
  const { dispatcher } = await dashboardContext(deps, options);
  const delivery = dispatcherDelivery(dispatcher, undefined, options);
  for (const candidate of candidates) {
    const ask = store.getStoredAsk(candidate.id);
    if (!ask || !due(ask, deps.now())) continue;
    if (delivery instanceof Response) {
      if (now >= ask.answer!.at + ANSWER_DELIVERY_GRACE_MS) warnDelivery(store, ask, `dispatcher_${dispatcher.state}`, dispatcher.pane_id ?? undefined);
      continue;
    }
    const route = ask.routing!;
    if (route.phase === "started") warnDelivery(store, ask, "lead_delivery_unconfirmed", route.pane_id);
    const started = store.changeRouting(ask, { phase: "fallback_started", pane_id: delivery.paneId,
      attempt_id: randomUUID(), fallback_at: route.fallback_at, write_started: false,
      ...(route.phase === "started" ? { lead_pane_id: route.pane_id, lead_lease_hash: route.lease_hash } : {}),
    });
    await sendDispatcherAnswer(store, started, delivery.sendPane);
  }
}
