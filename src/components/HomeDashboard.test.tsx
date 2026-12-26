import { afterEach, describe, expect, it, mock, spyOn, jest } from "bun:test";
import { act, createElement } from "react";
import type { KanbanDashboard, KanbanDashboardProject, KanbanUserAsk } from "../../shared/kanban.ts";
import * as api from "../lib/api.ts";
import * as usage from "../lib/usage.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { HomeDashboard, type HomeDashboardProps } from "./HomeDashboard.tsx";

const ask = (id: number, kind: KanbanUserAsk["kind"] = "question", patch: Partial<KanbanUserAsk> = {}): KanbanUserAsk => ({ id, project: "Alpha", revision: 0, kind, text: `Question ${id}`, options: [], card_id: null, blocking: false, state: "open", answer: null, created_at: id, resolved_at: null, cancel_reason: null, ...patch });
const project = (name: string, asks: KanbanUserAsk[] = []): KanbanDashboardProject => ({ key: name, name, card_ids: [], request: { summary: "Fallback goal", updated_at: 100 }, recent_closed: [], parked: [], last_activity_at: 100, status: { goal: "Goal", report: "Latest report", next: "Next step", reported_at: 100, asks, attention_count: asks.filter((ask) => ask.state === "open").length, answered_unhandled: asks.some((ask) => ask.state === "answered") } } as unknown as KanbanDashboardProject);
const dashboard = (projects = [project("Alpha", [ask(1)])]): KanbanDashboard => ({ projects, entries: [], generated_at: 1000, attention: { count: 17, projects: [{ project: "Alpha", count: 17 }] }, dispatcher: { state: "detected", pane_id: "fake:p1", candidates: [] }, client_local: true, config_error: null } as unknown as KanbanDashboard);
const delivered = (item: KanbanUserAsk) => ({ ask: { ...item, revision: item.revision + 1, state: "answered" as const }, send: { ok: true as const, state: "queued" as const, duplicate: false, pane_id: "fake:p1", request_id: "fixture" }, dispatcher_pane_id: "fake:p1" });
let page: Page | undefined;
afterEach(async () => { jest.useRealTimers(); await page?.close(); page = undefined; mock.restore(); });
async function mount(data = dashboard(), patch: Partial<HomeDashboardProps> = {}) {
  page = openPage();
  spyOn(usage, "useUsage").mockReturnValue({ report: null, loading: false, refresh() {} });
  const props: HomeDashboardProps = { dashboard: data, error: null, sending: false, canSend: true, paneId: "fake:p1", onProject() {}, onCard() {}, onParked() {}, onSend: async () => true, onReload: mock(() => {}), ...patch };
  const view = () => createElement(SettingsProvider, { children: createElement(HomeDashboard, props) });
  await page.render(view());
  return { page, props, view };
}
const button = (text: string, scope: ParentNode = page!.container) => [...scope.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === text)!;
const click = async (text: string, scope?: ParentNode) => { await act(async () => { button(text, scope).click(); }); };
const keys = () => [...page!.container.querySelectorAll<HTMLElement>("article")].map((element) => element.dataset.projectKey);

