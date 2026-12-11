/**
 * GET /api/events: a Server-Sent Events stream that tells a client without /ws (the phone apps) when to refetch the
 * dashboard, a pane's conversation or its send queue. It carries signatures and pane ids, never what changed, and it
 * replays nothing: a client that reconnects refetches everything (docs/work-board-projects.md, "Change events").
 */
import type { ChangeEventName, ChangeEventPayloads, ChangeEventTopic } from "../shared/protocol.ts";
import { badRequest, jsonResponse, setRequestRoute } from "./http.ts";

export const CHANGE_EVENT_TOPICS: readonly ChangeEventTopic[] = ["dashboard", "conversation", "pending"];
const MAX_STREAMS = 32;
const MAX_PANES = 16;
const MAX_PANE_ID_CHARS = 128;
const KEEP_ALIVE_MS = 20_000;
const COALESCE_MS = 250;
const RETRY_MS = 3_000;
/** events are a few dozen bytes: a client this far behind is not reading, and its stream is dropped */
const QUEUE_BYTES = 64 * 1024;

/** where the changes come from: the board's store and the core (server-core.ts changeSources) */
export interface ChangeSources {
  onBoard(listener: () => void): () => void;
  onSession(listener: () => void): () => void;
  onPending(listener: (paneId: string) => void): () => void;
  onConversation(listener: (paneId: string, signature: string) => void): () => void;
  /** keeps the pane's conversation watched (as a /ws conversation-watch does) until the returned release */
  holdConversation(paneId: string): () => void;
  conversationSignature(paneId: string): string | null;
}

interface Subscriber {
  close(): void;
  dashboard(signature: string): void;
  conversation(paneId: string, signature: string): void;
  pending(paneId: string): void;
}

export class ChangeEvents {
  private readonly subscribers = new Set<Subscriber>();
  private readonly releases = new Set<() => void>();
  private revision = 0;
  private readonly maxStreams: number;
  private readonly keepAliveMs: number;
  private readonly coalesceMs: number;

  constructor(private readonly bootId: string, private readonly sources: ChangeSources, options: { maxStreams?: number; keepAliveMs?: number; coalesceMs?: number } = {}) {
    this.maxStreams = options.maxStreams ?? MAX_STREAMS;
    this.keepAliveMs = options.keepAliveMs ?? KEEP_ALIVE_MS;
    this.coalesceMs = options.coalesceMs ?? COALESCE_MS;
    // the revision counts with no stream open, so a client back after a gap sees a new signature
    const bump = (): void => {
      this.revision++;
      for (const subscriber of this.subscribers) subscriber.dashboard(this.signature());
    };
    this.releases.add(sources.onBoard(bump));
    this.releases.add(sources.onSession(bump));
    this.releases.add(sources.onPending((paneId) => { for (const subscriber of this.subscribers) subscriber.pending(paneId); }));
    this.releases.add(sources.onConversation((paneId, signature) => { for (const subscriber of this.subscribers) subscriber.conversation(paneId, signature); }));
  }

  /** the open streams, for tests and the limit */
  get streams(): number { return this.subscribers.size; }

  signature(): string { return `${this.bootId}:${this.revision}`; }

  stop(): void {
    for (const release of this.releases) release();
    this.releases.clear();
    for (const subscriber of [...this.subscribers]) subscriber.close();
  }

  /** GET /api/events, after the access gate (a reader's, a watching device's too); `timeout` is Bun's per-request one */
  handle(request: Request, url: URL, timeout: (request: Request, seconds: number) => void, endsWith?: (close: () => void) => () => void): Response {
    setRequestRoute(url.pathname);
    if (request.method !== "GET") return badRequest("method_not_allowed", "use GET");
    const asked = url.searchParams.getAll("topics").flatMap((value) => value.split(",")).map((topic) => topic.trim()).filter(Boolean);
    const unknown = asked.filter((topic) => !(CHANGE_EVENT_TOPICS as readonly string[]).includes(topic));
    if (unknown.length > 0) return badRequest("invalid_topics", `topics must be among ${CHANGE_EVENT_TOPICS.join(", ")}`);
    const topics = new Set((asked.length > 0 ? asked : CHANGE_EVENT_TOPICS) as ChangeEventTopic[]);
    const paneIds = url.searchParams.getAll("pane_id");
    if (paneIds.some((paneId) => !paneId.trim() || paneId.length > MAX_PANE_ID_CHARS)) return badRequest("invalid_pane_id", `each pane_id must be a nonempty string of at most ${MAX_PANE_ID_CHARS} characters`);
    const panes = new Set(paneIds);
    if (panes.size > MAX_PANES) return badRequest("too_many_panes", `at most ${MAX_PANES} pane_id values per stream`);
    if (this.subscribers.size >= this.maxStreams) {
      return jsonResponse({ error: { code: "too_many_event_streams", message: `at most ${this.maxStreams} event streams are open at once` } }, 503, { "retry-after": "30", "cache-control": "no-store" });
    }
    // the stream lives until the client leaves: Bun's idle cutoff must not end it
    timeout(request, 0);
    return this.open(request, topics, panes, endsWith);
  }

