import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { act, createElement, useRef } from "react";
import type { DispatcherInfo, KanbanDashboard, KanbanDashboardEntry } from "../../shared/kanban.ts";
import type { ConversationResponse, ServerMessage } from "../../shared/protocol.ts";
import * as api from "../lib/api.ts";
import * as usage from "../lib/usage.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { useHomeChat, type HomeSocket } from "../lib/useHomeChat.ts";
import { HomeChat } from "./HomeChat.tsx";
import { HomeScreen } from "./HomeScreen.tsx";

const info: DispatcherInfo = { state: "detected", pane_id: "fake-home:p1", workspace_id: "fake-home", root: "/fake", source: "auto", candidates: [{ pane_id: "fake-home:p1", workspace_id: "fake-home", label: "Dispatcher", agent_status: "idle" }] };
const conversation = (text = "Ready"): ConversationResponse => ({ source: "claude-transcript", turns: [{ role: "assistant", ts: "2026-01-01", parts: [{ kind: "text", text }] }] });
function fakeSocket() {
  const handlers = new Set<(message: ServerMessage) => void>();
  const disconnects = new Set<() => void>();
  const socket = {
    connected: true,
    attach: mock(() => {}), detach: mock(() => {}), watchConversation: mock(() => {}),
    canInput: mock(() => socket.connected), canQueueMessages: mock(() => socket.connected),
    on: (handler: (message: ServerMessage) => void) => { handlers.add(handler); return () => { handlers.delete(handler); }; },
    onDisconnect: (handler: () => void) => { disconnects.add(handler); return () => { disconnects.delete(handler); }; },
    outputAcknowledgement: mock(() => () => {}),
    submit: mock<HomeSocket["submit"]>(async () => ({ ok: true })),
    event(message: ServerMessage) { for (const handler of handlers) handler(message); },
    disconnect() { socket.connected = false; for (const handler of disconnects) handler(); },
  };
  return socket;
}
let page: Page | undefined;
let restoreResize: PropertyDescriptor | undefined;
let resizeSaved = false;
afterEach(async () => {
  await page?.close(); page = undefined;
  mock.restore();
  if (resizeSaved) { if (restoreResize) Object.defineProperty(globalThis, "ResizeObserver", restoreResize); else Reflect.deleteProperty(globalThis, "ResizeObserver"); resizeSaved = false; }
});
function setup() {
  page = openPage();
  spyOn(api, "fetchPaneConversation").mockResolvedValue(conversation());
  spyOn(usage, "useUsage").mockReturnValue({ report: null, loading: false, refresh() {} });
  return page;
}
const button = (text: string) => [...page!.container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === text)!;

