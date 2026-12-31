import { afterEach, expect, it, mock, spyOn } from "bun:test";
import { act, createElement, useRef } from "react";
import type { ConversationResponse, PendingMessage, PendingRemoval, ServerMessage } from "../../shared/protocol.ts";
import { paneStorageId } from "../../shared/machines.ts";
import * as api from "../lib/api.ts";
import * as usage from "../lib/usage.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { pendingMessages } from "../lib/pendingMessages.ts";
import { MachineSessionsProvider } from "../lib/machineSessionContext.tsx";
import type { MachineSessionRegistry } from "../lib/machineSession.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { useHomeChat, type HomeSocket } from "../lib/useHomeChat.ts";
import { HomeChat } from "./HomeChat.tsx";
import { HomeScreen } from "./HomeScreen.tsx";

let page: Page | undefined;
let resizeBefore: PropertyDescriptor | undefined;
let changedResize = false;
afterEach(async () => { await page?.close(); page = undefined; mock.restore(); if (changedResize) { if (resizeBefore) Object.defineProperty(globalThis, "ResizeObserver", resizeBefore); else Reflect.deleteProperty(globalThis, "ResizeObserver"); changedResize = false; } });

async function setup(screen = false) {
  page = openPage();
  const pane = `home-queue-${crypto.randomUUID()}:p1`, owner = paneStorageId("local", pane), scope = `scope:${pane}`;
  let transcript: ConversationResponse = { source: "claude-transcript", turns: [] };
  let listed: PendingMessage[] = [];
  const read = spyOn(api, "fetchPaneConversation").mockImplementation(async () => transcript);
  const list = spyOn(api, "fetchPanePending").mockImplementation(async () => ({ pane_id: pane, messages: [...listed] }));
  spyOn(usage, "useUsage").mockReturnValue({ report: null, loading: false, refresh() {} });
  const handlers = new Set<(message: ServerMessage) => void>(), disconnects = new Set<() => void>();
  const socket = {
    connected: true,
    attach: mock(() => {}), detach: mock(() => {}), watchConversation: mock(() => {}),
    canInput: () => socket.connected, canQueueMessages: () => socket.connected,
    outputAcknowledgement: () => () => {},
    on: (handler: (message: ServerMessage) => void) => { handlers.add(handler); return () => { handlers.delete(handler); }; },
    onDisconnect: (handler: () => void) => { disconnects.add(handler); return () => { disconnects.delete(handler); }; },
    submit: mock<HomeSocket["submit"]>(async () => ({ ok: true })),
    pendingAction: mock<NonNullable<HomeSocket["pendingAction"]>>(async () => ({ ok: true })),
  };
  // The fixture forwards owner frames into the same store before notifying view handlers,
  // just as MachineSession does; foreign HTTP rows never enter that store.
  const event = (message: ServerMessage) => {
    if (message.type === "pending-messages") pendingMessages.publish(owner, message.messages, message.removed ?? [], scope);
    for (const handler of handlers) handler(message);
  };
  const session = { scope, epoch: 0, acceptPending: (_pane: string, message: PendingMessage) => pendingMessages.accept(owner, message, scope) };
  const sessions = { peek: () => session, retainMachines() {}, closeAll() {} } as unknown as MachineSessionRegistry;
  let chat!: ReturnType<typeof useHomeChat>;
  function Harness() {
    chat = useHomeChat(socket, pane, "home-queue-fixture", true, "working");
    return createElement(HomeChat, { shown: true, dispatcher: null, paneId: pane, chat, inputRef: useRef(null), onChoose() {} });
  }
  if (screen) {
    resizeBefore = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver"); changedResize = true;
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class { observe() {} disconnect() {} } });
    Object.defineProperty(page.window, "innerWidth", { configurable: true, value: 390 });
    spyOn(api, "fetchKanbanDashboard").mockResolvedValue({ projects: [], dispatcher: { state: "detected", pane_id: pane, workspace_id: "fixture", root: "/fixture", source: "auto", candidates: [] } } as unknown as Awaited<ReturnType<typeof api.fetchKanbanDashboard>>);
  }
  const view = () => createElement(SettingsProvider, { children: createElement(MachineSessionsProvider, {
    sessions, machineIds: ["local"], children: screen ? createElement(HomeScreen, { socket, snapshot: null, onOpenPane() {}, onBoard() {} }) : createElement(Harness),
  }) });
  await page.render(view());
  const publish = async (rows: PendingMessage[], removed: PendingRemoval[] = []) => {
    listed = rows;
    await act(async () => { event({ type: "pending-messages", pane_id: pane, messages: rows, removed }); });
  };
  const row = (id: string, text: string): PendingMessage => ({ id: `${pane}:${id}`, request_id: 1, text, state: "queued", created_at: "2026-12-01T00:00:00Z" });
  const foreign = async (rows: PendingMessage[]) => {
    listed = rows;
    await act(async () => { event({ type: "conversation-changed", pane_id: pane, signature: crypto.randomUUID() }); });
  };
  return { page, pane, owner, scope, session, socket, read, list, row, publish, foreign, view, chat: () => chat,
    transcript: (response: ConversationResponse) => { transcript = response; },
    disconnect: async () => { await act(async () => { socket.connected = false; pendingMessages.suspendScope(scope); for (const handler of disconnects) handler(); }); },
  };
}

