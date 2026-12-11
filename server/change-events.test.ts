import { expect, it } from "bun:test";
import { ChangeEvents, type ChangeSources } from "./change-events.ts";

/** sources whose changes the test makes, counting what the hub holds */
function fakeSources() {
  const board = new Set<() => void>(), session = new Set<() => void>();
  const pending = new Set<(paneId: string) => void>(), conversation = new Set<(paneId: string, signature: string) => void>();
  const holds = new Map<string, number>();
  const signatures = new Map<string, string>();
  const listen = <T>(set: Set<T>) => (listener: T) => { set.add(listener); return () => { set.delete(listener); }; };
  const sources: ChangeSources = {
    onBoard: listen(board), onSession: listen(session), onPending: listen(pending), onConversation: listen(conversation),
    holdConversation(paneId) {
      holds.set(paneId, (holds.get(paneId) ?? 0) + 1);
      let held = true;
      return () => { if (held) { held = false; holds.set(paneId, holds.get(paneId)! - 1); } };
    },
    conversationSignature: (paneId) => signatures.get(paneId) ?? null,
  };
  return {
    sources, holds, signatures,
    listeners: () => board.size + session.size + pending.size + conversation.size,
    board: () => { for (const listener of board) listener(); },
    session: () => { for (const listener of session) listener(); },
    pending: (paneId: string) => { for (const listener of pending) listener(paneId); },
    conversation: (paneId: string, signature: string) => { for (const listener of conversation) listener(paneId, signature); },
  };
}

interface Event { id?: string; event?: string; data?: unknown; comment?: string; retry?: string }

/** reads a stream's events as they come */
function reader(response: Response) {
  const body = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: Event[] = [];
  const pump = (async () => {
    for (;;) {
      const { value, done } = await body.read().catch(() => ({ value: undefined, done: true as const }));
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event: Event = {};
        for (const line of block.split("\n")) {
          if (line.startsWith(":")) event.comment = line.slice(1).trim();
          else if (line.startsWith("id: ")) event.id = line.slice(4);
          else if (line.startsWith("event: ")) event.event = line.slice(7);
          else if (line.startsWith("data: ")) event.data = JSON.parse(line.slice(6));
          else if (line.startsWith("retry: ")) event.retry = line.slice(7);
        }
        events.push(event);
      }
    }
  })();
  return {
    events,
    async until(match: (event: Event) => boolean, ms = 2000): Promise<Event> {
      const deadline = Date.now() + ms;
      for (;;) {
        const found = events.find(match);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`no matching event in ${JSON.stringify(events)}`);
        await Bun.sleep(5);
      }
    },
    cancel: async () => { await body.cancel(); await pump; },
  };
}

const noTimeout = () => {};
const open = (hub: ChangeEvents, query: string, controller = new AbortController()) =>
  hub.handle(new Request(`http://fixture/api/events${query}`, { signal: controller.signal }), new URL(`http://fixture/api/events${query}`), noTimeout);

it("opens with retry and ready carrying the current signatures, then tells each topic's change for its panes only", async () => {
  const fake = fakeSources();
  fake.signatures.set("w1:p1", "sig-a");
  const hub = new ChangeEvents("boot", fake.sources, { coalesceMs: 10 });
  const response = open(hub, "?pane_id=w1:p1&pane_id=w1:p2");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toStartWith("text/event-stream");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-accel-buffering")).toBe("no");
  const stream = reader(response);
  const ready = await stream.until((event) => event.event === "ready");
  expect(stream.events[0]).toEqual({ retry: "3000" });
  expect(ready).toEqual({ id: "1", event: "ready", data: {
    topics: ["dashboard", "conversation", "pending"], dashboard: { signature: "boot:0" },
    conversations: [{ pane_id: "w1:p1", signature: "sig-a" }, { pane_id: "w1:p2", signature: null }],
    pending: [{ pane_id: "w1:p1" }, { pane_id: "w1:p2" }],
  } });
  expect(fake.holds.get("w1:p1")).toBe(1);

  fake.board();
  expect(await stream.until((event) => event.event === "dashboard-changed")).toMatchObject({ id: "2", data: { signature: "boot:1" } });
  fake.session();
  expect((await stream.until((event) => event.event === "dashboard-changed" && event.id === "3")).data).toEqual({ signature: "boot:2" });
  fake.conversation("w9:p9", "other");
  fake.pending("w9:p9");
  fake.conversation("w1:p2", "sig-b");
  expect((await stream.until((event) => event.event === "conversation-changed")).data).toEqual({ pane_id: "w1:p2", signature: "sig-b" });
  fake.pending("w1:p1");
  expect((await stream.until((event) => event.event === "pending-changed")).data).toEqual({ pane_id: "w1:p1" });
  // the other pane's changes came first with the same delay: had they been told, they would be here by now
  expect(stream.events.filter((event) => JSON.stringify(event.data ?? {}).includes("w9:p9"))).toEqual([]);
  await stream.cancel();
});