  private open(request: Request, topics: ReadonlySet<ChangeEventTopic>, panes: ReadonlySet<string>, endsWith?: (close: () => void) => () => void): Response {
    const encoder = new TextEncoder();
    const hub = this;
    let id = 0;
    let closed = false;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const holds: Array<() => void> = [];
    let keepAlive: ReturnType<typeof setInterval> | undefined;
    let unwatchEnd: (() => void) | undefined;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      hub.subscribers.delete(subscriber);
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const release of holds.splice(0)) release();
      clearInterval(keepAlive);
      unwatchEnd?.();
      request.signal.removeEventListener("abort", close);
    };
    function close(): void {
      if (closed) return;
      cleanup();
      try { controller.close(); } catch {}
    }
    const write = (text: string): void => {
      if (closed) return;
      if ((controller.desiredSize ?? 0) <= 0) {
        cleanup();
        try { controller.error(new Error("change events: client fell behind")); } catch {}
        return;
      }
      try { controller.enqueue(encoder.encode(text)); } catch { cleanup(); }
    };
    const emit = <N extends ChangeEventName>(name: N, data: ChangeEventPayloads[N]): void => {
      write(`id: ${++id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    // a burst becomes one event per key, sent with the latest value at most coalesceMs after the first
    const latest = new Map<string, () => void>();
    const coalesce = (key: string, send: () => void): void => {
      latest.set(key, send);
      if (timers.has(key)) return;
      timers.set(key, setTimeout(() => {
        timers.delete(key);
        const pending = latest.get(key);
        latest.delete(key);
        pending?.();
      }, hub.coalesceMs));
    };
    const subscriber: Subscriber = {
      close,
      dashboard(signature) { if (topics.has("dashboard")) coalesce("dashboard", () => emit("dashboard-changed", { signature })); },
      conversation(paneId, signature) {
        if (topics.has("conversation") && panes.has(paneId)) coalesce(`conversation\0${paneId}`, () => emit("conversation-changed", { pane_id: paneId, signature }));
      },
      pending(paneId) { if (topics.has("pending") && panes.has(paneId)) coalesce(`pending\0${paneId}`, () => emit("pending-changed", { pane_id: paneId })); },
    };
    const stream = new ReadableStream<Uint8Array>({
      start(opened) {
        controller = opened;
        hub.subscribers.add(subscriber);
        if (topics.has("conversation")) for (const paneId of panes) holds.push(hub.sources.holdConversation(paneId));
        write(`retry: ${RETRY_MS}\n\n`);
        emit("ready", {
          topics: CHANGE_EVENT_TOPICS.filter((topic) => topics.has(topic)),
          dashboard: topics.has("dashboard") ? { signature: hub.signature() } : null,
          conversations: topics.has("conversation") ? [...panes].map((paneId) => ({ pane_id: paneId, signature: hub.sources.conversationSignature(paneId) })) : [],
          pending: topics.has("pending") ? [...panes].map((paneId) => ({ pane_id: paneId })) : [],
        });
        keepAlive = setInterval(() => write(": keep-alive\n\n"), hub.keepAliveMs);
        // a stream ends with what let it in: a device's revoke, a lock, a blocked tailnet node
        unwatchEnd = endsWith?.(close);
        if (closed) { unwatchEnd?.(); return; }
        request.signal.addEventListener("abort", close, { once: true });
        if (request.signal.aborted) close();
      },
      cancel() { cleanup(); },
    }, new ByteLengthQueuingStrategy({ highWaterMark: QUEUE_BYTES }));
    return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
  }
}