it("shows one badge for a batch of answers", async () => {
  const f = await setup();
  await f.publish([{ ...f.row("answers", "a\nb\nc"), answer_count: 3 }]);
  expect(f.page.container.textContent!.split("Answers ×3")).toHaveLength(2);
  expect(f.chat().pending).toHaveLength(1);
});

it("shows multiple literal queued messages inside the scroll content and dedupes only IDs", async () => {
  const f = await setup();
  const rows = [f.row("image", "@/tmp/image.png look"), f.row("approve", "I approve (Ship?)"), f.row("hold", "Please hold (Ship?)"), f.row("same", "Please hold (Ship?)")];
  await f.publish(rows);
  const bubbles = [...f.page.container.querySelectorAll(".home-transcript .pending-message-bubble")];
  expect(bubbles.map((bubble) => bubble.textContent)).toEqual(rows.map((row) => row.text));
  expect(f.page.container.querySelectorAll(".pending-message-send").length).toBe(4);
  expect(f.chat().pending.length).toBe(4);
});

it("uses the shared steer/discard path and restores Home Edit only on the exact discarded receipt", async () => {
  const f = await setup();
  const send = f.row("send", "send now"), discard = f.row("discard", "discard me"), edit = f.row("edit", "@/tmp/edit.png edit me");
  await f.publish([send, discard, edit]);
  await act(async () => { f.page.one<HTMLButtonElement>('button[aria-label="Send now: send now"]').click(); });
  expect(f.socket.pendingAction).toHaveBeenLastCalledWith(f.pane, send.id, "steer", 0, false, expect.any(Function));
  expect(f.socket.submit).not.toHaveBeenCalled();
  await act(async () => { f.page.container.querySelectorAll<HTMLButtonElement>('button[aria-label="Discard"]')[1]!.click(); });
  expect(f.socket.pendingAction).toHaveBeenLastCalledWith(f.pane, discard.id, "discard", 0, false);
  await act(async () => { f.chat().setDraft("existing"); await f.chat().actOnPending(edit.id, "edit"); });
  expect(f.socket.pendingAction).toHaveBeenLastCalledWith(f.pane, edit.id, "discard", 0, true);
  expect(f.chat().draft).toBe("existing"); // ok without the receipt proves nothing
  f.socket.pendingAction.mockImplementation(async () => {
    await f.publish([send, edit], [{ id: discard.id, outcome: "discarded" }]);
    expect(f.chat().draft).toBe("existing");
    await f.publish([send], [{ id: edit.id, outcome: "discarded" }]);
    return { ok: true };
  });
  await act(async () => { await f.chat().actOnPending(edit.id, "edit"); });
  expect(f.chat().draft).toBe(`existing\n\n${edit.text}`);
});