describe("Home project cards and answers", () => {
  it("uses server attention counts and cycles Next through asks with wrap, expanding secondary asks", async () => {
    const { page } = await mount(dashboard([project("Alpha", [ask(1), ask(2)]), project("Beta", [ask(3, "action", { project: "Beta" })])]));
    expect(page.one(".home-answers-bar").textContent).toContain("Waiting for your answer: 17 · 1 projects");
    expect(page.one(".home-attention-dot").getAttribute("aria-hidden")).toBe("true");
    // Run animation frames immediately; assertions concern target selection, not elapsed animation time.
    spyOn(page.window, "requestAnimationFrame").mockImplementation((callback) => { callback(0); return 0 as never; });
    for (const id of [1, 2, 3, 1]) {
      await click("Next →");
      expect((page.window.document.activeElement as unknown as HTMLElement).dataset.askId).toBe(String(id));
    }
    await click("Alpha · 17");
    expect((page.window.document.activeElement as unknown as HTMLElement).dataset.projectKey).toBe("Alpha");
    expect(page.container.querySelector('[data-ask-id="2"] textarea')).not.toBeNull();
  });
  it("keeps compact ask labels, blocking indicators and expandable chevrons together", async () => {
    const { page } = await mount(dashboard([project("Alpha", [ask(1, "question", { blocking: true }), ask(2)])]));
    const label = page.one('[data-ask-id="1"] .home-ask-content > .home-ask-heading');
    expect(label.textContent).toBe("Q#1Blocking");
    expect(label.querySelector(".home-ask-blocking svg")).not.toBeNull();
    expect(label.nextElementSibling!.className).toBe("home-ask-question");
    expect(page.one("textarea").getAttribute("rows")).toBe("2");
    expect([...page.one(".home-ask-submit-actions").querySelectorAll("button")].map((item) => item.textContent)).toEqual(["Send", "Discuss"]);
    const toggle = page.one<HTMLButtonElement>('[data-ask-id="2"] button');
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.querySelector("svg.lucide-chevron-right")).not.toBeNull();
    expect(toggle.querySelector(".home-ask-preview")!.textContent).toBe("Question 2");
    await act(async () => { toggle.focus(); toggle.click(); });
    expect(page.window.document.activeElement).toBe(toggle as never);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.querySelector("svg.lucide-chevron-down")).not.toBeNull();
    await page.type(page.one('[data-ask-id="2"] textarea'), "Keep this comment");
    await act(async () => { toggle.click(); }); expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => { toggle.click(); });
    expect(page.one<HTMLTextAreaElement>('[data-ask-id="2"] textarea').value).toBe("Keep this comment");
  });
  it("shows the supplied option and comment alongside the answered state", async () => {
    const item = ask(1, "question", { state: "answered", answer: { option: "Small steps", text: "Start with the preview", at: 1, request_id: "fixture", source: "ui" } });
    const { page } = await mount(dashboard([project("Alpha", [item])]));
    expect(page.one(".home-ask-answered").textContent).toBe("Answered · waiting for actionSmall steps — Start with the preview");
    expect(page.one(".home-ask-answer").getAttribute("title")).toBe("Small steps — Start with the preview");
    expect(page.container.querySelector(".home-ask button")).toBeNull();
  });
  it("filters by server waiting counts and existing in-progress marks", async () => {
    const data = dashboard([project("Alpha", [ask(1)]), project("Beta"), project("Other")]);
    data.entries = [{ card: { id: "work", column: "active", title: "Working task", awaiting_approval: false }, state: "working", updated_at: 100 }] as never;
    data.projects[1]!.card_ids = ["work"];
    await mount(data);
    expect(keys()).toEqual(["Alpha", "Beta", "Other"]);
    await click("Waiting for answer 1"); expect(keys()).toEqual(["Alpha"]);
    expect(button("Waiting for answer 1").getAttribute("aria-pressed")).toBe("true");
    await click("In progress 1"); expect(keys()).toEqual(["Beta"]);
    await click("All 3"); expect(keys()).toEqual(["Alpha", "Beta", "Other"]);
  });
  it("freezes project order while typing across polls and releases on outside focus", async () => {
    const data = dashboard([project("Alpha", [ask(1)]), project("Beta", [ask(2, "question", { project: "Beta" })])]);
    const { page, props, view } = await mount(data);
    await act(async () => { page.one<HTMLTextAreaElement>('[data-ask-id="1"] textarea').focus(); });
    await page.type(page.one('[data-ask-id="1"] textarea'), "draft");
    props.dashboard = { ...data, projects: [data.projects[0]!, project("Beta", [ask(2, "question", { blocking: true, project: "Beta" })])] };
    await page.render(view()); expect(keys()).toEqual(["Alpha", "Beta"]);
    expect(page.one<HTMLTextAreaElement>('[data-ask-id="1"] textarea').value).toBe("draft");
    await act(async () => { button("All 2").focus(); }); expect(keys()).toEqual(["Beta", "Alpha"]);
  });
  it("expires frozen order after five seconds and transfers the freeze to another card", async () => {
    const data = dashboard([project("Alpha", [ask(1)]), project("Beta", [ask(2)])]);
    const { page, props, view } = await mount(data);
    jest.useFakeTimers();
    await page.type(page.one('[data-ask-id="1"] textarea'), "draft");
    props.dashboard = { ...data, projects: [data.projects[0]!, project("Beta", [ask(2, "question", { blocking: true })])] };
    await page.render(view()); expect(keys()).toEqual(["Alpha", "Beta"]);
    await act(async () => { jest.advanceTimersByTime(4999); }); expect(keys()).toEqual(["Alpha", "Beta"]);
    await page.type(page.one('[data-ask-id="1"] textarea'), "last edit");
    await act(async () => { jest.advanceTimersByTime(4999); }); expect(keys()).toEqual(["Alpha", "Beta"]);
    await act(async () => { jest.advanceTimersByTime(1); }); expect(keys()).toEqual(["Beta", "Alpha"]);
    await page.type(page.one('[data-ask-id="1"] textarea'), "more");
    props.dashboard = data; await page.render(view()); expect(keys()).toEqual(["Beta", "Alpha"]);
    await act(async () => { page.one('[data-project-key="Beta"]').dispatchEvent(new page.window.Event("pointerdown", { bubbles: true }) as unknown as Event); });
    expect(keys()).toEqual(["Beta", "Alpha"]);
    await act(async () => { jest.advanceTimersByTime(4999); }); expect(keys()).toEqual(["Beta", "Alpha"]);
    await act(async () => { page.one<HTMLTextAreaElement>('[data-ask-id="2"] textarea').focus(); });
    expect(keys()).toEqual(["Beta", "Alpha"]);
    await act(async () => { button("All 2").focus(); }); expect(keys()).toEqual(["Alpha", "Beta"]);
  });
  it.each(["question", "approval", "action"] as const)("sends %s answers directly and shows answered without controls", async (kind) => {
    const item = ask(1, kind, { options: kind === "question" ? ["Option A"] : [] });
    const send = spyOn(api, "answerKanbanAsk").mockResolvedValue(delivered(item));
    const { page, props } = await mount(dashboard([project("Alpha", [item])]));
    await page.type(page.one("textarea"), "my comment");
    await click(kind === "question" ? "Option A" : kind === "approval" ? "Approve" : "Done");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: 1, revision: 0, locale: "en", dispatcher_pane_id: "fake:p1", request_id: expect.any(String), ...(kind === "question" ? { option: "Option A", text: "my comment" } : { text: `${kind === "approval" ? "Approve" : "Done"} — my comment` }) }));
    expect(page.container.textContent).toContain("Answered · waiting for action");
    expect(page.container.querySelector("textarea")).toBeNull();
    expect(props.onReload).toHaveBeenCalledTimes(1);
  });
  it("offers hold/action alternatives, matching fixed options, and free text alone", async () => {
    const item = ask(1, "approval", { options: ["Hold"] });
    const send = spyOn(api, "answerKanbanAsk").mockResolvedValue(delivered(item));
    const { page } = await mount(dashboard([project("Alpha", [item, ask(2, "action")])]));
    await click("Hold"); expect(send.mock.calls[0]![0]).toMatchObject({ option: "Hold" });
    expect(send.mock.calls[0]![0].text).toBeUndefined();
    await page.type(page.one("textarea"), "Free text");
    expect(button("Can't now")).toBeDefined();
    await click("Send"); expect(send.mock.calls[1]![0]).toMatchObject({ id: 2, text: "Free text" });
  });
  it("keeps draft and identical request on manual retry, with no automatic resend", async () => {
    const item = ask(1);
    const send = spyOn(api, "answerKanbanAsk").mockRejectedValueOnce(new Error("offline")).mockResolvedValue(delivered(item));
    const { page, view } = await mount();
    await page.type(page.one("textarea"), "Keep draft"); await click("Send");
    const original = send.mock.calls[0]![0];
    expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("Keep draft");
    expect(page.one('[role="alert"]').textContent).toContain("Your draft is kept");
    expect([...page.one(".home-ask-submit-actions").querySelectorAll("button")].map((item) => item.textContent)).toEqual(["Send", "Discuss", "Retry"]);
    await page.render(view()); expect(send).toHaveBeenCalledTimes(1);
    await click("Retry"); expect(send.mock.calls[1]![0]).toEqual(original);
  });
  it("treats an unchanged open ask receipt as failure and accepts duplicate replay", async () => {
    const item = ask(1);
    const send = spyOn(api, "answerKanbanAsk").mockResolvedValueOnce({ ask: item, send: { ok: false } as never, dispatcher_pane_id: "fake:p1" }).mockResolvedValue({ ...delivered(item), send: undefined, duplicate: true });
    const { page } = await mount();
    await page.type(page.one("textarea"), "Keep draft"); await click("Send");
    expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("Keep draft");
    await click("Retry"); expect(send).toHaveBeenCalledTimes(2);
    expect(page.container.textContent).toContain("Answered · waiting for action");
  });
  it("redraws a stale ask and retains it through older polls until server catches up", async () => {
    const current = ask(1, "question", { revision: 2, text: "Updated question", options: ["New option"] });
    spyOn(api, "answerKanbanAsk").mockRejectedValue(new api.KanbanAskAnswerError(409, "stale", "stale_ask", current));
    const { page, props, view } = await mount();
    await page.type(page.one("textarea"), "Keep comment"); await click("Send");
    expect(page.container.textContent).toContain("This question was updated");
    expect(button("New option")).toBeDefined(); expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("Keep comment");
    props.dashboard = dashboard(); await page.render(view()); expect(button("New option")).toBeDefined();
    props.dashboard = dashboard([project("Alpha", [{ ...current, revision: 3, text: "Even newer question" }])]); await page.render(view());
    expect(page.container.textContent).toContain("Even newer question"); expect(page.container.textContent).not.toContain("Updated question");
  });
  it("shows a stale question that was already resolved with no answer controls", async () => {
    const current = ask(1, "question", { revision: 1, state: "resolved" });
    spyOn(api, "answerKanbanAsk").mockRejectedValue(new api.KanbanAskAnswerError(409, "stale", "stale_ask", current));
    const { page } = await mount();
    await page.type(page.one("textarea"), "Answer"); await click("Send");
    expect(page.container.textContent).toContain("This question was updated");
    expect(page.container.textContent).toContain("Resolved");
    expect(page.container.querySelector("textarea")).toBeNull();
  });
  it("disables during sending, handles ambiguous dispatcher and missing dispatcher hints", async () => {
    let finish!: (value: api.KanbanAskAnswerResult) => void;
    const send = spyOn(api, "answerKanbanAsk").mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const choose = mock(() => {});
    const { page, props, view } = await mount(dashboard(), { onChooseDispatcher: choose });
    await page.type(page.one("textarea"), "Answer"); await click("Send");
    expect(page.one<HTMLFieldSetElement>("fieldset").disabled).toBe(true);
    await act(async () => { finish(delivered(ask(1))); });
    props.dashboard = dashboard([project("Beta", [ask(5)])]); await page.render(view());
    send.mockRejectedValue(new api.ApiError("fixture", 409, "ambiguous", "dispatcher_ambiguous"));
    await page.type(page.one("textarea"), "Answer"); await click("Send");
    expect(page.container.textContent).toContain("Choose a dispatcher");
    await click("Choose a dispatcher"); expect(choose).toHaveBeenCalled();
    props.paneId = null; await page.render(view()); expect(page.one<HTMLFieldSetElement>("fieldset").disabled).toBe(true);
  });
  it("keeps approval callbacks, Discuss, collapsed parked/recent sections and old-server fallback", async () => {
    const data = dashboard();
    data.projects[0]!.parked = [{ id: "parked", title: "Idea", short_title: "Idea", created_at: 1, updated_at: 1 }];
    data.projects[0]!.recent_closed = [{ id: "closed", title: "Shipped", closed_at: 1 }];
    data.entries = [{ card: { id: "legacy", column: "active", title: "Legacy approval", awaiting_approval: true, approval_revision: 0, approval_decision: null }, state: "review", updated_at: 1 }] as never;
    data.projects[0]!.card_ids = ["legacy"];
    const discuss = mock(() => {}), approve = mock(async () => true);
    const { page, props, view } = await mount(data, { onDiscuss: discuss, onSend: approve });
    await click("Discuss"); expect(discuss).toHaveBeenCalledWith(ask(1));
    await click("Approve"); expect(approve).toHaveBeenCalledWith("[Alpha] Approve Legacy approval", data.entries[0], "approve");
    expect(page.one<HTMLDetailsElement>(".home-parked").open).toBe(false);
    expect(page.one<HTMLDetailsElement>(".home-recent").open).toBe(false);
    props.dashboard = { ...data, attention: undefined, projects: data.projects.map(({ status, ...legacy }) => legacy) }; await page.render(view());
    expect(page.container.querySelector(".home-answers-bar")).toBeNull();
    expect(page.one(".home-request").textContent).toBe("Fallback goal");
    expect(page.one("article").textContent).toContain("Legacy approval");
  });
  it("shows a calm empty attention state", async () => {
    await mount({ ...dashboard([project("Alpha")]), attention: { count: 0, projects: [] } });
    expect(page!.one(".home-answers-bar").textContent).toBe("No answers needed");
  });
});
