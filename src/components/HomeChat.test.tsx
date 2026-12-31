import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { act, createElement, useRef } from "react";
import type { ConversationResponse, ServerMessage } from "../../shared/protocol.ts";
import * as api from "../lib/api.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { useHomeChat, type HomeSocket } from "../lib/useHomeChat.ts";
import { HomeChat } from "./HomeChat.tsx";

let page: Page | undefined;
let resizeDescriptor: PropertyDescriptor | undefined;
let restoreResize = false;
afterEach(async () => {
  await page?.close(); page = undefined;
  mock.restore();
  if (restoreResize) {
    if (resizeDescriptor) Object.defineProperty(globalThis, "ResizeObserver", resizeDescriptor);
    else Reflect.deleteProperty(globalThis, "ResizeObserver");
    restoreResize = false;
  }
});
async function setup(withObserver = true, initiallyShown = true, initial = conversation("First")) {
  page = openPage();
  const currentPage = page;
  resizeDescriptor = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  restoreResize = true;
  let resize = () => {};
  const observed: Element[] = [];
  const disconnect = mock(() => {});
  Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, writable: true, value: withObserver ? class {
    constructor(callback: () => void) { resize = callback; }
    observe(element: Element) { observed.push(element); }
    disconnect = disconnect;
  } : undefined });
  let height = 1000, viewport = 200, top = 0;
  // Install dimensions before the first layout effect, then shadow them on the log itself.
  for (const [name, get] of [["scrollHeight", () => height], ["clientHeight", () => viewport]] as const) {
    Object.defineProperty(page.window.HTMLElement.prototype, name, { configurable: true, get });
  }
  Object.defineProperty(page.window.HTMLElement.prototype, "scrollTop", { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, height - viewport)); } });
  type Frame = ReturnType<typeof page.window.requestAnimationFrame>;
  const frames = new Map<Frame, FrameRequestCallback>();
  let frameId = 0;
  spyOn(page.window, "requestAnimationFrame").mockImplementation((callback) => { const id = ++frameId as unknown as Frame; frames.set(id, callback); return id; });
  spyOn(page.window, "cancelAnimationFrame").mockImplementation((id) => { frames.delete(id); });
  const read = spyOn(api, "fetchPaneConversation").mockResolvedValue(initial);
  const pending = spyOn(api, "fetchPanePending").mockResolvedValue(null);
  const openTerminal = mock(() => {});
  const handlers = new Set<(message: ServerMessage) => void>();
  const socket: HomeSocket = {
    connected: true, attach() {}, detach() {}, watchConversation() {},
    canInput: () => true, canQueueMessages: () => true,
    on: (handler) => { handlers.add(handler); return () => { handlers.delete(handler); }; },
    onDisconnect: () => () => {}, outputAcknowledgement: () => () => {},
    pendingAction: mock<HomeSocket["pendingAction"]>(async () => ({ ok: true })),
    submit: mock<HomeSocket["submit"]>(async () => ({ ok: true })),
  };
  function Harness({ shown, pane }: { shown: boolean; pane: string }) {
    const chat = useHomeChat(socket, pane, "fixture", shown, "idle");
    return createElement(HomeChat, { shown, paneId: pane, dispatcher: null, chat, inputRef: useRef(null), onChoose() {}, onOpenTerminal: openTerminal });
  }
  const render = (shown = true, pane = "fake-scroll:p1") => currentPage.render(createElement(SettingsProvider, { children: createElement(Harness, { shown, pane }) }));
  await render(initiallyShown);
  const log = page.one<HTMLElement>('[role="log"]');
  Object.defineProperties(log, {
    scrollHeight: { configurable: true, get: () => height }, clientHeight: { configurable: true, get: () => viewport },
    scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, height - viewport)); } },
  });
  const dispatch = async (target: EventTarget, name: string) => act(async () => { target.dispatchEvent(new currentPage.window.Event(name) as unknown as Event); });
  const refresh = async (pane = "fake-scroll:p1") => act(async () => {
    for (const handler of handlers) handler({ type: "conversation-changed", pane_id: pane, signature: "next" });
  });
  return {
    page, log, observed, disconnect, render, read, pending, openTerminal, refresh, resize: async () => act(async () => { resize(); }),
    height: (value: number) => { height = value; }, viewport: (value: number) => { viewport = value; },
    scroll: async (value: number) => { log.scrollTop = value; await dispatch(log, "scroll"); },
    dispatch, frames: async () => act(async () => { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(0); }),
    async turn(next = conversation("Next")) { read.mockResolvedValue(next); await refresh(); },
  };
}
const conversation = (text: string, history_id = "history-one"): ConversationResponse => ({
  source: "claude-transcript", history_id, turns: [{ role: "assistant", ts: text, parts: [{ kind: "text", text }] }],
});