it("removes a delivered ID without reintroducing a stale list row and renders only the transcript turn", async () => {
  const f = await setup(), message = f.row("sent", "delivered once");
  await f.publish([message]);
  f.transcript({ source: "claude-transcript", turns: [{ role: "user", ts: "2026-12-01T00:00:01Z", parts: [{ kind: "text", text: message.text }] }] });
  await f.publish([], [{ id: message.id, outcome: "sent" }]);
  expect(f.page.container.querySelectorAll(".pending-message").length).toBe(0);
  expect(f.page.container.querySelectorAll(".home-turn.is-user").length).toBe(1);
  expect(f.page.container.textContent!.split(message.text).length - 1).toBe(1);
});

it("waits for the own receipt if transcript/list reads overtake the websocket", async () => {
  const f = await setup(), message = f.row("race", "race once");
  await f.publish([message]);
  f.transcript({ source: "claude-transcript", turns: [{ role: "user", ts: "2026-12-01T00:00:01Z", parts: [{ kind: "text", text: message.text }] }] });
  await f.foreign([]);
  expect(f.page.container.querySelectorAll(".pending-message").length).toBe(1);
  expect(f.page.container.querySelectorAll(".home-turn.is-user").length).toBe(0);
  await f.publish([], [{ id: message.id, outcome: "sent" }]);
  expect(f.page.container.querySelectorAll(".pending-message").length).toBe(0);
  expect(f.page.container.querySelectorAll(".home-turn.is-user").length).toBe(1);
});

it("reloads the bridge list as read-only rows and never grants another connection actions", async () => {
  const f = await setup(), message = f.row("foreign", "another page's queue");
  await f.foreign([message]);
  expect(pendingMessages.read(f.owner)).toEqual([]);
  expect(f.page.one(".pending-message-bubble").textContent).toBe(message.text);
  expect(f.page.container.textContent).toContain("Queued on another connection");
  expect(f.page.container.querySelectorAll(".pending-message button").length).toBe(0);
  await f.page.render(null);
  await f.page.render(f.view());
  expect(f.page.one(".pending-message-bubble").textContent).toBe(message.text);
  expect(f.socket.submit).not.toHaveBeenCalled();
  expect(f.socket.pendingAction).not.toHaveBeenCalled();
  await f.foreign([]);
  expect(f.page.container.querySelectorAll(".pending-message").length).toBe(0);
});

it("retains an uncertain saved own copy after disconnect without automatically sending", async () => {
  const f = await setup(), message = f.row("saved", "keep for review");
  await f.publish([message]);
  await f.disconnect();
  expect(f.chat().pending[0]!.state).toBe("uncertain");
  expect(f.page.container.querySelectorAll(".pending-message-send").length).toBe(0);
  expect(f.page.container.textContent).toContain("Delivery unconfirmed");
  expect(f.page.container.textContent).toContain("Disconnected");
  expect(f.socket.submit).not.toHaveBeenCalled();
  expect(f.socket.pendingAction).not.toHaveBeenCalled();
});

it("keeps a foreign uncertain copy neutral and dismisses it without a server action", async () => {
  const f = await setup();
  const message = { ...f.row("foreign-uncertain", "synthetic unconfirmed copy"), state: "uncertain" as const };
  await f.foreign([message]);
  expect(f.page.container.textContent).toContain("Delivery unconfirmed");
  expect(f.page.container.querySelector(".pending-message-send")).toBeNull();
  expect(f.page.one('button[aria-label="Copy message"]')).toBeDefined();
  await act(async () => { f.page.one<HTMLButtonElement>('button[aria-label="Discard saved copy"]').click(); });
  await f.foreign([message]);
  expect(f.page.container.querySelector(".pending-message-bubble")).toBeNull();
  expect(f.socket.pendingAction).not.toHaveBeenCalled();
  expect(f.socket.submit).not.toHaveBeenCalled();
});