it("coalesces a burst into one event with the latest signature", async () => {
  const fake = fakeSources();
  const hub = new ChangeEvents("boot", fake.sources, { coalesceMs: 40 });
  const stream = reader(open(hub, "?topics=dashboard,conversation&pane_id=p"));
  await stream.until((event) => event.event === "ready");
  for (let i = 0; i < 5; i++) fake.board();
  fake.conversation("p", "one");
  fake.conversation("p", "two");
  await stream.until((event) => event.event === "conversation-changed");
  // a later change, told after any second event of the burst would have been
  fake.conversation("p", "three");
  await stream.until((event) => event.event === "conversation-changed" && (event.data as { signature: string }).signature === "three");
  expect(stream.events.filter((event) => event.event === "dashboard-changed").map((event) => event.data)).toEqual([{ signature: "boot:5" }]);
  expect(stream.events.filter((event) => event.event === "conversation-changed").map((event) => event.data)).toEqual([{ pane_id: "p", signature: "two" }, { pane_id: "p", signature: "three" }]);
  await stream.cancel();
});

it("keeps a topic out of a stream that did not ask for it, and holds no conversation for it", async () => {
  const fake = fakeSources();
  const hub = new ChangeEvents("boot", fake.sources, { coalesceMs: 5 });
  const stream = reader(open(hub, "?topics=pending&pane_id=p"));
  expect((await stream.until((event) => event.event === "ready")).data).toEqual({ topics: ["pending"], dashboard: null, conversations: [], pending: [{ pane_id: "p" }] });
  expect(fake.holds.size).toBe(0);
  fake.board();
  fake.conversation("p", "x");
  fake.pending("p");
  await stream.until((event) => event.event === "pending-changed");
  expect(stream.events.map((event) => event.event).filter(Boolean)).toEqual(["ready", "pending-changed"]);
  await stream.cancel();
});

it("sends keep-alive comments", async () => {
  const hub = new ChangeEvents("boot", fakeSources().sources, { keepAliveMs: 20 });
  const stream = reader(open(hub, ""));
  expect(await stream.until((event) => event.comment === "keep-alive")).toEqual({ comment: "keep-alive" });
  await stream.cancel();
});

it("refuses bad input before a stream opens", async () => {
  const hub = new ChangeEvents("boot", fakeSources().sources);
  const code = async (response: Response) => [response.status, (await response.json() as { error: { code: string } }).error.code];
  expect(await code(open(hub, "?topics=dashboard,cards"))).toEqual([400, "invalid_topics"]);
  expect(await code(open(hub, "?pane_id="))).toEqual([400, "invalid_pane_id"]);
  expect(await code(open(hub, `?pane_id=${"x".repeat(129)}`))).toEqual([400, "invalid_pane_id"]);
  expect(await code(open(hub, `?${Array.from({ length: 17 }, (_, i) => `pane_id=p${i}`).join("&")}`))).toEqual([400, "too_many_panes"]);
  const post = hub.handle(new Request("http://fixture/api/events", { method: "POST" }), new URL("http://fixture/api/events"), noTimeout);
  expect(await code(post)).toEqual([400, "method_not_allowed"]);
  expect(hub.streams).toBe(0);
});

it("refuses streams past the limit and releases every listener, hold and timer when a client leaves", async () => {
  const fake = fakeSources();
  const hub = new ChangeEvents("boot", fake.sources, { maxStreams: 2, coalesceMs: 1000, keepAliveMs: 10 });
  const baseline = fake.listeners();
  const controller = new AbortController();
  const first = reader(open(hub, "?pane_id=a&pane_id=b", controller));
  const second = reader(open(hub, "?pane_id=a"));
  await first.until((event) => event.event === "ready");
  await second.until((event) => event.event === "ready");
  expect(hub.streams).toBe(2);
  expect(fake.holds.get("a")).toBe(2);
  const refused = open(hub, "");
  expect(refused.status).toBe(503);
  expect(await refused.json()).toMatchObject({ error: { code: "too_many_event_streams" } });

  // a change waiting to be coalesced must not be sent after the stream ended
  fake.board();
  controller.abort();
  expect(hub.streams).toBe(1);
  expect(fake.holds.get("a")).toBe(1);
  expect(fake.holds.get("b")).toBe(0);
  await second.cancel();
  expect(hub.streams).toBe(0);
  expect(fake.holds.get("a")).toBe(0);
  expect(fake.listeners()).toBe(baseline);
  expect(open(hub, "").status).toBe(200);
  hub.stop();
  expect(hub.streams).toBe(0);
  expect(fake.listeners()).toBe(0);
});

it("ends a stream when what let it in ends", async () => {
  const hub = new ChangeEvents("boot", fakeSources().sources);
  let end: (() => void) | undefined;
  let unwatched = false;
  const response = hub.handle(new Request("http://fixture/api/events"), new URL("http://fixture/api/events"), noTimeout, (close) => { end = close; return () => { unwatched = true; }; });
  const stream = reader(response);
  await stream.until((event) => event.event === "ready");
  end!();
  expect(hub.streams).toBe(0);
  expect(unwatched).toBe(true);
  await stream.cancel();
});
