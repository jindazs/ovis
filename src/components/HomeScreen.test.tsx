import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { act, createElement, useRef } from "react";
import type { DispatcherInfo, KanbanDashboard, KanbanDashboardEntry } from "../../shared/kanban.ts";
import type { ConversationResponse, ServerMessage } from "../../shared/protocol.ts";
import * as api from "../lib/api.ts";
import * as usage from "../lib/usage.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { MAX_COMPOSER_CHARS } from "../lib/compose.ts";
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
    pendingAction: mock<HomeSocket["pendingAction"]>(async () => ({ ok: true })),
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
  spyOn(api, "approvePane").mockImplementation(async (body) => ({ send: { ok: true, state: "queued", duplicate: false, pane_id: body.pane_id, request_id: body.request_id }, approval_request: { text: "", revision: body.revision } }));
  spyOn(api, "approveKanbanCard").mockImplementation(async () => ({ card: {} as never, send: { ok: true, state: "queued", duplicate: false, pane_id: "fake-home:p1", request_id: "fake" } }));
  spyOn(api, "fetchPaneConversation").mockResolvedValue(conversation());
  spyOn(api, "fetchPanePending").mockResolvedValue(null);
  spyOn(usage, "useUsage").mockReturnValue({ report: null, loading: false, refresh() {} });
  return page;
}
const button = (text: string) => [...page!.container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === text)!;