it("keeps own queue display when an older bridge has no list endpoint", async () => {
  const f = await setup(), message = f.row("old", "own only");
  f.list.mockResolvedValue(null);
  await f.publish([message]);
  expect(f.page.one(".pending-message-bubble").textContent).toBe(message.text);
});

it("shows a narrow Chat queue count separately from its unread dot", async () => {
  const f = await setup(true);
  const rows = [f.row("one", "one"), f.row("two", "two")];
  await f.publish(rows);
  expect(f.page.one(".home-switcher .home-queue-count").textContent).toBe("2");
  expect(f.page.one(".home-queue-count").getAttribute("aria-label")).toBe("2 messages waiting to send");
  expect(f.page.container.querySelector(".home-unread")).toBeNull();
  f.transcript({ source: "claude-transcript", turns: [{ role: "assistant", ts: "2026-12-01T00:00:02Z", parts: [{ kind: "text", text: "new answer" }] }] });
  await f.foreign(rows);
  expect(f.page.one(".home-unread")).not.toBe(f.page.one(".home-queue-count"));
  expect(f.page.one(".home-queue-count").textContent).toBe("2");
  const chatTab = f.page.one(".home-queue-count").closest("button")!;
  expect(chatTab.getAttribute("aria-pressed")).toBe("false");
  await act(async () => { chatTab.click(); });
  expect(chatTab.getAttribute("aria-pressed")).toBe("true");
  expect(f.page.one(".home-queue-count").getAttribute("aria-label")).toBe("2 messages waiting to send");
  expect(f.page.container.querySelector(".home-unread")).toBeNull();
  await act(async () => { f.page.one<HTMLButtonElement>('.home-switcher button:first-child').click(); });
  expect(chatTab.getAttribute("aria-pressed")).toBe("false");
  expect(f.page.one(".home-queue-count").textContent).toBe("2");
});

it("loads foreign queue rows even when the transcript cannot be read", async () => {
  const f = await setup(), message = f.row("no-transcript", "still pending");
  f.read.mockRejectedValue(new Error("unavailable transcript"));
  await f.foreign([message]);
  expect(f.page.one(".pending-message-bubble").textContent).toBe(message.text);
  expect(f.page.container.textContent).toContain("Could not read dispatcher chat");
});

it("keeps an edited agent-only message marked when sending from Home", async () => {
  const f = await setup(), message = { ...f.row("agent-only", "> quoted context"), agent_only: true as const };
  await f.publish([message]);
  f.socket.pendingAction.mockImplementation(async () => {
    await f.publish([], [{ id: message.id, outcome: "discarded" }]);
    return { ok: true };
  });
  await act(async () => { await f.chat().actOnPending(message.id, "edit"); });
  expect(f.chat().draft).toBe(message.text);
  await act(async () => { await f.chat().send(); });
  expect(f.socket.submit).toHaveBeenLastCalledWith(f.pane, message.text, message.text, false, "queue", undefined, false, undefined, undefined, true);
});

it("does not run a pending action held by a browser lock after Home unmounts and reattaches", async () => {
  const f = await setup(), message = f.row("left", "do not send after leaving");
  await f.publish([message]);
  let perform!: () => Promise<void>;
  const finished = Promise.withResolvers<void>();
  Object.defineProperty(navigator, "locks", { configurable: true, value: {
    request: (_name: string, callback: () => Promise<void>) => { perform = callback; return finished.promise; },
  } });
  const action = f.chat().actOnPending(message.id, "steer");
  await f.page.render(null);
  await f.page.render(f.view());
  await act(async () => { await perform(); finished.resolve(); await action; });
  expect(f.socket.pendingAction).not.toHaveBeenCalled();
  expect(f.socket.submit).not.toHaveBeenCalled();
});