describe("Home chat through a mocked socket", () => {
  it("attaches without resizing, queues a composer payload, and releases the lease on unmount", async () => {
    const page = setup(), socket = fakeSocket();
    let chat!: ReturnType<typeof useHomeChat>;
    function Harness() { chat = useHomeChat(socket, "fake-send:p1", "epoch", true, "idle"); return createElement(HomeChat, { dispatcher: info, paneId: "fake-send:p1", chat, inputRef: useRef(null), onChoose() {} }); }
    await page.render(createElement(SettingsProvider, { children: createElement(Harness) }));
    expect(socket.attach).toHaveBeenCalledWith("fake-send:p1", 80, 24, true);
    expect(socket.watchConversation).toHaveBeenCalledWith("fake-send:p1", true);
    await act(async () => { socket.event({ type: "pty-data", pane_id: "fake-send:p1", data: "\x1b[?20" }); socket.event({ type: "pty-data", pane_id: "fake-send:p1", data: "04h" }); });
    await page.type(page.one("textarea"), "first\nsecond");
    await act(async () => { page.one("form").dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
    expect(socket.submit).toHaveBeenCalledWith("fake-send:p1", "first\nsecond", "\x1b[200~first\rsecond\x1b[201~", false, "queue");
    expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("");
    expect(page.container.textContent).toContain("Message queued");
    await page.close();
    expect(socket.detach).toHaveBeenCalledWith("fake-send:p1");
    expect(socket.watchConversation).toHaveBeenLastCalledWith("fake-send:p1", false);
  });

  it("keeps a refused draft across disconnect, reconnect and remount without sending again", async () => {
    const page = setup(), socket = fakeSocket();
    socket.submit.mockImplementation(async () => ({ ok: false, code: "refused", message: "fixture" }));
    let chat!: ReturnType<typeof useHomeChat>;
    function Harness() { chat = useHomeChat(socket, "fake-refused:p1", "epoch", true, "idle"); return createElement(HomeChat, { dispatcher: info, paneId: "fake-refused:p1", chat, inputRef: useRef(null), onChoose() {} }); }
    const view = () => createElement(SettingsProvider, { children: createElement(Harness) });
    await page.render(view());
    await page.type(page.one("textarea"), "keep this");
    await act(async () => { await chat.send(); socket.disconnect(); });
    expect(chat.draft).toBe("keep this");
    expect(page.container.textContent).toContain("Not sent. Your draft is kept.");
    await act(async () => { socket.connected = true; socket.event({ type: "input-ready", pane_id: "fake-refused:p1", ready: true }); });
    expect(socket.submit).toHaveBeenCalledTimes(1);
    await page.render(null);
    await page.render(view());
    expect(chat.draft).toBe("keep this");
    expect(socket.submit).toHaveBeenCalledTimes(1);
    await act(async () => { chat.setDraft(""); });
  });

  it("keeps an approval action that fails while navigating away, and blocks overlapping sends", async () => {
    const page = setup(), socket = fakeSocket();
    let finish!: (result: { ok: false; code: string; message: string }) => void;
    socket.submit.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    let chat!: ReturnType<typeof useHomeChat>;
    function Harness({ pane }: { pane: string }) { chat = useHomeChat(socket, pane, "epoch", true, "idle"); return null; }
    await page.render(createElement(Harness, { pane: "fake-flight:p1" }));
    let send!: Promise<boolean>;
    await act(async () => { send = chat.send("Please hold"); expect(await chat.send("duplicate")).toBe(false); });
    expect(socket.submit).toHaveBeenCalledTimes(1);
    await page.render(createElement(Harness, { pane: "fake-flight:p2" }));
    await act(async () => { finish({ ok: false, code: "offline", message: "fixture" }); await send; });
    await page.render(createElement(Harness, { pane: "fake-flight:p1" }));
    expect(chat.draft).toBe("Please hold");
    await act(async () => { chat.setDraft(""); });
  });

  it("tracks unread assistant changes while hidden and suppresses approval after sending", async () => {
    const page = setup(), socket = fakeSocket();
    const read = spyOn(api, "fetchPaneConversation").mockResolvedValue(conversation("【承認依頼】 Merge this"));
    let chat!: ReturnType<typeof useHomeChat>;
    function Harness({ shown }: { shown: boolean }) { chat = useHomeChat(socket, "fake-unread:p1", "epoch", shown, "idle"); return null; }
    await page.render(createElement(Harness, { shown: false }));
    expect(chat.unread).toBe(false); expect(chat.approval).toBe("Merge this");
    read.mockResolvedValue(conversation("【承認依頼】 Merge this change"));
    await act(async () => { socket.event({ type: "conversation-changed", pane_id: "fake-unread:p1", signature: "new" }); });
    expect(chat.unread).toBe(true);
    await page.render(createElement(Harness, { shown: true }));
    expect(chat.unread).toBe(false);
    await act(async () => { await chat.send("I approve (Merge this change)"); });
    expect(chat.approval).toBeNull();
    read.mockResolvedValue(conversation("【承認依頼】 Continue?"));
    await act(async () => { socket.event({ type: "conversation-changed", pane_id: "fake-unread:p1", signature: "next" }); });
    expect(chat.approval).toBe("Continue");
  });
});

describe("Home screen", () => {
  function screen(dashboard: KanbanDashboard) {
    const page = setup();
    spyOn(api, "fetchKanbanDashboard").mockResolvedValue(dashboard);
    restoreResize = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver"); resizeSaved = true;
    Object.defineProperty(globalThis, "ResizeObserver", { configurable: true, value: class { observe() {} disconnect() {} } });
    return page;
  }
  const dashboard = (dispatcher = info): KanbanDashboard => ({ dispatcher, entries: [], projects: [], config_error: null, client_local: false, generated_at: 0 });
  it("shows explicit chat requests, submits their body and dismisses that answer", async () => {
    const page = screen(dashboard()), socket = fakeSocket();
    const request = "RawPrep のカード 6af8bb06 をマージしてよいですか";
    const read = spyOn(api, "fetchPaneConversation").mockResolvedValue(conversation(`Ready\n【承認依頼】${request}？`));
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket, snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    expect(page.one(".home-chat .home-approval-request").textContent).toBe(request);
    expect([...page.container.querySelectorAll(".home-chat .home-approval-actions button")].map((item) => item.textContent)).toEqual(["Approve", "Hold"]);
    await act(async () => { page.one<HTMLButtonElement>(".home-chat .home-approval-actions button:first-of-type").click(); });
    expect(socket.submit.mock.calls.at(-1)?.slice(0, 2)).toEqual(["fake-home:p1", `I approve (${request})`]);
    expect(page.container.querySelector(".home-chat .home-approval-actions")).toBeNull();
    await act(async () => { socket.event({ type: "conversation-changed", pane_id: "fake-home:p1", signature: "same" }); });
    expect(page.container.querySelector(".home-chat .home-approval-actions")).toBeNull();
    read.mockResolvedValue(conversation("【承認依頼】 Next request?"));
    await act(async () => { socket.event({ type: "conversation-changed", pane_id: "fake-home:p1", signature: "next" }); });
    expect(page.one(".home-chat .home-approval-request").textContent).toBe("Next request");
    await act(async () => { page.one<HTMLButtonElement>(".home-chat .home-approval-actions button:last-child").click(); });
    expect(socket.submit.mock.calls.at(-1)?.slice(0, 2)).toEqual(["fake-home:p1", "Please hold (Next request)"]);
    expect(page.container.querySelector(".home-chat .home-approval-actions")).toBeNull();
  });
  it("shows no chat approval actions for an ordinary approval summary", async () => {
    const page = screen(dashboard()), socket = fakeSocket();
    spyOn(api, "fetchPaneConversation").mockResolvedValue(conversation("承認待ちの要約も消しました"));
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket, snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    expect(page.one(".home-chat .home-transcript").textContent).toContain("承認待ちの要約も消しました");
    expect(page.container.querySelector(".home-chat .home-approval-actions")).toBeNull();
  });
  it("requires a current ambiguous candidate, remembers it, and tolerates denied storage", async () => {
    const data = dashboard({ ...info, state: "ambiguous", pane_id: null });
    const page = screen(data), socket = fakeSocket();
    page.window.localStorage.setItem("ovis.home.dispatcher", "gone:p1");
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket, snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    expect(socket.attach).not.toHaveBeenCalled();
    const select = page.one<HTMLSelectElement>("select");
    await act(async () => { select.value = "fake-home:p1"; select.dispatchEvent(new page.window.Event("change", { bubbles: true }) as unknown as Event); });
    expect(socket.attach).toHaveBeenCalledWith("fake-home:p1", 80, 24, true);
    expect(page.window.localStorage.getItem("ovis.home.dispatcher")).toBe("fake-home:p1");
    await page.render(null);
    Object.defineProperty(page.window, "localStorage", { configurable: true, get() { throw new Error("denied"); } });
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket, snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    expect(page.one<HTMLSelectElement>("select").value).toBe("");
  });
  it("prefills chat on a narrow screen, opens cards, and collapses inactive projects", async () => {
    const data = dashboard();
    data.entries = [{ card: { id: "card", title: "Ship Home", column: "active", awaiting_approval: true, pane_id: "fake-card:p1" }, state: "review", updated_at: 0 }] as KanbanDashboardEntry[];
    data.projects = [{ key: "P", name: "Project", card_ids: ["card"], request: { summary: "Current goal", updated_at: 0 }, recent_closed: [{ id: "closed", title: "Previously shipped", closed_at: 1 }] }, { key: "Q", name: "Quiet", card_ids: [], request: null, recent_closed: [] }] as KanbanDashboard["projects"];
    data.entries.push({ card: { id: "done-card", title: "Ready to close", column: "done", awaiting_approval: false, pane_id: null }, state: "done", updated_at: 20 } as KanbanDashboardEntry);
    data.projects.push({ ...data.projects[1]!, key: "D", name: "Finished project", card_ids: ["done-card"] });
    const page = screen(data), socket = fakeSocket(), open = mock(() => {}), board = mock(() => {});
    Object.defineProperty(page.window, "innerWidth", { configurable: true, value: 390 });
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket, snapshot: null, onBoard: board, onOpenPane: open }) }));
    expect(page.one(".home-dashboard-pane").hidden).toBe(false);
    expect(page.one(".home-idle").hasAttribute("open")).toBe(false);
    const projectRow = page.one(".home-dashboard > .home-projects tbody tr:first-child");
    expect(projectRow.querySelector("th")!.textContent).toBe("Project");
    expect(projectRow.querySelector("td .home-recent")!.textContent).toContain("Recent: Previously shipped ·");
    expect(page.one(".home-idle summary").textContent).toBe("No activity for 30+ days (1)");
    expect(page.one(".home-dashboard > .home-projects .home-mark-done").textContent).toContain("Ready to close");
    expect(page.container.textContent).toContain("Previously shipped");
    await act(async () => { button("Project").click(); });
    expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("[Project] ");
    expect(page.one(".home-chat-pane").hidden).toBe(false);
    expect(page.window.document.activeElement).toBe(page.one("textarea") as never);
    await act(async () => { page.one<HTMLButtonElement>(".home-mark-approval .home-card-open").click(); });
    expect(open).toHaveBeenCalledWith("fake-card:p1");
    await act(async () => { page.one<HTMLButtonElement>(".home-approval-actions button:first-child").click(); });
    expect(socket.submit.mock.calls.at(-1)?.slice(0, 2)).toEqual(["fake-home:p1", "[Project] Approve Ship Home"]);
  });
  it("renders the five Japanese Home state labels with their own context", async () => {
    const data = dashboard();
    const states = ["review", "stuck", "review", "working", "done"] as const;
    data.entries = states.map((state, index) => ({
      card: { id: `label-${index}`, title: `Task ${index}`, column: state === "done" ? "done" : "active", awaiting_approval: index === 0 },
      state, updated_at: 0,
    })) as KanbanDashboardEntry[];
    data.projects = [{ key: "P", name: "Project", card_ids: data.entries.map(({ card }) => card.id), request: null, last_activity_at: null, recent_closed: [],
      summary: null, repo_root: "/fake/project", missing: false, testflight: false, workspace_id: null,
      counts: { working: 1, review: 2, limit: 0, attention: 1 }, representative_card_id: null, git: null, services: [],
    }];
    const page = screen(data);
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({ language: "ja" }));
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket: fakeSocket(), snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    expect([...page.container.querySelectorAll(".home-state")].map((element) => element.textContent)).toEqual([
      "承認待ち", "止まっている", "レビュー待ち", "作業中", "閉じ待ち",
    ]);
  });
  it("clamps and remembers keyboard divider movement", async () => {
    const page = screen(dashboard()), socket = fakeSocket();
    page.window.localStorage.setItem("ovis.home.split", "0.99");
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket, snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    const divider = page.one('[role="separator"]');
    expect(divider.getAttribute("aria-valuenow")).toBe("70");
    await act(async () => { divider.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }) as unknown as Event); });
    expect(divider.getAttribute("aria-valuenow")).toBe("68");
    expect(Number(page.window.localStorage.getItem("ovis.home.split"))).toBeCloseTo(0.68);
  });
});