describe("Home chat through a mocked socket", () => {
  it("attaches without resizing, queues a composer payload, and releases the lease on unmount", async () => {
    const page = setup(), socket = fakeSocket();
    let chat!: ReturnType<typeof useHomeChat>;
    function Harness() { chat = useHomeChat(socket, "fake-send:p1", "epoch", true, "idle"); return createElement(HomeChat, { shown: true, dispatcher: info, paneId: "fake-send:p1", chat, inputRef: useRef(null), onChoose() {} }); }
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
    function Harness() { chat = useHomeChat(socket, "fake-refused:p1", "epoch", true, "idle"); return createElement(HomeChat, { shown: true, dispatcher: info, paneId: "fake-refused:p1", chat, inputRef: useRef(null), onChoose() {} }); }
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
  it.each(["network", "server", "refused", "uncertain"])("keeps the old chat approval text as a draft on %s without resending", async (failure) => {
    const page = screen(dashboard()), socket = fakeSocket();
    spyOn(api, "fetchPaneConversation").mockResolvedValue(conversation("【承認依頼】 Merge?"));
    const send = spyOn(api, "approvePane");
    if (failure === "network") send.mockRejectedValue(new Error("offline"));
    else if (failure === "server") send.mockRejectedValue(new api.ApiError("fixture", 503, "fixture", "pending_limit"));
    else send.mockResolvedValue({ send: { ok: false, state: failure as "refused" | "uncertain", duplicate: false, pane_id: "fake-home:p1", request_id: "fake" }, approval_request: { text: "Merge", revision: "fake" } });
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket, snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    await act(async () => { page.one<HTMLButtonElement>(".home-chat .home-approval-actions button:first-of-type").click(); });
    expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("I approve (Merge)");
    expect(page.container.textContent).toContain("Not sent. Your draft is kept.");
    await act(async () => { socket.event({ type: "conversation-changed", pane_id: "fake-home:p1", signature: "same" }); });
    expect(send).toHaveBeenCalledTimes(1); expect(socket.submit).not.toHaveBeenCalled();
    await page.type(page.one("textarea"), "");
  });
  it.each(["stale_approval", "already_decided"])("refreshes a %s chat request without adding a draft", async (code) => {
    const page = screen(dashboard()), socket = fakeSocket();
    const read = spyOn(api, "fetchPaneConversation").mockResolvedValue(conversation("【承認依頼】 Merge?"));
    spyOn(api, "approvePane").mockRejectedValue(new api.ApiError("fixture", 409, "fixture", code));
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket, snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    const before = read.mock.calls.length;
    await act(async () => { page.one<HTMLButtonElement>(".home-chat .home-approval-actions button:first-of-type").click(); });
    expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("");
    expect(read.mock.calls.length).toBeGreaterThan(before); expect(socket.submit).not.toHaveBeenCalled();
  });
  const approvalDashboard = () => {
    const data = dashboard();
    data.entries = [{ card: { id: "approval-card", title: "Ship Home", column: "active", awaiting_approval: true, approval_revision: 4, approval_decision: null }, state: "review", updated_at: 0 }] as KanbanDashboardEntry[];
    data.projects = [{ key: "P", name: "Project", card_ids: ["approval-card"] }] as KanbanDashboard["projects"];
    return data;
  };
  it("keeps a failed card approval draft and refreshes conflicts without adding one", async () => {
    const page = screen(approvalDashboard()), socket = fakeSocket();
    const send = spyOn(api, "approveKanbanCard").mockRejectedValue(new Error("offline"));
    const reload = spyOn(api, "fetchKanbanDashboard");
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket, snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    const click = () => act(async () => { page.one<HTMLButtonElement>(".home-dashboard .home-approval-actions button:last-child").click(); });
    await click();
    expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("[Project] Hold Ship Home");
    expect(page.container.textContent).toContain("Not sent. Your draft is kept.");
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ id: "approval-card", revision: 4, decision: "hold", dispatcher_pane_id: "fake-home:p1" }));
    const before = reload.mock.calls.length;
    send.mockRejectedValue(new api.ApiError("fixture", 409, "fixture", "already_decided"));
    await click();
    expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("[Project] Hold Ship Home");
    expect(reload.mock.calls.length).toBeGreaterThan(before); expect(socket.submit).not.toHaveBeenCalled();
    await page.type(page.one("textarea"), "");
  });
  it.each(["approve", "hold"] as const)("shows the recorded %s status and only the remaining permitted action", async (decision) => {
    const data = approvalDashboard();
    data.entries[0]!.card.approval_decision = { decision, revision: 4, request_id: "old", decided_at: 0 };
    const page = screen(data);
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket: fakeSocket(), snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    expect(page.one(".home-dashboard .home-approval-actions [role=status]").textContent).toBe(decision === "approve" ? "Approval sent" : "Hold sent");
    expect([...page.container.querySelectorAll(".home-dashboard .home-approval-actions button")].map((item) => item.textContent)).toEqual(decision === "approve" ? [] : ["Approve"]);
  });
  it("keeps the Dashboard section label and exposes icon-only Refresh without a heading row", async () => {
    const page = screen(dashboard());
    const reload = spyOn(api, "fetchKanbanDashboard");
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket: fakeSocket(), snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    expect(page.one(".home-dashboard").getAttribute("aria-label")).toBe("Dashboard");
    expect(page.container.querySelector(".home-dashboard .home-pane-head h2")).toBeNull();
    const refresh = page.one<HTMLButtonElement>('.home-pane-head button[aria-label="Refresh"]');
    expect(refresh.title).toBe("Refresh");
    expect(refresh.classList.contains("icon-button")).toBe(true);
    expect(refresh.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(refresh.textContent).toBe("");
    const calls = reload.mock.calls.length;
    await act(async () => { refresh.click(); });
    expect(reload.mock.calls.length).toBe(calls + 1);
  });
  it("reserves the bottom safe area once and keeps Home tabs compact", () => {
    const css = readFileSync(new URL("./HomeScreen.css", import.meta.url), "utf8");
    const strip = css.match(/\.home-switcher \{([^}]+)\}/)![1]!;
    const button = css.match(/\.home-switcher button \{([^}]+)\}/)![1]!;
    expect(strip).toContain("padding: var(--space-1) var(--space-2) max(var(--space-1), env(safe-area-inset-bottom, 0px))");
    expect(strip).not.toContain("padding-bottom");
    expect(button).not.toContain("--touch-target");
    expect(button).toContain("min-height: 36px");
  });
  it("draws parked titles in the normal text color and keeps their heading and overflow subdued", () => {
    const css = readFileSync(new URL("./HomeScreen.css", import.meta.url), "utf8");
    const parked = css.match(/\.home-parked \{([^}]+)\}/)![1]!;
    const title = css.match(/\.home-parked-open \{([^}]+)\}/)![1]!;
    const shared = css.match(/\.home-parked-open, \.home-parked-more \{([^}]+)\}/)![1]!;
    expect(parked).toContain("color: var(--text-dim)");
    expect(parked).toContain("font-size: var(--fs-xs)");
    expect(title).toContain("color: var(--text)");
    expect(shared).toContain("color: inherit");
    expect(css.indexOf(".home-parked-open { color: var(--text)")).toBeGreaterThan(css.indexOf(".home-parked-open, .home-parked-more {"));
    expect(css.indexOf(".home-parked-open:hover, .home-parked-more:hover { color: var(--accent); }")).toBeGreaterThan(css.indexOf(".home-parked-open { color: var(--text)"));
  });
  it("shows explicit chat requests, submits their body and dismisses that answer", async () => {
    const page = screen(dashboard()), socket = fakeSocket();
    const request = "RawPrep のカード 6af8bb06 をマージしてよいですか";
    const read = spyOn(api, "fetchPaneConversation").mockResolvedValue(conversation(`Ready\n【承認依頼】${request}？`));
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket, snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    spyOn(api, "uploadPaneImage").mockResolvedValue("/fake/approval.png");
    const paste = new page.window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { files: [new File(["fixture"], "approval.png", { type: "image/png" })] } });
    await act(async () => { page.one("textarea").dispatchEvent(paste as unknown as Event); });
    expect(page.one(".home-chat .home-approval-request").textContent).toBe(request);
    expect([...page.container.querySelectorAll(".home-chat .home-approval-actions button")].map((item) => item.textContent)).toEqual(["Approve", "Hold"]);
    await act(async () => { page.one<HTMLButtonElement>(".home-chat .home-approval-actions button:first-of-type").click(); });
    expect(api.approvePane).toHaveBeenLastCalledWith({ pane_id: "fake-home:p1", revision: expect.stringMatching(/^[a-f0-9]{16}$/), decision: "approve", request_id: expect.any(String), locale: "en" });
    expect(socket.submit).not.toHaveBeenCalled();
    expect(page.container.querySelectorAll(".home-attachment")).toHaveLength(1);
    expect(page.container.querySelector(".home-chat .home-approval-actions")).toBeNull();
    await act(async () => { socket.event({ type: "conversation-changed", pane_id: "fake-home:p1", signature: "same" }); });
    expect(page.container.querySelector(".home-chat .home-approval-actions")).toBeNull();
    read.mockResolvedValue(conversation("【承認依頼】 Next request?"));
    await act(async () => { socket.event({ type: "conversation-changed", pane_id: "fake-home:p1", signature: "next" }); });
    expect(page.one(".home-chat .home-approval-request").textContent).toBe("Next request");
    await act(async () => { page.one<HTMLButtonElement>(".home-chat .home-approval-actions button:last-child").click(); });
    expect(api.approvePane).toHaveBeenLastCalledWith(expect.objectContaining({ decision: "hold" }));
    expect(page.container.querySelectorAll(".home-attachment")).toHaveLength(1);
    await act(async () => { page.one<HTMLButtonElement>('[aria-label="Remove approval.png"]').click(); });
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
  it("Discuss prefills the project and ask reference, switches tabs and focuses chat", async () => {
    const data = dashboard();
    data.projects = [{ key: "P", name: "Project", card_ids: [], request: null, recent_closed: [], parked: [], last_activity_at: 1,
      status: { goal: null, report: null, next: null, reported_at: null, attention_count: 1, answered_unhandled: false,
        asks: [{ id: 42, project: "Project", revision: 0, kind: "question", text: "Which approach?", options: [], card_id: null, blocking: true, state: "open", answer: null, created_at: 1, resolved_at: null, cancel_reason: null }] } }] as unknown as KanbanDashboard["projects"];
    const page = screen(data);
    Object.defineProperty(page.window, "innerWidth", { configurable: true, value: 390 });
    const answer = spyOn(api, "answerKanbanAsk");
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket: fakeSocket(), snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    await act(async () => { button("Discuss").click(); });
    const input = page.one<HTMLTextAreaElement>(".home-chat textarea");
    expect(input.value).toBe("[Project] Q#42: ");
    expect(page.one(".home-chat-pane").hidden).toBe(false);
    expect(page.window.document.activeElement).toBe(input as never);
    expect(answer).not.toHaveBeenCalled();
  });
  it("prefills chat on a narrow screen, opens cards, and collapses inactive projects", async () => {
    const data = dashboard();
    data.entries = [{ card: { id: "card", title: "Ship Home", column: "active", awaiting_approval: true, approval_revision: 0, approval_decision: null, pane_id: "fake-card:p1" }, state: "review", updated_at: 0 }] as KanbanDashboardEntry[];
    data.projects = [{ key: "P", name: "Project", card_ids: ["card"], request: { summary: "Current goal", updated_at: 0 }, recent_closed: [{ id: "closed", title: "Previously shipped", closed_at: 1 }] }, { key: "Q", name: "Quiet", card_ids: [], request: null, recent_closed: [] }] as KanbanDashboard["projects"];
    data.entries.push({ card: { id: "done-card", title: "Ready to close", column: "done", awaiting_approval: false, pane_id: null }, state: "done", updated_at: 20 } as KanbanDashboardEntry);
    data.projects.push({ ...data.projects[1]!, key: "D", name: "Finished project", card_ids: ["done-card"] });
    const page = screen(data), socket = fakeSocket(), open = mock(() => {}), board = mock(() => {});
    Object.defineProperty(page.window, "innerWidth", { configurable: true, value: 390 });
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket, snapshot: null, onBoard: board, onOpenPane: open }) }));
    expect(page.one(".home-dashboard-pane").hidden).toBe(false);
    expect(page.one(".home-idle").hasAttribute("open")).toBe(false);
    const projectRow = page.one(".home-dashboard > .home-project-grid > article:first-child");
    expect(projectRow.querySelector(".home-project-name")!.textContent).toBe("Project");
    expect(projectRow.querySelector(".home-recent")!.textContent).toContain("Recent: Previously shipped ·");
    expect(page.one(".home-idle summary").textContent).toBe("No activity for 30+ days (1)");
    expect(page.one(".home-dashboard > .home-project-grid .home-mark-done").textContent).toContain("Ready to close");
    expect(page.container.textContent).toContain("Previously shipped");
    await act(async () => { button("Project").click(); });
    expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("[Project] ");
    expect(page.one(".home-chat-pane").hidden).toBe(false);
    expect(page.window.document.activeElement).toBe(page.one("textarea") as never);
    await act(async () => { page.one<HTMLButtonElement>(".home-mark-approval .home-card-open").click(); });
    expect(open).toHaveBeenCalledWith("fake-card:p1");
    await act(async () => { page.one<HTMLButtonElement>(".home-approval-actions button:first-child").click(); });
    expect(api.approveKanbanCard).toHaveBeenLastCalledWith(expect.objectContaining({ id: "card", decision: "approve", dispatcher_pane_id: "fake-home:p1", locale: "en", request_id: expect.any(String) }));
    expect(socket.submit).not.toHaveBeenCalled();
  });
  it("lists parked cards after open cards, shortens them to three plus n more, and opens one on the board", async () => {
    const data = dashboard();
    const idea = (n: number) => ({ id: `idea-${n}`, title: `[Project][パーキング] Idea ${n}`, short_title: `Idea ${n}`, created_at: n, updated_at: n });
    data.entries = [{ card: { id: "card", title: "Ship Home", column: "active", awaiting_approval: false, pane_id: "fake-card:p1" }, state: "working", updated_at: 0 }] as KanbanDashboardEntry[];
    data.projects = [
      { key: "P", name: "Project", card_ids: ["card"], request: { summary: "Current goal", updated_at: 0 }, recent_closed: [{ id: "closed", title: "Shipped", closed_at: 1 }], parked: [5, 4, 3, 2, 1].map(idea) },
      { key: "Q", name: "Quiet", card_ids: [], request: null, recent_closed: [], last_activity_at: null, parked: [idea(9)] },
    ] as unknown as KanbanDashboard["projects"];
    const page = screen(data), board = mock((_id?: string) => {});
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket: fakeSocket(), snapshot: null, onBoard: board, onOpenPane() {} }) }));
    const cell = page.container.querySelector(".home-dashboard > .home-project-grid > article")!;
    expect(cell.querySelector("footer .home-mark-working")).not.toBeNull();
    expect(cell.querySelector(".home-parked")!.tagName).toBe("DETAILS");
    expect(cell.querySelector(".home-parked")!.hasAttribute("open")).toBe(false);
    expect(cell.querySelector(".home-parked-label")!.textContent).toBe("Parked (5)");
    expect([...cell.querySelectorAll(".home-parked-open")].map((item) => [item.textContent, item.getAttribute("title")])).toEqual([["Idea 5", "[Project][パーキング] Idea 5"], ["Idea 4", "[Project][パーキング] Idea 4"], ["Idea 3", "[Project][パーキング] Idea 3"]]);
    await act(async () => { button("2 more").click(); });
    expect(cell.querySelectorAll(".home-parked-open")).toHaveLength(5);
    expect(cell.querySelector(".home-parked-more")).toBeNull();
    await act(async () => { button("Idea 1").click(); });
    expect(board).toHaveBeenCalledWith("idea-1");
    expect(page.container.querySelector(".home-idle")).toBeNull();
    const quiet = page.one(".home-dashboard > .home-project-grid > article:last-child");
    expect(quiet.querySelector(".home-project-name")!.textContent).toBe("Quiet");
    expect(quiet.querySelector(".home-parked-label")!.textContent).toBe("Parked (1)");
    expect(quiet.querySelector(".home-parked-more")).toBeNull();
  });
  it("orders project cards by existing tiers and keeps idle projects collapsed", async () => {
    const data = dashboard(), day = 86_400_000;
    data.generated_at = 100 * day;
    const idea = (n: number) => ({ id: `idea-${n}`, title: `Idea ${n}`, short_title: `Idea ${n}`, created_at: n, updated_at: n });
    data.entries = [{ card: { id: "card", title: "Ship Home", column: "active", awaiting_approval: false, pane_id: "fake-card:p1" }, state: "working", updated_at: 0 }] as KanbanDashboardEntry[];
    const row = (name: string, last: number | null, parked: ReturnType<typeof idea>[], ids: string[] = []) => ({ key: name, name, card_ids: ids, request: null, recent_closed: [], last_activity_at: last, parked });
    data.projects = [row("Recent", 99 * day, []), row("Old ideas", null, [idea(1)]), row("Asleep", 0, []), row("Busy", 0, [idea(2)], ["card"]), row("New ideas", 0, [idea(3)])] as unknown as KanbanDashboard["projects"];
    const page = screen(data);
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket: fakeSocket(), snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    const rows = [...page.container.querySelectorAll(".home-dashboard > .home-project-grid .home-project-name")].map((name) => name.textContent);
    expect(rows).toEqual(["Busy", "New ideas", "Old ideas", "Recent"]);
    expect(page.container.querySelector("table.home-projects")).toBeNull();
    const folded = page.one(".home-idle");
    expect([...folded.querySelectorAll(".home-project-name")].map((name) => name.textContent)).toEqual(["Asleep"]);
    expect(folded.querySelector(".home-group")).toBeNull();
    data.projects = data.projects.filter((project) => project.name !== "Busy" && project.name.endsWith("ideas"));
    await page.render(null);
    await page.render(createElement(SettingsProvider, { children: createElement(HomeScreen, { socket: fakeSocket(), snapshot: null, onBoard() {}, onOpenPane() {} }) }));
    expect(page.container.querySelector(".home-group")).toBeNull();
    expect([...page.container.querySelectorAll(".home-dashboard > .home-project-grid .home-project-name")].map((name) => name.textContent)).toEqual(["New ideas", "Old ideas"]);
  });
  it("sizes the project grid to its pane and marks waiting projects with a border", () => {
    const css = readFileSync(new URL("./HomeScreen.css", import.meta.url), "utf8");
    expect(css).toContain("minmax(min(100%, 19rem), 1fr)");
    expect(css).toContain(".home-project-card.has-attention { border-left: var(--space-1) solid var(--accent)");
  });
  it("renders the five Japanese Home state labels with their own context", async () => {
    const data = dashboard();
    const states = ["review", "stuck", "review", "working", "done"] as const;
    data.entries = states.map((state, index) => ({
      card: { id: `label-${index}`, title: `Task ${index}`, column: state === "done" ? "done" : "active", awaiting_approval: index === 0 },
      state, updated_at: 0,
    })) as KanbanDashboardEntry[];
    data.projects = [{ key: "P", name: "Project", card_ids: data.entries.map(({ card }) => card.id), request: null, last_activity_at: null, recent_closed: [], parked: [],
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

describe("Home image attachments", () => {
  const image = (name = "shot.png") => new File(["fixture"], name, { type: "image/png" });
  async function mount(pane: string) {
    const page = setup(), socket = fakeSocket();
    const upload = spyOn(api, "uploadPaneImage").mockImplementation(async (_pane, file) => `/fake/${(file as File).name}`);
    let chat!: ReturnType<typeof useHomeChat>;
    function Harness({ pane }: { pane: string }) { chat = useHomeChat(socket, pane, "epoch", true, "idle"); return createElement(HomeChat, { shown: true, dispatcher: info, paneId: pane, chat, inputRef: useRef(null), onChoose() {} }); }
    const view = (pane: string) => createElement(SettingsProvider, { children: createElement(Harness, { pane }) });
    await page.render(view(pane));
    return { page, socket, upload, chat: () => chat, view };
  }
  async function filesEvent(page: Page, selector: string, type: string, files: File[]) {
    const event = new page.window.Event(type, { bubbles: true, cancelable: true });
    if (type === "change") Object.defineProperty(page.one(selector), "files", { configurable: true, value: files });
    else Object.defineProperty(event, type === "paste" ? "clipboardData" : "dataTransfer", { value: { files } });
    await act(async () => { page.one(selector).dispatchEvent(event as unknown as Event); });
    return event;
  }
  for (const [type, selector] of [["paste", "textarea"], ["drop", "form"], ["change", 'input[type="file"]']] as const) {
    it(`attaches an image by ${type} and sends it only on press`, async () => {
      const { page, socket, upload, chat } = await mount(`fake-image-${type}:p1`);
      const input = page.one<HTMLInputElement>('input[type="file"]');
      expect(input.accept).toBe(""); expect(input.hasAttribute("capture")).toBe(false); expect(input.multiple).toBe(true);
      const pick = spyOn(input, "click");
      await act(async () => { page.one<HTMLButtonElement>('[aria-label="Attach files"]').click(); });
      expect(pick).toHaveBeenCalledTimes(1);
      const file = image();
      const event = await filesEvent(page, selector, type, [file]);
      if (type !== "change") expect(event.defaultPrevented).toBe(true);
      expect(input.value).toBe("");
      expect(upload).toHaveBeenCalledWith(`fake-image-${type}:p1`, file);
      expect(page.one(".home-attachment img").getAttribute("alt")).toBe("shot.png");
      expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("");
      expect(socket.submit).not.toHaveBeenCalled();
      await act(async () => { await chat().send(); });
      expect(socket.submit.mock.calls[0]?.[1]).toBe("@/fake/shot.png ");
      expect(chat().attachments).toHaveLength(0);
    });
  }
  it("keeps text paste unchanged and revokes removed previews", async () => {
    const { page, upload, chat } = await mount("fake-image-remove:p1");
    expect((await filesEvent(page, "textarea", "paste", [])).defaultPrevented).toBe(false);
    const nonImage = await filesEvent(page, "textarea", "paste", [new File(["text"], "notes.txt", { type: "text/plain" })]);
    expect(nonImage.defaultPrevented).toBe(false);
    expect(upload).not.toHaveBeenCalled();
    expect(page.container.textContent).toContain("Only images can be attached.");
    await act(async () => { page.one("form").dispatchEvent(new page.window.Event("dragover", { bubbles: true, cancelable: true }) as unknown as Event); });
    expect(page.one("form").classList.contains("is-dropping")).toBe(true);
    await filesEvent(page, "form", "drop", [image()]);
    expect(page.one("form").classList.contains("is-dropping")).toBe(false);
    const url = chat().attachments[0]!.url;
    const revoke = spyOn(URL, "revokeObjectURL");
    await act(async () => { page.one<HTMLButtonElement>('[aria-label="Remove shot.png"]').click(); });
    expect(chat().attachments).toHaveLength(0); expect(revoke).toHaveBeenCalledWith(url);
    expect(page.one<HTMLButtonElement>('button[type="submit"]').disabled).toBe(true);
  });
  it("picks and drops other files and appends their paths after the draft", async () => {
    const { page, socket, upload, chat } = await mount("fake-home-file:p1");
    const fileUpload = spyOn(api, "uploadPaneAttachment").mockImplementation(async (_pane, file) => ({
      name: file.name, size: file.size, path: `/fake/.ovis/attach-${file.name}`,
    }));
    const pdf = new File(["pdf!"], "guide.pdf", { type: "application/pdf" });
    const csv = new File(["a,b"], "data.csv", { type: "text/csv" });
    await filesEvent(page, 'input[type="file"]', "change", [pdf]);
    await filesEvent(page, "form", "drop", [csv]);
    expect(fileUpload.mock.calls).toEqual([["fake-home-file:p1", pdf], ["fake-home-file:p1", csv]]);
    expect(upload).not.toHaveBeenCalled();
    const chips = Array.from(page.container.querySelectorAll(".home-file-label"));
    expect(chips.map((chip) => chip.textContent)).toEqual(["guide.pdf4 B", "data.csv3 B"]);
    await act(async () => { chat().setDraft("Review these files"); });
    await act(async () => { await chat().send(); });
    expect(socket.submit.mock.calls[0]?.[1]).toBe("Review these files\n@/fake/.ovis/attach-guide.pdf\n@/fake/.ovis/attach-data.csv");
    expect(chat().attachments).toHaveLength(0);
  });

  it("keeps failed uploads visible without retrying and blocks Send", async () => {
    const { page, upload, chat, socket } = await mount("fake-image-fail:p1");
    upload.mockRejectedValue(new Error("fixture"));
    await filesEvent(page, "textarea", "paste", [image()]);
    expect(page.one(".home-attachment.is-failed").textContent).toContain("Image upload failed");
    await page.type(page.one("textarea"), "keep text");
    expect(page.one<HTMLButtonElement>('button[type="submit"]').disabled).toBe(true);
    await act(async () => { expect(await chat().send()).toBe(false); });
    expect(chat().draft).toBe("keep text"); expect(chat().attachments).toHaveLength(1);
    expect(socket.submit).not.toHaveBeenCalled(); expect(upload).toHaveBeenCalledTimes(1);
    await act(async () => { chat().removeFile(chat().attachments[0]!.id); chat().setDraft(""); });
  });
  it("orders mentions by addition, keeps a refused draft and leaves images out of provided actions", async () => {
    const { page, upload, chat, socket } = await mount("fake-image-body:p1");
    let first!: (path: string) => void;
    upload.mockImplementationOnce(() => new Promise((resolve) => { first = resolve; }));
    await filesEvent(page, "form", "drop", [image("first.png"), image("second.png")]);
    expect(chat().attachments.map((item) => item.state)).toEqual(["uploading", "ready"]);
    expect(page.one<HTMLButtonElement>('button[type="submit"]').disabled).toBe(true);
    await act(async () => { first("/fake/first.png"); });
    await page.type(page.one("textarea"), "look here");
    socket.submit.mockImplementationOnce(async () => ({ ok: false, code: "refused", message: "fixture" }));
    await act(async () => { await chat().send(); });
    expect(socket.submit.mock.calls[0]?.[1]).toBe("@/fake/first.png @/fake/second.png look here");
    expect(chat().draft).toBe("look here"); expect(chat().attachments).toHaveLength(2);
    for (const provided of ["I approve (request)", "Please hold (request)", "[Project] Approve task"]) {
      await act(async () => { await chat().send(provided); });
      expect(socket.submit.mock.calls.at(-1)?.[1]).toBe(provided);
      expect(chat().attachments).toHaveLength(2); expect(chat().draft).toBe("look here");
    }
    await act(async () => { await chat().send(); });
    expect(chat().attachments).toHaveLength(0); expect(chat().draft).toBe("");
  });
  it("uploads to the original pane after switching and survives leaving Home", async () => {
    const { page, upload, chat, view, socket } = await mount("fake-image-switch:p1");
    let finish!: (path: string) => void;
    upload.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await filesEvent(page, "form", "drop", [image()]);
    await page.render(view("fake-image-switch:p2"));
    expect(chat().attachments).toHaveLength(0);
    await page.render(null);
    await act(async () => { finish("/fake/shot.png"); });
    await page.render(view("fake-image-switch:p1"));
    expect(upload.mock.calls[0]?.[0]).toBe("fake-image-switch:p1");
    expect(chat().attachments[0]?.state).toBe("ready"); expect(socket.submit).not.toHaveBeenCalled();
    await act(async () => { chat().removeFile(chat().attachments[0]!.id); });
  });
  it("keeps images and text when the combined message is too long or disconnected", async () => {
    const { page, chat, socket } = await mount("fake-image-limit:p1");
    await filesEvent(page, "form", "drop", [image()]);
    await act(async () => { chat().setDraft("a".repeat(MAX_COMPOSER_CHARS)); });
    await act(async () => { expect(await chat().send()).toBe(false); });
    expect(chat().draft).toHaveLength(MAX_COMPOSER_CHARS); expect(chat().attachments).toHaveLength(1);
    await act(async () => { chat().setDraft("keep"); socket.disconnect(); });
    await act(async () => { expect(await chat().send()).toBe(false); });
    expect(chat().draft).toBe("keep"); expect(chat().attachments).toHaveLength(1);
    expect(socket.submit).not.toHaveBeenCalled();
    await act(async () => { chat().removeFile(chat().attachments[0]!.id); chat().setDraft(""); });
  });
  it("shows the readable over-size error", async () => {
    const { page, upload, chat } = await mount("fake-image-size:p1");
    const error = new api.AttachmentTooLargeError("shot.png", 33 * 1024 * 1024);
    upload.mockRejectedValue(error);
    await filesEvent(page, "form", "drop", [image()]);
    expect(page.one(".home-attachment.is-failed").textContent).toContain(error.message);
    await act(async () => { chat().removeFile(chat().attachments[0]!.id); });
  });
});