it("allows withdrawal while connected but input is held, and blocks Send now like the pane screen", async () => {
  const f = await setup(), message = f.row("held-input", "withdraw safely");
  await f.publish([message]);
  f.socket.canInput = () => false;
  await f.foreign([message]);
  expect(f.chat().ready).toBe(false);
  expect(f.page.one<HTMLButtonElement>(".pending-message-send").disabled).toBe(true);
  expect(f.page.one<HTMLButtonElement>('button[aria-label="Discard"]').disabled).toBe(false);
  expect(f.page.one<HTMLButtonElement>('button[title="Edit queued message"]').disabled).toBe(false);
  await act(async () => { f.page.one<HTMLButtonElement>('button[aria-label="Discard"]').click(); });
  expect(f.socket.pendingAction).toHaveBeenLastCalledWith(f.pane, message.id, "discard", 0, false);
});

it("resumes the transcript after two skipped reads when an own receipt never arrives", async () => {
  const f = await setup(), message = f.row("lost-receipt", "retained pending copy");
  await f.publish([message]);
  const updated: ConversationResponse = { source: "claude-transcript", turns: [{ role: "assistant", ts: "2026-12-01T00:00:02Z", parts: [{ kind: "text", text: "Transcript still advances" }] }] };
  f.transcript(updated);
  await f.foreign([]);
  expect(f.chat().turns).toEqual([]);
  await f.foreign([]);
  expect(f.chat().turns).toEqual([]);
  await f.foreign([]);
  expect(f.chat().turns).toEqual(updated.turns);
  f.transcript({ ...updated, turns: [...updated.turns, { role: "assistant", ts: "2026-12-01T00:00:03Z", parts: [{ kind: "text", text: "And keeps advancing" }] }] });
  await f.foreign([]);
  expect(f.chat().turns).toHaveLength(2);
  expect(pendingMessages.read(f.owner)[0]!.serverOwned).toBe(true);
  expect(f.socket.submit).not.toHaveBeenCalled();
  expect(f.socket.pendingAction).not.toHaveBeenCalled();
});

it("does not defer for a serverOwned row belonging to a different connection scope", async () => {
  const f = await setup(), message = f.row("old-scope", "old connection's copy");
  await f.publish([message]);
  f.session.scope = "replacement-scope";
  expect(pendingMessages.read(f.owner)[0]!.serverOwned).toBe(true);
  expect(pendingMessages.isOwned(f.owner, message.id, f.session.scope)).toBe(false);
  const updated: ConversationResponse = { source: "claude-transcript", turns: [{ role: "assistant", ts: "2026-12-01T00:00:02Z", parts: [{ kind: "text", text: "New connection's transcript" }] }] };
  f.transcript(updated);
  await f.foreign([]);
  expect(f.chat().turns).toEqual(updated.turns);
});

it("does not wait for receipts while disconnected even if a stale store row still has ownership", async () => {
  const f = await setup(), message = f.row("offline-receipt", "stale owned row");
  await f.publish([message]);
  f.socket.connected = false;
  expect(pendingMessages.isOwned(f.owner, message.id, f.scope)).toBe(true);
  const updated: ConversationResponse = { source: "claude-transcript", turns: [{ role: "assistant", ts: "2026-12-01T00:00:02Z", parts: [{ kind: "text", text: "Read without a live socket" }] }] };
  f.transcript(updated);
  await f.foreign([]);
  expect(f.chat().turns).toEqual(updated.turns);
});

it("resumes after six seconds even before the skipped-read count is exhausted", async () => {
  const f = await setup(), message = f.row("slow-receipt", "receipt delayed");
  await f.publish([message]);
  let now = 100;
  spyOn(performance, "now").mockImplementation(() => now);
  const updated: ConversationResponse = { source: "claude-transcript", turns: [{ role: "assistant", ts: "2026-12-01T00:00:02Z", parts: [{ kind: "text", text: "Time bound reached" }] }] };
  f.transcript(updated);
  await f.foreign([]);
  expect(f.chat().turns).toEqual([]);
  now += 6000;
  await f.foreign([]);
  expect(f.chat().turns).toEqual(updated.turns);
});