describe("Home chat transcript identity", () => {
  it("clears the previous history on scrollback fallback and offers the terminal", async () => {
    const view = await setup();
    expect(view.log.textContent).toContain("First");
    await view.turn({ source: "scrollback", turns: conversation("Unverified").turns, unavailable: "not_found" });
    expect(view.log.querySelector(".home-turn")).toBeNull();
    expect(view.page.container.textContent).toContain("Dispatcher transcript unavailable");
    const open = [...view.page.container.querySelectorAll("button")].find((button) => button.textContent === "Terminal");
    expect(open).toBeDefined();
    await act(async () => { open!.click(); });
    expect(view.openTerminal).toHaveBeenCalledTimes(1);
  });

  it.each([401, 503, "timeout"])("keeps the previous history on %s and clears the notice on recovery", async (failure) => {
    const view = await setup();
    view.read.mockRejectedValue(typeof failure === "number" ? new api.ApiError("/api/pane/conversation", failure, "fixture", "fixture") : new DOMException("fixture", "TimeoutError"));
    await view.refresh();
    expect(view.log.textContent).toContain("First");
    expect(view.page.container.textContent).toContain("Could not read dispatcher chat");
    const open = [...view.page.container.querySelectorAll("button")].find((button) => button.textContent === "Terminal");
    expect(open).toBeDefined();
    await act(async () => { open!.click(); });
    expect(view.openTerminal).toHaveBeenCalledTimes(1);
    await view.turn(conversation("Recovered"));
    expect(view.log.textContent).toContain("Recovered");
    expect(view.page.container.textContent).not.toContain("Could not read dispatcher chat");
  });

  it("updates the verified transcript when the pending list fails", async () => {
    const view = await setup();
    view.pending.mockRejectedValue(new Error("queue unavailable"));
    await view.turn(conversation("Verified reply"));
    expect(view.log.textContent).toContain("Verified reply");
    expect(view.log.textContent).not.toContain("First");
    expect(view.page.container.textContent).not.toContain("Could not read dispatcher chat");
  });

  it("replaces a same-pane history and ignores the earlier outstanding read", async () => {
    const view = await setup();
    const old = Promise.withResolvers<ConversationResponse>();
    const newest = Promise.withResolvers<ConversationResponse>();
    view.read.mockReturnValueOnce(old.promise);
    await view.refresh();
    view.read.mockReturnValue(newest.promise);
    await view.refresh();
    await act(async () => { old.resolve(conversation("Late history")); });
    expect(view.log.textContent).not.toContain("Late history");
    await act(async () => { newest.resolve(conversation("New history", "history-two")); });
    expect(view.log.textContent).toContain("New history");
    expect(view.log.textContent).not.toContain("First");
  });

  it("hides the old pane immediately and ignores its late response", async () => {
    const view = await setup();
    const old = Promise.withResolvers<ConversationResponse>();
    const next = Promise.withResolvers<ConversationResponse>();
    view.read.mockReturnValueOnce(old.promise).mockReturnValue(next.promise);
    await view.refresh();
    await view.render(true, "fake-scroll:p2");
    expect(view.log.querySelector(".home-turn")).toBeNull();
    await act(async () => { next.resolve(conversation("Other pane")); });
    await act(async () => { old.resolve(conversation("Late pane")); });
    expect(view.log.textContent).toContain("Other pane");
    expect(view.log.textContent).not.toContain("Late pane");
  });
});

