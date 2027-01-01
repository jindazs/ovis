import { afterEach, describe, expect, it, mock, spyOn, jest } from "bun:test";
import { act, createElement } from "react";
import type { KanbanDashboard, KanbanDashboardProject, KanbanUserAsk, KanbanTodo, KanbanFollowup } from "../../shared/kanban.ts";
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
async function mount(data = dashboard(), patch: Partial<HomeDashboardProps> = {}, appearance: Record<string, string> = {}) {
  page = openPage();
  page.window.localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", ...appearance }));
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
    const label = page.one('[data-ask-id="1"] .home-ask-content > .home-ask-top > .home-ask-heading');
    expect(label.textContent).toBe("Q#1Blocking");
    expect(label.querySelector(".home-ask-blocking svg")).not.toBeNull();
    expect(label.nextElementSibling!.className).toBe("home-ask-details");
    expect(label.parentElement!.nextElementSibling!.className).toBe("home-ask-question");
    expect(page.one("textarea").getAttribute("rows")).toBe("2");
    expect([...page.one(".home-ask-submit-actions").querySelectorAll("button")].map((item) => item.getAttribute("aria-label") ?? item.textContent)).toEqual(["Attach files", "Send", "Discuss"]);
    const toggle = page.one<HTMLButtonElement>('[data-ask-id="2"] button.home-ask-heading');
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
    expect(page.container.querySelector(".home-ask button:not(.home-ask-details)")).toBeNull();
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
    expect([...page.one(".home-ask-submit-actions").querySelectorAll("button")].map((item) => item.getAttribute("aria-label") ?? item.textContent)).toEqual(["Attach files", "Send", "Discuss", "Retry"]);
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
  it("answers a card-routed ask without a dispatcher or native send receipt", async () => {
    const item = ask(1, "question", { route: "card", card_id: "T54" });
    const answer = { text: "Proceed", option: null, request_id: "fixture", at: 123, source: "ui" as const };
    const send = spyOn(api, "answerKanbanAsk").mockResolvedValue({
      ask: { ...item, revision: 1, state: "answered", answer, routing: { phase: "pending", fallback_at: 120_123 } },
      dispatcher_pane_id: null,
    });
    const { page } = await mount(dashboard([project("Alpha", [item])]), { paneId: null });
    expect(page.one<HTMLFieldSetElement>("fieldset").disabled).toBe(false);
    await page.type(page.one("textarea"), "Proceed"); await click("Send");
    expect(send.mock.calls[0]![0]).toMatchObject({ id: 1, revision: 0, text: "Proceed" });
    expect(send.mock.calls[0]![0]).not.toHaveProperty("dispatcher_pane_id");
    expect(page.one(".home-ask-answered").textContent).toContain("Proceed");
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
    expect([...page.one(".home-project-filters").querySelectorAll("button")].map((item) => item.textContent)).toEqual(["All 1", "Waiting for answer 0", "In progress 1"]);
    expect(page.container.querySelector(".home-project-check, .home-todos, .home-followups")).toBeNull();
  });
  it("opens an ask's Markdown detail, option descriptions and recommendation from the ask and its card, and answers there", async () => {
    const item = ask(1, "question", { card_id: "card-1", options: ["Small steps", "All at once"], option_details: ["Ship the preview first.", null], recommended: "Small steps",
      detail: "## Plan\n\n**Check** it.\n\n<script>window.ran = true</script>\n\n<img src=x onerror=\"window.ran = true\">\n\n[bad](javascript:alert(1)) [worse](javascript:void0) [good](https://example.com)" });
    const data = dashboard([project("Alpha", [item, ask(2)])]);
    data.entries = [{ card: { id: "card-1", column: "active", title: "Rollout card", awaiting_approval: false }, state: "working", updated_at: 1 }] as never;
    data.projects[0]!.card_ids = ["card-1"];
    const send = spyOn(api, "answerKanbanAsk").mockResolvedValue(delivered(item));
    const { page } = await mount(data);
    expect(page.one('[data-ask-id="1"] .home-ask-details').classList.contains("has-detail")).toBe(true);
    expect(page.one('[data-ask-id="2"] .home-ask-details').classList.contains("has-detail")).toBe(false);
    // the inline ask keeps its compact form: the recommendation, but no description or Markdown
    expect(page.one('[data-ask-id="1"] .home-ask-recommended').textContent).toBe("Recommended");
    expect(page.container.querySelector(".home-ask-markdown")).toBeNull();
    expect(page.container.textContent).not.toContain("Ship the preview first.");

    await act(async () => { page.one<HTMLButtonElement>(".home-card-ask").click(); });
    const sheet = document.querySelector<HTMLDialogElement>("dialog.home-ask-detail")!;
    expect(sheet.querySelector(".modal-title")!.textContent).toBe("Q#1 · Question");
    expect(sheet.querySelector(".home-ask-meta")!.textContent).toContain("Rollout card");
    expect(sheet.querySelector(".home-ask-markdown .markdown-h2")!.textContent).toBe("Plan");
    expect(sheet.querySelector(".home-ask-markdown strong")!.textContent).toBe("Check");
    expect(sheet.querySelector("script, img[onerror], [onerror]")).toBeNull();
    expect((page.window as unknown as { ran?: boolean }).ran).toBeUndefined();
    const links = [...sheet.querySelectorAll<HTMLAnchorElement>(".home-ask-markdown a")];
    expect(links.some((link) => (link.getAttribute("href") ?? "").startsWith("javascript"))).toBe(false);
    expect(links.map((link) => link.textContent)).not.toContain("bad");
    const good = links.find((link) => link.textContent === "good")!;
    expect(good.getAttribute("target")).toBe("_blank");
    expect(good.getAttribute("rel")).toContain("noopener");
    const options = [...sheet.querySelectorAll(".home-ask-options .home-ask-option")];
    expect(options.map((option) => option.textContent)).toEqual(["Small stepsRecommendedShip the preview first.", "All at once"]);
    // the inline ask hands its controls to the sheet while it is open, so there is one draft
    expect(page.container.querySelector('[data-ask-id="1"] textarea')).toBeNull();
    await page.type(sheet.querySelector("textarea")!, "from the sheet");
    await act(async () => { button("Small steps", sheet).click(); });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: 1, option: "Small steps", text: "from the sheet" }));
    expect(sheet.textContent).toContain("Answered · waiting for action");
    await act(async () => { sheet.querySelector<HTMLButtonElement>(".modal-header .icon-button")!.click(); });
    expect(document.querySelector("dialog.home-ask-detail")).toBeNull();
  });
  it("attaches a file to an ask option and shows the saved file in its detail sheet", async () => {
    const item = ask(1, "question", { options: ["Approve the draft"] });
    const asset = { name: "draft.txt", size: 12, path: "/fixture/.ovis/attach-draft.txt" };
    const upload = spyOn(api, "uploadAskAttachment").mockResolvedValue("draft-ref");
    const send = spyOn(api, "answerKanbanAsk").mockResolvedValue(delivered({
      ...item, answer: { option: item.options[0]!, text: "", at: 1, source: "ui", request_id: "fixture", attachments: [asset] },
    }));
    const { page } = await mount(dashboard([project("Alpha", [item])]));
    await act(async () => { page.one<HTMLButtonElement>(".home-ask-details").click(); });
    const sheet = document.querySelector<HTMLDialogElement>("dialog.home-ask-detail")!;
    const input = sheet.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["test content"], asset.name, { type: "text/plain" });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => { input.dispatchEvent(new page.window.Event("change", { bubbles: true }) as unknown as Event); });
    expect(sheet.querySelector(".home-file-label")?.textContent).toBe("draft.txt12 B");
    expect(upload).not.toHaveBeenCalled();
    await act(async () => { button("Approve the draft", sheet).click(); });
    expect(upload).toHaveBeenCalledWith(1, file);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ option: "Approve the draft", attachment_refs: ["draft-ref"] }));
    expect(sheet.querySelector(".home-answer-files")?.textContent).toContain(asset.path);
  });

  it("opens an ask without detail in the same sheet", async () => {
    const { page } = await mount(dashboard([project("Alpha", [ask(1, "approval")])]));
    await act(async () => { page.one<HTMLButtonElement>(".home-ask-details").click(); });
    const sheet = document.querySelector<HTMLDialogElement>("dialog.home-ask-detail")!;
    expect(sheet.querySelector(".modal-title")!.textContent).toBe("Q#1 · Approval");
    expect(sheet.querySelector(".home-ask-markdown, .home-ask-recommended")).toBeNull();
    expect([...sheet.querySelectorAll(".home-ask-options button")].map((item) => item.textContent)).toEqual(["Approve", "Hold"]);
    expect(page.container.querySelector(".home-card-ask")).toBeNull();
  });
  it("shows a calm empty attention state", async () => {
    await mount({ ...dashboard([project("Alpha")]), attention: { count: 0, projects: [] } });
    expect(page!.one(".home-answers-bar").textContent).toBe("No answers needed");
  });
});

