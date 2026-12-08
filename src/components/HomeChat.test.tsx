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
async function setup(withObserver = true, initiallyShown = true) {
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
  const read = spyOn(api, "fetchPaneConversation").mockResolvedValue(conversation("First"));
  spyOn(api, "fetchPanePending").mockResolvedValue(null);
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
    return createElement(HomeChat, { shown, paneId: pane, dispatcher: null, chat, inputRef: useRef(null), onChoose() {} });
  }
  const render = (shown = true, pane = "fake-scroll:p1") => currentPage.render(createElement(SettingsProvider, { children: createElement(Harness, { shown, pane }) }));
  await render(initiallyShown);
  const log = page.one<HTMLElement>('[role="log"]');
  Object.defineProperties(log, {
    scrollHeight: { configurable: true, get: () => height }, clientHeight: { configurable: true, get: () => viewport },
    scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, Math.min(value, height - viewport)); } },
  });
  const dispatch = async (target: EventTarget, name: string) => act(async () => { target.dispatchEvent(new currentPage.window.Event(name) as unknown as Event); });
  return {
    page, log, observed, disconnect, render, resize: async () => act(async () => { resize(); }),
    height: (value: number) => { height = value; }, viewport: (value: number) => { viewport = value; },
    scroll: async (value: number) => { log.scrollTop = value; await dispatch(log, "scroll"); },
    dispatch, frames: async () => act(async () => { const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(0); }),
    async turn() { read.mockResolvedValue(conversation("Next")); await act(async () => { for (const handler of handlers) handler({ type: "conversation-changed", pane_id: "fake-scroll:p1", signature: "next" }); }); },
  };
}
const conversation = (text: string): ConversationResponse => ({ source: "claude-transcript", turns: [{ role: "assistant", ts: text, parts: [{ kind: "text", text }] }] });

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