describe("Home chat scroll following", () => {
  it("opens at bottom and follows new turns without mistaking its scroll event for reading up", async () => {
    const view = await setup();
    expect(view.log.scrollTop).toBe(800);
    await view.dispatch(view.log, "scroll");
    view.height(1300); await view.turn();
    expect(view.log.scrollTop).toBe(1100);
    expect(view.page.container.querySelector(".home-jump-latest")).toBeNull();
  });
  it("scrolls to newest on tab show, retries late layout and resets on pane change", async () => {
    const view = await setup(true, false);
    view.viewport(0); await view.scroll(0);
    view.height(1500); view.viewport(200);
    await view.render(true);
    expect(view.log.scrollTop).toBe(1300);
    view.height(1700); await view.frames();
    expect(view.log.scrollTop).toBe(1500);
    await view.scroll(100); await view.render(true, "fake-scroll:p2");
    expect(view.log.scrollTop).toBe(1500);
    expect(view.page.container.querySelector(".home-jump-latest")).toBeNull();
  });
  it("resumes on visibility and pageshow only while shown and following", async () => {
    const view = await setup();
    Object.defineProperty(view.page.window.document, "visibilityState", { configurable: true, value: "visible" });
    view.height(1200); await view.dispatch(document, "visibilitychange");
    expect(view.log.scrollTop).toBe(1000);
    view.height(1400); await view.dispatch(window, "pageshow");
    expect(view.log.scrollTop).toBe(1200);
    await view.scroll(100); view.height(1600); await view.dispatch(window, "pageshow");
    await view.dispatch(document, "visibilitychange");
    expect(view.log.scrollTop).toBe(100);
    await view.render(false); view.height(1800); await view.dispatch(window, "pageshow");
    expect(view.log.scrollTop).toBe(100);
  });
  it("leaves the reader up on new turns and height changes until Jump to latest is pressed", async () => {
    const view = await setup();
    await view.scroll(100);
    view.height(1400); await view.turn(); await view.resize();
    expect(view.log.scrollTop).toBe(100);
    const jump = view.page.one<HTMLButtonElement>('[aria-label="Jump to latest"]');
    await act(async () => { jump.click(); });
    expect(view.log.scrollTop).toBe(1200);
    expect(view.page.container.querySelector(".home-jump-latest")).toBeNull();
    view.height(1600); await view.resize();
    expect(view.log.scrollTop).toBe(1400);
  });
  it("keeps a reader's scroll during the layout retry and resumes near the bottom", async () => {
    const view = await setup();
    await view.scroll(100); await view.frames();
    expect(view.log.scrollTop).toBe(100);
    await view.scroll(770);
    expect(view.page.container.querySelector(".home-jump-latest")).toBeNull();
    view.height(1400); await view.turn();
    expect(view.log.scrollTop).toBe(1200);
  });
  it("removes background-return listeners and cancels pending layout work", async () => {
    const view = await setup();
    const documentOff = spyOn(document, "removeEventListener");
    const windowOff = spyOn(window, "removeEventListener");
    const cancelFrame = spyOn(view.page.window, "cancelAnimationFrame");
    await view.page.render(null);
    expect(documentOff.mock.calls.some(([name]) => name === "visibilitychange")).toBe(true);
    expect(windowOff.mock.calls.some(([name]) => name === "pageshow")).toBe(true);
    expect(cancelFrame).toHaveBeenCalled();
  });
  it("observes viewport and content growth and disconnects on unmount", async () => {
    const view = await setup();
    expect(view.observed).toContain(view.log);
    expect(view.observed).toContain(view.log.firstElementChild!);
    view.height(1700); await view.resize();
    expect(view.log.scrollTop).toBe(1500);
    view.viewport(100); await view.resize();
    expect(view.log.scrollTop).toBe(1600);
    await view.page.render(null);
    expect(view.disconnect).toHaveBeenCalled();
  });
  it("ignores hidden scrolls and follows image loads without ResizeObserver", async () => {
    const view = await setup(false);
    view.viewport(0); await view.scroll(0);
    view.viewport(200); view.height(1500); await view.turn();
    expect(view.log.scrollTop).toBe(1300);
    const image = document.createElement("img"); view.log.firstElementChild!.appendChild(image);
    view.height(1700); await view.dispatch(image, "load");
    expect(view.log.scrollTop).toBe(1500);
    await view.scroll(100); view.height(1900); await view.dispatch(image, "load");
    expect(view.log.scrollTop).toBe(100);
  });
});

describe("Home chat transcript", () => {
  it("folds activity without empty bubbles, expands summaries, and keeps groups open on append", async () => {
    const initial: ConversationResponse = { source: "claude-transcript", turns: [
      { role: "user", ts: null, parts: [{ kind: "notice", source: "runtime", text: "Ready" }] },
      { role: "user", ts: null, parts: [] },
      { role: "user", ts: null, parts: [{ kind: "compact", text: "summary" }] },
      { role: "assistant", ts: null, parts: ["Read", "Bash"].map((name) => ({ kind: "tool", name, summary: "", input: "", output: "" })) },
      { role: "user", ts: null, parts: [{ kind: "shell", command: "pwd" }] },
    ] };
    const view = await setup(true, true, initial);
    expect(view.page.container.querySelectorAll(".home-turn")).toHaveLength(0);
    const details = view.page.one<HTMLDetailsElement>(".home-activity");
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("3 notices · 2 tool runs · 1 shell commands");
    await act(async () => { view.page.one<HTMLElement>(".home-activity summary").click(); });
    expect(details.open).toBe(true);
    expect(details.textContent).toContain("runtime · Ready");
    expect(details.textContent).toContain("Conversation summarized");
    expect(details.textContent).toContain("Read, Bash");
    expect(details.textContent).toContain("$ pwd");
    await view.turn({ ...initial, turns: [...initial.turns, { role: "user", ts: null, parts: [] }] });
    expect(view.page.one(".home-activity")).toBe(details);
    expect(details.open).toBe(true);
  });
  it("shows image-only user turns and text together with images", async () => {
    const view = await setup(true, true, { source: "claude-transcript", turns: [
      { role: "user", ts: null, parts: [{ kind: "image", media_type: "image/png", ref: "fixture-image" }] },
      { role: "user", ts: null, parts: [{ kind: "text", text: "Look here" }, { kind: "image", media_type: "image/jpeg", ref: "fixture-second" }] },
      { role: "assistant", ts: null, parts: [{ kind: "text", text: "ok" }] },
    ] });
    expect(view.page.container.querySelectorAll(".home-turn")).toHaveLength(3);
    const images = view.page.container.querySelectorAll<HTMLImageElement>(".home-turn img");
    expect(images).toHaveLength(2);
    expect(images[0]!.getAttribute("src")).toBe("/api/pane/conversation/image?pane_id=fake-scroll%3Ap1&ref=fixture-image");
    expect(images[0]!.alt).toBe("Attached image");
    expect(view.page.container.querySelectorAll(".home-turn")[1]!.textContent).toContain("Look here");
    expect(view.page.container.querySelector(".home-activity")).toBeNull();
  });
});