const todo = (id: number, patch: Partial<KanbanTodo> = {}): KanbanTodo => ({ id, project: "Alpha", text: `Instruction ${id}`, card_ids: [], state: "open", created_at: id, done_at: null, drop_reason: null, ...patch });
const followup = (id: number, due_date: string, patch: Partial<KanbanFollowup> = {}): KanbanFollowup => ({ id, project: "Alpha", text: `Follow-up ${id}`, due_date, card_id: null, state: "open", created_at: id, done_at: null, drop_reason: null, ...patch });

describe("Home checks, instructions and follow-ups", () => {
  it("counts flagged projects, filters them, shows every reason and preserves explicit attention", async () => {
    const data = dashboard([project("Working"), project("Check"), project("Other"), project("Ask", [ask(1)])]);
    data.entries = [{ card: { id: "work", column: "active", title: "Task" }, state: "working", updated_at: 1 }] as never;
    data.projects[0]!.card_ids = ["work"];
    data.projects[1]!.last_activity_at = null;
    Object.assign(data.projects[1]!.status!, { flags: ["stale_report", "todo_without_next", "answered_unhandled", "followup_due"], due_followup_count: 2 });
    data.projects[3]!.status!.flags = ["stale_report"];
    // Filter counts projects from flags, independently of the server attention/check totals.
    data.check = { count: 99, projects: [] };
    const { page } = await mount(data);
    expect(keys()).toEqual(["Ask", "Check", "Working", "Other"]);
    expect(page.container.querySelector(".home-idle")).toBeNull();
    expect(page.one(".home-answers-bar").textContent).toContain("Waiting for your answer: 17 · 1 projects");
    expect([...page.one(".home-project-filters").querySelectorAll("button")].map((item) => item.textContent)).toEqual(["All 4", "Waiting for answer 1", "Needs check 2", "In progress 1"]);
    const card = page.one('[data-project-key="Check"]');
    expect(card.classList.contains("has-check")).toBe(true);
    expect(card.querySelector(".home-check-badge")!.textContent).toBe("Needs check");
    expect(card.querySelector(".home-check-badge svg")).not.toBeNull();
    expect(card.querySelector(".home-check-reasons")!.textContent).toBe("No report in 24 hours · Instructions without a next step · Answered · waiting for action · 2 follow-ups due");
    const urgent = page.one('[data-project-key="Ask"]');
    expect(urgent.classList.contains("has-attention")).toBe(true);
    expect(urgent.classList.contains("has-check")).toBe(false);
    expect(urgent.querySelector(".home-check-badge")).not.toBeNull();
    await click("Needs check 2"); expect(keys()).toEqual(["Ask", "Check"]);
    expect(button("Needs check 2").getAttribute("aria-pressed")).toBe("true");
    await click("Waiting for answer 1"); expect(keys()).toEqual(["Ask"]);
  });
  it("shows a zero check filter for a new server and retains order while typing across new flags", async () => {
    const data = dashboard([project("Alpha", [ask(1)]), project("Beta"), project("Zulu")]);
    data.check = { count: 0, projects: [] };
    const { page, props, view } = await mount(data);
    expect(button("Needs check 0")).toBeDefined();
    await page.type(page.one("textarea"), "Draft stays");
    const changed = structuredClone(data);
    changed.projects[2]!.status!.flags = ["stale_report"];
    props.dashboard = changed; await page.render(view());
    expect(keys()).toEqual(["Alpha", "Beta", "Zulu"]);
    expect(page.one<HTMLTextAreaElement>("textarea").value).toBe("Draft stays");
    await act(async () => { button("All 3").focus(); });
    expect(keys()).toEqual(["Alpha", "Zulu", "Beta"]);
  });
  it("falls back to All if a later poll comes from a server without check fields", async () => {
    const data = dashboard([project("Alpha"), project("Beta")]);
    data.projects[0]!.status!.flags = ["stale_report"];
    const { page, props, view } = await mount(data);
    await click("Needs check 1"); expect(keys()).toEqual(["Alpha"]);
    props.dashboard = dashboard([project("Alpha"), project("Beta")]);
    await page.render(view());
    expect(keys()).toEqual(["Alpha", "Beta"]);
    expect(button("All 2").getAttribute("aria-pressed")).toBe("true");
    expect(page.container.textContent).not.toContain("Needs check");
  });
  it("previews the first open instruction and expands only open instructions with short linked card ids", async () => {
    const data = dashboard([project("Alpha")]);
    data.projects[0]!.status!.todos = [todo(1), todo(2, { card_ids: ["12345678-abcdef", "short"] }), todo(3, { state: "done", done_at: 100 }), todo(4, { state: "dropped", done_at: 100 })];
    const { page, props, view } = await mount(data);
    const section = page.one(".home-todos");
    expect(section.previousElementSibling!.className).toBe("home-project-next");
    expect(button("Open instructions 2").getAttribute("aria-expanded")).toBe("false");
    expect(page.one(".home-todo-preview").textContent).toBe("Instruction 1");
    expect(section.querySelector("ul")).toBeNull();
    await click("Open instructions 2");
    expect(button("Open instructions 2").getAttribute("aria-expanded")).toBe("true");
    expect([...section.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["T#1 Instruction 1", "T#2 Instruction 212345678short"]);
    expect([...section.querySelectorAll(".home-todo-card-id")].map((item) => [item.textContent, item.getAttribute("title")])).toEqual([["12345678", "12345678-abcdef"], ["short", "short"]]);
    expect(section.querySelectorAll("button")).toHaveLength(1);
    await click("Open instructions 2"); expect(page.one(".home-todo-preview").textContent).toBe("Instruction 1");
    props.dashboard = structuredClone(data); props.dashboard.projects[0]!.status!.todos = [todo(3, { state: "done", done_at: 100 })];
    await page.render(view()); expect(page.container.querySelector(".home-todos")).toBeNull();
  });
  it("shows three open follow-ups in date order, highlights due dates from generated time and expands the rest", async () => {
    const data = dashboard([project("Alpha")]);
    data.generated_at = new Date(2026, 11, 30, 0).getTime();
    data.projects[0]!.status!.followups = [followup(5, "2027-01-03"), followup(1, "2026-12-30"), followup(3, "2027-01-01"), followup(2, "2026-12-31"), followup(4, "2027-01-02"), followup(6, "2026-12-01", { state: "done", done_at: 100 }), followup(7, "2026-12-01", { state: "dropped", done_at: 100 })];
    const { page, props, view } = await mount(data);
    const section = page.one(".home-followups");
    expect([...section.querySelectorAll("time")].map((item) => item.textContent)).toEqual(["12/30", "12/31", "1/1"]);
    expect(section.querySelectorAll("li.is-due")).toHaveLength(1);
    expect(section.querySelector(".home-followup-due")!.textContent).toBe("Due");
    expect(section.querySelector("svg.lucide-alarm-clock")).not.toBeNull();
    expect(button("2 more follow-ups").getAttribute("aria-expanded")).toBe("false");
    await click("2 more follow-ups");
    expect(section.querySelectorAll("li")).toHaveLength(5);
    expect(button("Show fewer follow-ups").getAttribute("aria-expanded")).toBe("true");
    expect(section.textContent).not.toContain("Follow-up 6");
    expect(section.textContent).not.toContain("Follow-up 7");
    await click("Show fewer follow-ups"); expect(section.querySelectorAll("li")).toHaveLength(3);
    props.dashboard = { ...data, generated_at: new Date(2026, 11, 29, 23, 59, 59, 999).getTime() };
    await page.render(view()); expect(section.querySelectorAll("li.is-due")).toHaveLength(0);
  });
  it.each([390, 1280])("places usage before the adjacent answers bar and filters at width %i, even with alerts", async (width) => {
    const { page } = await mount(dashboard(), { error: "Reload failed" });
    page.window.innerWidth = width;
    const head = page.one(".home-pane-head"), bar = page.one(".home-answers-bar"), filters = page.one(".home-project-filters");
    expect(head.nextElementSibling).toBe(bar);
    expect(bar.nextElementSibling).toBe(filters);
    expect(filters.nextElementSibling!.getAttribute("role")).toBe("alert");
    expect(head.querySelector('button[aria-label="Refresh"]')).not.toBeNull();
  });
  it.each(["dark", "light"])("renders Japanese check reasons and due labels in the %s theme", async (theme) => {
    const data = dashboard([project("Alpha")]);
    data.generated_at = new Date(2026, 11, 30).getTime();
    Object.assign(data.projects[0]!.status!, { flags: ["stale_report", "todo_without_next", "answered_unhandled", "followup_due"], due_followup_count: 1, todos: [todo(1)], followups: [followup(1, "2026-12-30")] });
    const { page } = await mount(data, {}, { language: "ja", theme });
    expect(page.one(".home-check-badge").textContent).toBe("要確認");
    expect(page.one(".home-check-reasons").textContent).toBe("24時間報告なし · 指示あり・次の一手なし · 回答済み・対応待ち · 期限到来 1件");
    expect(button("要確認 1")).toBeDefined();
    expect(button("未完了の指示 1件")).toBeDefined();
    expect(page.one(".home-followup-due").textContent).toBe("期限");
    expect(page.window.document.documentElement.dataset.theme).toBe(theme);
  });
});

describe("Organization delegations on Home", () => {
  it("keeps all groups separate from project filters and renders names as plain text", async () => {
    const data = dashboard();
    const start = new Date("2026-12-30T09:15:00Z");
    const base = { message_id: 367, project: "<b>RawPrep</b>", assignee: "<b>Alice</b>", phase: "fallback",
      stage: "fallback", pane_id: "fake:p25", state: "running", run_state: "running", started_at: start.toISOString(), finished_at: null };
    data.organization = { status: "ok", checked_at: 1000, rows: [
      { ...base, group: "needs_check", liveness: "unconfirmed" },
      { ...base, message_id: 368, started_at: start.getTime(), group: "working", liveness: "confirmed" },
      { ...base, message_id: 369, started_at: null, group: "waiting", liveness: "waiting" },
      { ...base, message_id: 370, started_at: start.getTime() / 1000, group: "needs_check", liveness: "pane_missing" },
      { ...base, message_id: 372, started_at: null, group: "working", liveness: "unconfirmed" }, // older server
      { ...base, message_id: 371, started_at: "invalid", group: "needs_check", liveness: "herdr_unavailable" },
    ] };
    const { page } = await mount(data);
    const section = page.one(".home-organization");
    expect([...section.querySelectorAll("h3")].map((item) => item.textContent)).toEqual(["Working", "Preparing / waiting", "Needs check / stopped"]);
    expect(section.querySelector("b")).toBeNull();
    for (const text of ["#367 <b>RawPrep</b>", "<b>Alice</b>", "fallback", "fake:p25", "not confirmed live", "Pane missing", "Cannot check", "Last checked"])
      expect(section.textContent).toContain(text);
    const starts = section.querySelectorAll("li time");
    expect(starts).toHaveLength(3);
    for (const time of starts) {
      expect(time.getAttribute("datetime")).toBe(start.toISOString());
      expect(time.textContent).toBe(`Started ${start.toLocaleString("en")}`);
    }
    const groups = section.querySelectorAll("ul");
    expect(groups[0]!.querySelectorAll("li")).toHaveLength(1);
    expect(groups[0]!.textContent).toContain("#368");
    expect(groups[2]!.textContent).toContain("#367");
    expect(groups[2]!.textContent).toContain("#372");
    expect(groups[2]!.textContent).toContain("not confirmed live");
    expect(section.querySelectorAll(".is-live")).toHaveLength(1);
    expect(page.one(".home-answers-bar").textContent).toContain("17 · 1 projects");
    await click("In progress 0");
    expect(page.one(".home-organization").querySelectorAll("li")).toHaveLength(6);
  });

  it("distinguishes hidden, empty and unavailable sources including a first failed read", async () => {
    const data = dashboard([]);
    const { page, view } = await mount(data);
    expect(page.container.querySelector(".home-organization")).toBeNull();
    data.organization = { status: "unconfigured" };
    await page.render(view());
    expect(page.container.querySelector(".home-organization")).toBeNull();
    data.organization = { status: "ok", checked_at: 1000, rows: [] };
    await page.render(view());
    expect(page.one(".home-organization").textContent).toContain("No delegated work");
    for (const last_ok_at of [null, 1000]) {
      data.organization = { status: "unavailable", reason: "busy", last_ok_at };
      await page.render(view());
      const section = page.one(".home-organization");
      expect(section.textContent).toContain("Cannot check");
      expect(section.textContent).not.toContain("No delegated work");
      expect(section.querySelector("time")?.getAttribute("datetime") ?? null).toBe(last_ok_at === null ? null : new Date(last_ok_at).toISOString());
    }
  });
});
