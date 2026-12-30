import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileAttachment } from "../shared/attachments.ts";
import type { KanbanUserAsk } from "../shared/kanban.ts";
import type { PaneSendRequest, PaneSendResponse, SessionSnapshot } from "../shared/protocol.ts";
import { accountRouteAction, accountReadAllowed } from "./account/account-row-rights.ts";
import { DISPATCH_READS, dispatchMutationRegistered } from "./dispatch-routes.ts";
import { ANSWER_DELIVERY_GRACE_MS, fallbackCardAnswers } from "./kanban-card-answers.ts";
import { handleKanbanRequest, KanbanStore, type KanbanDeps } from "./kanban.ts";
import type { KanbanDeliveryOptions } from "./kanban-delivery.ts";
import { PendingInputError } from "./pending-input.ts";

// Only fake snapshots/sends and disposable state: no herdr session or real user data.
const roots: string[] = [];
let previousPasteDir: string | undefined;
beforeEach(() => {
  previousPasteDir = process.env["OVIS_PASTE_DIR"];
  delete process.env["OVIS_PASTE_DIR"];
});
afterEach(() => {
  if (previousPasteDir !== undefined) process.env["OVIS_PASTE_DIR"] = previousPasteDir;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const base = "/api/kanban";
const createPath = `${base}/projects/Project%20%E6%97%A5%E6%9C%AC%E8%AA%9E/asks`;
const statusPath = createPath.replace(/asks$/, "status");
const answerPath = `${base}/asks/answer`;
const resolvePath = `${base}/asks/resolve`;
const cancelPath = `${base}/asks/cancel`;
const readPath = `${base}/project-status`;
const routingPath = (action: string) => `${base}/asks/${action}`;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ovis-ask-contract-")); roots.push(root);
  const store = new KanbanStore(root, () => 100);
  const ask = store.createAsk("Project 日本語", { kind: "question", text: "Choose?", options: ["Yes", "No"] });
  const panes = [{ pane_id: "fake:dispatcher", workspace_id: "fake", cwd: root, agent: "claude", agent_status: "idle" }];
  const snapshot = { workspaces: [{ workspace_id: "project", label: "Project 日本語", worktree: { repo_root: root, repo_name: "repo", is_linked_worktree: false } }], panes } as unknown as SessionSnapshot;
  const config = (value: unknown) => writeFileSync(join(root, "projects.json"), JSON.stringify(value));
  config({ dispatch_config: join(root, ".dispatch", "config.json"), dispatcher: { pane_id: panes[0]!.pane_id }, projects: { "Project 日本語": { path: root } } });
  const deps = { sessionSnapshot: async () => snapshot, now: () => 123, git: mock(() => { throw new Error("asks must not read git"); }) } as unknown as KanbanDeps;
  const send = mock<NonNullable<KanbanDeliveryOptions["sendPane"]>>(async (request) => ({ ok: true, request_id: request.request_id, pane_id: request.pane_id, state: "queued", duplicate: false }));
  const peek = mock<(paneId: string, requestId: string) => Promise<PaneSendResponse> | undefined>(() => undefined);
  const options = { stateDir: root, sendPane: send, peekPaneSend: peek };
  const request = async (path: string, method: string, body?: unknown, selected = store) => (await handleKanbanRequest(new Request(`http://localhost${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), path, selected, deps, { timeout() {} }, options))!;
  const post = (body: Record<string, unknown>, path = answerPath, selected = store) => request(path, "POST", body, selected);
  const body = { id: ask.id, revision: 0, request_id: "one", option: "Yes", text: " Comment " };
  async function attach(id: number, name: string) {
    const path = routingPath("attachment");
    const request = new Request(`http://localhost${path}?id=${id}`, { method: "POST",
      headers: { "x-ovis-filename": encodeURIComponent(name) }, body: "test file",
    });
    const response = (await handleKanbanRequest(request, path, store, deps, { timeout() {} }, options))!;
    expect(response.status).toBe(201);
    return await response.json() as { ref: string; attachment: FileAttachment };
  }
  return { attach, root, store, ask, panes, deps, send, peek, options, request, post, body, config };
}
const code = async (response: Response) => (await response.json() as { error: { code: string } }).error.code;

describe("project asks API with fake dependencies", () => {
  it("creates, reports, clears, resolves and cancels with persisted results and idempotent final states", async () => {
    const f = fixture();
    const made = await f.post({ kind: "action", text: "  Help\nplease  ", blocking: true }, createPath);
    expect(made.status).toBe(201);
    const { ask } = await made.json() as { ask: KanbanUserAsk };
    expect(ask).toMatchObject({ project: "Project 日本語", revision: 0, state: "open", text: "Help\nplease", options: [], card_id: null, blocking: true });
    const put = await f.request(statusPath, "PUT", { goal: " Goal ", report: "First\nSecond", next: "Next" });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ project: "Project 日本語", status: { goal: "Goal", report: "First\nSecond", next: "Next", reported_at: 100 } });
    expect(await (await f.request(statusPath, "PUT", { goal: "", next: null })).json()).toMatchObject({ status: { goal: null, next: null, report: "First\nSecond" } });
    const resolved = await f.post({ id: ask.id, answer_text: " Done " }, resolvePath);
    expect(resolved.status).toBe(200);
    const resolvedBody = await resolved.json();
    expect(resolvedBody).toMatchObject({ ask: { state: "resolved", revision: 1, answer: { source: "kd", text: "Done", option: null, request_id: null } } });
    expect(await (await f.post({ id: ask.id }, resolvePath)).json()).toEqual(resolvedBody);
    expect(await code(await f.post({ id: ask.id }, cancelPath))).toBe("ask_resolved");
    const cancelled = await f.post({ id: f.ask.id, reason: " Obsolete " }, cancelPath);
    const cancelledBody = await cancelled.json();
    expect(cancelledBody).toMatchObject({ ask: { state: "cancelled", cancel_reason: "Obsolete", revision: 1 } });
    expect(await (await f.post({ id: f.ask.id }, cancelPath)).json()).toEqual(cancelledBody);
    expect(await code(await f.post({ id: f.ask.id }, resolvePath))).toBe("ask_cancelled");
    expect(new KanbanStore(f.root).projectStatus()).toEqual(f.store.projectStatus());
  });

  it("returns status records and deduplicated attention without git or services", async () => {
    const f = fixture();
    const card = f.store.add("Approval", "", "project");
    f.store.change(card.id, { awaiting_approval: true });
    f.store.createAsk("Project 日本語", { kind: "approval", text: "Approve?", card_id: card.id });
    f.store.createAsk("Unknown", { kind: "action", text: "Help" });
    const res = await f.request(readPath, "GET");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ project_status: Object.fromEntries(Object.entries(f.store.projectStatus()).map(([key, status]) => [key, { ...status, flags: [] }])), check: { count: 0, projects: [] }, attention: { count: 3, projects: [{ project: "Project 日本語", count: 2 }, { project: "Unknown", count: 1 }] } });
    f.store.answerAsk(f.ask.id, 0, { text: "", option: "Yes", at: 123, source: "ui", request_id: "record" });
    expect(await (await f.request(readPath, "GET")).json()).toMatchObject({ attention: { count: 2 } });
    expect(f.deps.git).not.toHaveBeenCalled();
  });

  it("validates attachment references and routes and persists attached answers", async () => {
    const f = fixture();
    const { ref, attachment } = await f.attach(f.ask.id, "source.csv");
    const other = f.store.createAsk(f.ask.project, { kind: "question", text: "Other?" });
    const wrongAsk = await f.post({ ...f.body, id: other.id, option: undefined, attachment_refs: [ref] });
    expect(await code(wrongAsk)).toBe("invalid_attachment_refs");
    for (const refs of [[attachment.path], [ref, ref], Array.from({ length: 11 }, (_, i) => String(i))]) {
      expect(await code(await f.post({ ...f.body, attachment_refs: refs }))).toBe("invalid_attachment_refs");
    }
    expect(f.send).not.toHaveBeenCalled();
    const response = await f.post({ ...f.body, attachment_refs: [ref] });
    expect(await response.json()).toMatchObject({ ask: { state: "answered", answer: { attachments: [attachment] } } });
    expect(f.send.mock.calls[0]?.[0].text).toBe(`[${f.ask.project}] Q#${f.ask.id}: Yes — Comment [ask:${f.ask.id}]\n@${attachment.path}`);
    expect(new KanbanStore(f.root).getAsk(f.ask.id)?.answer?.attachments).toEqual([attachment]);
  });

  it("records a successful send once, peeks replay receipts, and survives resolution and restart without resending", async () => {
    const f = fixture();
    const result = await f.post(f.body);
    expect(result.status).toBe(200);
    const first = await result.json() as { send: PaneSendResponse };
    expect(first).toMatchObject({ ask: { state: "answered", revision: 2, answer: { text: "Comment", option: "Yes", at: 123, source: "ui", request_id: "one" } } });
    expect(f.send).toHaveBeenCalledWith({ pane_id: "fake:dispatcher", request_id: `kanban-ask:${f.ask.id}:one`, delivery: "queue", agent_only: true, ask_answer: true, beforeWrite: expect.any(Function), text: `[Project 日本語] Q#${f.ask.id}: Yes — Comment [ask:${f.ask.id}]` });
    Object.assign(f.options, { peekPaneSend: async (paneId: string, requestId: string) => {
      expect(paneId).toBe("fake:dispatcher"); expect(requestId).toBe(`kanban-ask:${f.ask.id}:one`);
      return { ...first.send, duplicate: true };
    } });
    f.deps.sessionSnapshot = async () => { throw new Error("replays must not discover the dispatcher"); };
    expect(await (await f.post(f.body)).json()).toMatchObject({ duplicate: true, send: { duplicate: true }, ask: { revision: 2 } });
    f.store.resolveAsk(f.ask.id);
    expect(await (await f.post(f.body)).json()).toMatchObject({ duplicate: true, ask: { state: "resolved", revision: 3 } });
    expect(await (await f.post(f.body, answerPath, new KanbanStore(f.root))).json()).toMatchObject({ duplicate: true, dispatcher_pane_id: "fake:dispatcher", ask: { state: "resolved" } });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each(["sent", "queued", "held"] as const)("accepts %s and supports text-only and option-only messages", async (state) => {
    const f = fixture();
    f.send.mockImplementation(async (request) => ({ ok: true, state, duplicate: false, pane_id: request.pane_id, request_id: request.request_id }));
    expect(await (await f.post({ ...f.body, text: undefined })).json()).toMatchObject({ ask: { state: "answered", answer: { text: "", option: "Yes" } } });
    expect(f.send.mock.calls[0]![0].text).toBe(`[Project 日本語] Q#${f.ask.id}: Yes [ask:${f.ask.id}]`);
    const other = f.store.createAsk("Other", { kind: "question", text: "Free text" });
    await f.post({ id: other.id, revision: 0, request_id: "one", text: "Only text" });
    expect(f.send.mock.calls[1]![0].text).toBe(`[Other] Q#${other.id}: Only text [ask:${other.id}]`);
    expect(f.send.mock.calls[1]![0].request_id).not.toBe(f.send.mock.calls[0]![0].request_id);
  });

  it("rejects stale revisions and already answered requests with the current ask", async () => {
    const f = fixture();
    const stale = await f.post({ ...f.body, revision: 10 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "stale_ask" }, ask: f.ask });
    expect(f.send).not.toHaveBeenCalled();
    await f.post(f.body);
    const answered = await f.post({ ...f.body, request_id: "different" });
    expect(answered.status).toBe(409);
    expect(await answered.json()).toMatchObject({ error: { code: "stale_ask" }, ask: { state: "answered", revision: 2 } });
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it("rechecks state after discovery and keeps a concurrent dispatcher resolution", async () => {
    const f = fixture();
    const snapshot = await f.deps.sessionSnapshot();
    f.deps.sessionSnapshot = async () => { f.store.cancelAsk(f.ask.id); return snapshot; };
    expect(await (await f.post(f.body)).json()).toMatchObject({ error: { code: "stale_ask" }, ask: { state: "cancelled" } });
    expect(f.send).not.toHaveBeenCalled();
    const other = f.store.createAsk("Other", { kind: "action", text: "Help" });
    f.deps.sessionSnapshot = async () => snapshot;
    f.send.mockImplementation(async (request) => { f.store.resolveAsk(other.id); return { ok: true, state: "sent", duplicate: false, pane_id: request.pane_id, request_id: request.request_id }; });
    const raced = await f.post({ id: other.id, revision: 0, request_id: "race", text: "Comment" });
    expect(raced.status).toBe(200);
    expect(await raced.json()).toMatchObject({ ask: { state: "resolved", answer: { text: "Comment" } } });
  });

  it("shares concurrent identical answers and rejects another request while in flight", async () => {
    const f = fixture();
    let release!: () => void;
    let started!: () => void;
    const sending = new Promise<void>((resolve) => { started = resolve; });
    f.send.mockImplementation(async (request) => { await new Promise<void>((resolve) => { release = resolve; started(); }); return { ok: true, state: "sent", duplicate: false, pane_id: request.pane_id, request_id: request.request_id }; });
    const first = f.post(f.body), same = f.post(f.body);
    await sending;
    expect(await code(await f.post({ ...f.body, request_id: "other" }))).toBe("ask_in_flight");
    release();
    expect(await (await first).json()).toEqual(await (await same).json());
    expect(f.send).toHaveBeenCalledTimes(1);
  });

  it.each(["refused", "uncertain"] as const)("keeps a durable answer and reports a %s native send", async (state) => {
    const f = fixture();
    f.send.mockImplementation(async (request) => ({ ok: false, state, duplicate: false, pane_id: request.pane_id, request_id: request.request_id }));
    expect(await (await f.post(f.body)).json()).toMatchObject({ ask: { state: "answered" }, send: { state: "queued" } });
    const restarted = new KanbanStore(f.root);
    expect(restarted.getAsk(f.ask.id)).toMatchObject({ answer: { text: "Comment" }, routing: { phase: state === "refused" ? "pending" : "fallback_started" } });
    await fallbackCardAnswers(restarted, f.deps, f.options);
    expect(f.send).toHaveBeenCalledTimes(state === "refused" ? 2 : 1);
  });

  it("retries after queue capacity is exhausted", async () => {
    const f = fixture();
    f.send.mockRejectedValueOnce(new PendingInputError("pending_limit", "fixture"));
    expect(await (await f.post(f.body)).json()).toMatchObject({ ask: { state: "answered", routing: { phase: "pending" } } });
    await fallbackCardAnswers(new KanbanStore(f.root), f.deps, f.options);
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("recovers a queued dispatcher answer after restart, write started=%s", async (writeStarted) => {
    const f = fixture();
    f.send.mockImplementationOnce(async ({ request_id, pane_id, beforeWrite }) => {
      if (writeStarted) beforeWrite?.();
      return { ok: true, state: "queued", request_id, pane_id, duplicate: false };
    });
    const { ref, attachment } = await f.attach(f.ask.id, "restart.pdf");
    await f.post({ ...f.body, attachment_refs: [ref] });
    const restarted = new KanbanStore(f.root);
    expect(restarted.getAsk(f.ask.id)).toMatchObject({ routing: { pane_id: "fake:dispatcher", write_started: writeStarted } });
    if (writeStarted) f.deps.now = () => 123 + ANSWER_DELIVERY_GRACE_MS;
    await fallbackCardAnswers(restarted, f.deps, f.options);
    expect(f.send).toHaveBeenCalledTimes(writeStarted ? 1 : 2);
    if (!writeStarted) expect(f.send.mock.calls[1]![0]).toMatchObject({
      pane_id: "fake:dispatcher", text: `[${f.ask.project}] Q#${f.ask.id}: Yes — Comment [ask:${f.ask.id}]\n@${attachment.path}`,
    });
    const status = await (await f.request(readPath, "GET", undefined, restarted)).json();
    expect(status.project_status[f.ask.project].flags).toContain("answered_unhandled");
  });

  it("requires a choice for ambiguous dispatchers and rejects missing, none and mismatched dispatchers", async () => {
    const f = fixture();
    expect(await code(await f.post({ ...f.body, dispatcher_pane_id: "wrong" }))).toBe("dispatcher_mismatch");
    f.panes.splice(0);
    expect(await code(await f.post(f.body))).toBe("dispatcher_not_found");
    f.config({ projects: {} });
    expect(await code(await f.post(f.body))).toBe("dispatcher_not_found");
    f.config({ dispatcher: { cwd: f.root } });
    f.panes.push(...["fake:a", "fake:b"].map((pane_id) => ({ pane_id, workspace_id: "fake", cwd: f.root, agent: "claude", agent_status: "idle" })));
    expect(await code(await f.post(f.body))).toBe("dispatcher_ambiguous");
    expect(await code(await f.post({ ...f.body, dispatcher_pane_id: "wrong" }))).toBe("dispatcher_ambiguous");
    expect(f.send).not.toHaveBeenCalled();
    expect((await f.post({ ...f.body, dispatcher_pane_id: "fake:b" })).status).toBe(200);
    expect(f.send.mock.calls[0]![0].pane_id).toBe("fake:b");
  });

  it("returns 404 when native sends are unavailable or the ask is missing", async () => {
    const f = fixture();
    Object.assign(f.options, { sendPane: undefined });
    expect((await f.post(f.body)).status).toBe(404);
    for (const path of [answerPath, resolvePath, cancelPath]) {
      const response = await f.post({ ...f.body, id: 999 }, path);
      expect(response.status).toBe(404);
      expect(await code(response)).toBe("ask_not_found");
    }
    expect(f.store.getAsk(f.ask.id)).toEqual(f.ask);
  });

  it("registers the new endpoints with the same account drive/read policy", () => {
    const routingPosts = ["claim", "start", "release", "no-lead", "delivered", "fallback-retry"].map((action) => [routingPath(action), "POST"]);
    for (const [path, method] of [[createPath, "POST"], [statusPath, "PUT"], [answerPath, "POST"], [resolvePath, "POST"], [cancelPath, "POST"], ...routingPosts]) {
      expect(dispatchMutationRegistered(method!, path!)).toBe(true);
      expect(accountRouteAction(method!, path!)).toEqual({ action: "drive" });
      expect(dispatchMutationRegistered("DELETE", path!)).toBe(false);
    }
    expect(DISPATCH_READS.has(readPath)).toBe(true);
    expect(accountReadAllowed("GET", readPath)).toBe(true);
    expect(DISPATCH_READS.has(routingPath("pending"))).toBe(true);
    expect(accountReadAllowed("GET", routingPath("pending"))).toBe(true);
  });

  it("validates project names consistently across request, asks and status routes", async () => {
    const f = fixture();
    for (const suffix of ["request", "asks", "status"]) for (const name of ["%zz", "%20", "A%2FB", "A%5CB"]) {
      const response = await f.request(`${base}/projects/${name}/${suffix}`, suffix === "asks" ? "POST" : "PUT", { summary: "x", kind: "question", text: "x" });
      expect(response.status).toBe(400);
      expect(await code(response)).toBe("invalid_project");
    }
  });

  it("validates create, resolve, cancel and status payloads, limits, methods and JSON", async () => {
    const f = fixture();
    for (const extra of [
      { detail: "x".repeat(20001) }, { option_details: ["x".repeat(1001)] },
      { option_details: [] }, { recommended: "B" }, { detail: null }, { option_details: [42] },
    ]) {
      const response = await f.post({ kind: "question", text: "Choose", options: ["A"], ...extra }, createPath);
      expect(response.status).toBe(400);
      expect(await code(response)).toBe("invalid_ask");
    }
    for (const body of [{}, { kind: "bad", text: "x" }, { kind: "question", text: "" }, { kind: "action", text: "x", options: ["A", " A "] }, { kind: "question", text: "x", blocking: "yes" }]) {
      expect(await code(await f.post(body, createPath))).toBe("invalid_ask");
    }
    for (const path of [resolvePath, cancelPath]) {
      for (const id of [undefined, "1", 0, -1, 1.5]) expect(await code(await f.post({ id }, path))).toBe("invalid_ask");
      const field = path === resolvePath ? "answer_text" : "reason";
      for (const value of [null, 3, "", "x".repeat(1001)]) expect(await code(await f.post({ id: f.ask.id, [field]: value }, path))).toBe("invalid_ask");
    }
    for (const body of [{ goal: 3 }, { report: "x".repeat(501) }, { next: "One\nTwo" }]) expect(await code(await f.request(statusPath, "PUT", body))).toBe("invalid_status");
    for (let i = 1; i < 30; i++) f.store.createAsk(f.ask.project, { kind: "question", text: "x" });
    const limited = await f.post({ kind: "question", text: "x" }, createPath);
    expect(limited.status).toBe(409); expect(await code(limited)).toBe("too_many_asks");
    for (const path of [createPath, statusPath, answerPath, resolvePath, cancelPath, readPath]) {
      expect(await code(await f.request(path, "DELETE", {}))).toBe("method_not_allowed");
      if (path === readPath) continue;
      const method = path === statusPath ? "PUT" : "POST";
      for (const raw of ["{", "[]", "null"]) {
        const res = (await handleKanbanRequest(new Request(`http://localhost${path}`, { method, body: raw }), path, f.store, f.deps, { timeout() {} }, f.options))!;
        expect(res.status).toBe(400);
      }
    }
    expect(f.send).not.toHaveBeenCalled();
  });

  it.each([
    { id: 0 }, { id: "1" }, { revision: -1 }, { revision: 1.5 }, { revision: undefined },
    { request_id: "" }, { request_id: "bad id" }, { request_id: "x".repeat(129) }, { locale: "fr" }, { locale: null },
    { dispatcher_pane_id: "" }, { dispatcher_pane_id: 1 }, { option: "Unknown" }, { option: null }, { option: 3 },
    { option: undefined, text: "" }, { text: null }, { text: 3 }, { text: "x".repeat(1001) },
  ])("rejects malformed answer %j", async (patch) => {
    const f = fixture();
    expect((await f.post({ ...f.body, ...patch })).status).toBe(400);
    expect(f.store.getAsk(f.ask.id)).toEqual(f.ask);
    expect(f.send).not.toHaveBeenCalled();
  });
});

async function routedAnswer(f: ReturnType<typeof fixture>, fallback_ms?: number) {
  const created = await f.post({ kind: "question", text: "Which?", route: "card", card_id: "T54", fallback_ms }, createPath);
  expect(created.status).toBe(201);
  const { ask: { id } } = await created.json();
  const body = { id, revision: 0, request_id: "route-answer", text: "Proceed" };
  const answered = await f.post(body);
  expect(answered.status).toBe(200);
  expect(await answered.json()).toMatchObject({ ask: { id, state: "answered", routing: { phase: "pending" } }, dispatcher_pane_id: null });
  return { id: id as number, body };
}

describe("card answer routing", () => {
  it("returns the complete lead payload on start and keeps each file in dispatcher fallback", async () => {
    const f = fixture();
    for (const target of ["lead", "fallback"]) {
      const ask = f.store.createAsk(f.ask.project, { kind: "question", text: "Review?", route: "card", card_id: "T54", fallback_ms: 500 });
      const { ref, attachment } = await f.attach(ask.id, "report.pdf");
      const delivery_text = `[${ask.project}] Q#${ask.id}: [ask:${ask.id}]\n@${attachment.path}`;
      const response = await f.post({ id: ask.id, revision: ask.revision, request_id: target, attachment_refs: [ref] });
      expect(await response.json()).toMatchObject({ ask: { answer: { attachments: [attachment] } }, dispatcher_pane_id: null });
      if (target === "lead") {
        expect(await code(await f.post({ id: ask.id }, routingPath("claim")))).toBe("routing_conflict");
        expect(f.store.getAsk(ask.id)?.routing?.phase).toBe("pending");
        const { token } = await (await f.post({ id: ask.id, accepts_delivery_text: true }, routingPath("claim"))).json();
        const body = { id: ask.id, token, pane_id: "lead:p1" };
        expect(await (await f.post(body, routingPath("start"))).json()).toMatchObject({ delivery_text });
        expect(await (await f.post(body, routingPath("start"))).json()).toMatchObject({ delivery_text, duplicate: true });
        await f.post(body, routingPath("delivered"));
      } else {
        f.deps.now = () => 624;
        await fallbackCardAnswers(f.store, f.deps, f.options);
        expect(f.send.mock.calls[0]?.[0].text).toBe(delivery_text);
      }
    }
  });

  it("holds, claims exactly once, fences delivery, then records completion across restart", async () => {
    const f = fixture();
    const snapshot = await f.deps.sessionSnapshot();
    f.deps.sessionSnapshot = async () => { throw new Error("routing must not discover the dispatcher"); };
    const { id, body } = await routedAnswer(f);
    expect(await (await f.post(body)).json()).toMatchObject({ duplicate: true, dispatcher_pane_id: null });
    f.deps.sessionSnapshot = async () => snapshot;
    expect(await (await f.request(routingPath("pending"), "GET")).json()).toMatchObject({ asks: [{ id, card_id: "T54", routing: { fallback_at: 120_123 } }] });
    const results = await Promise.all([f.post({ id }, routingPath("claim")), f.post({ id }, routingPath("claim"))]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const claimed = await results.find((result) => result.ok)!.json();
    const { token, expires_at } = claimed;
    expect(expires_at).toBe(30_123);
    expect(claimed.ask.routing).toEqual({ phase: "claimed", expires_at, fallback_at: 120_123 });
    expect(f.store.getStoredAsk(id)?.routing).toHaveProperty("lease_hash");
    const publicReads = [
      await f.request(readPath, "GET"),
      await f.request(statusPath, "PUT", { next: "Verify" }),
      await f.post(body),
      await f.post({ ...body, request_id: "stale" }),
    ];
    for (const response of publicReads) {
      const json = await response.text();
      expect(json).not.toContain("lease_hash");
      expect(json).not.toContain(token);
      expect(json).toContain('"phase":"claimed"');
    }
    const delivery = { id, token, pane_id: "lead:p1" };
    expect(await code(await f.post(delivery, routingPath("delivered")))).toBe("stale_lease");
    expect(await (await f.request(routingPath("pending"), "GET")).json()).toEqual({ asks: [] });
    expect(await (await f.post(delivery, routingPath("start"))).json()).toMatchObject({ ask: { routing: { phase: "started", pane_id: "lead:p1" } } });
    const startReplay = await (await f.post(delivery, routingPath("start"))).json();
    expect(startReplay).toMatchObject({ duplicate: true });
    expect(startReplay.ask.routing).toEqual({ phase: "started", fallback_at: 120_123, pane_id: "lead:p1" });
    expect(await code(await f.post({ ...delivery, pane_id: "lead:p2" }, routingPath("start")))).toBe("routing_conflict");

    f.deps.now = () => 150_000;
    const restarted = new KanbanStore(f.root);
    await fallbackCardAnswers(restarted, f.deps, f.options);
    expect(f.send).not.toHaveBeenCalled();
    expect(await (await f.post(delivery, routingPath("start"), restarted)).json()).toMatchObject({ duplicate: true });
    expect((await f.post({ ...delivery, pane_id: "lead:p2" }, routingPath("delivered"), restarted)).status).toBe(409);
    expect(await (await f.post(delivery, routingPath("delivered"), restarted)).json()).toMatchObject({ ask: { state: "resolved", routing: { phase: "delivered", pane_id: "lead:p1" } } });
    const replay = await (await f.post(delivery, routingPath("delivered"), restarted)).json();
    expect(replay).toMatchObject({ duplicate: true });
    expect(replay.ask.routing).toEqual({ phase: "delivered", fallback_at: 120_123, pane_id: "lead:p1" });
    expect(await code(await f.post({ ...delivery, token: "wrong" }, routingPath("delivered"), restarted))).toBe("stale_lease");
    expect(new KanbanStore(f.root).getAsk(id)).toMatchObject({ state: "resolved" });
  });

  it("reclaims expired leases and rejects operations using the old token", async () => {
    const f = fixture();
    const { id } = await routedAnswer(f);
    const first = await (await f.post({ id }, routingPath("claim"))).json();
    f.deps.now = () => first.expires_at;
    const listed = await (await f.request(routingPath("pending"), "GET")).json();
    expect(listed.asks[0].id).toBe(id);
    expect(listed.asks[0].routing).toEqual({ phase: "claimed", fallback_at: 120_123, expires_at: first.expires_at });
    const second = await (await f.post({ id }, routingPath("claim"))).json();
    expect(second.token).not.toBe(first.token);
    expect(await code(await f.post({ id, token: first.token, pane_id: "lead:p1" }, routingPath("start")))).toBe("stale_lease");
    expect(await (await f.post({ id, token: second.token }, routingPath("release"))).json()).toMatchObject({ ask: { routing: { phase: "pending" } } });
    expect((await f.post({ id }, routingPath("claim"))).status).toBe(200);
    expect(f.send).not.toHaveBeenCalled();
  });

  it("uses the dispatcher once after the deadline and waits out an active claim", async () => {
    const f = fixture();
    const { id } = await routedAnswer(f, 500);
    const { expires_at } = await (await f.post({ id }, routingPath("claim"))).json();
    f.deps.now = () => 623;
    await fallbackCardAnswers(f.store, f.deps, f.options);
    expect(f.send).not.toHaveBeenCalled();
    f.deps.now = () => expires_at;
    await Promise.all([fallbackCardAnswers(f.store, f.deps, f.options), fallbackCardAnswers(f.store, f.deps, f.options)]);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0]![0]).toMatchObject({ pane_id: "fake:dispatcher", delivery: "queue", agent_only: true, ask_answer: true, text: `[Project 日本語] Q#${id}: Proceed [ask:${id}]` });
    f.peek.mockImplementation(async (pane_id, request_id) => ({ ok: true, pane_id, request_id, state: "queued", duplicate: true }));
    const restarted = new KanbanStore(f.root);
    await fallbackCardAnswers(restarted, f.deps, f.options);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(restarted.getAsk(id)).toMatchObject({ state: "answered", routing: { phase: "fallback_accepted" } });
    expect((await f.post({ id }, resolvePath, restarted)).status).toBe(200);
  });

  it("falls back on no-lead and retries only a definite refusal", async () => {
    const f = fixture();
    const { id } = await routedAnswer(f);
    const { token } = await (await f.post({ id }, routingPath("claim"))).json();
    expect((await f.post({ id }, routingPath("no-lead"))).status).toBe(409);
    expect((await f.post({ id, token }, routingPath("no-lead"))).status).toBe(200);
    expect((await f.post({ id }, routingPath("claim"))).status).toBe(409);
    f.send.mockImplementationOnce(async ({ request_id, pane_id }) => ({ ok: false, state: "refused", request_id, pane_id, duplicate: false }));
    f.send.mockImplementationOnce(async ({ request_id, pane_id }) => ({ ok: false, state: "uncertain", request_id, pane_id, duplicate: false }));
    await fallbackCardAnswers(f.store, f.deps, f.options);
    expect(f.store.getAsk(id)).toMatchObject({ routing: { phase: "pending" } });
    await fallbackCardAnswers(f.store, f.deps, f.options);
    const restarted = new KanbanStore(f.root);
    await fallbackCardAnswers(restarted, f.deps, f.options);
    expect(f.send).toHaveBeenCalledTimes(2);
    const route = restarted.getAsk(id)!.routing;
    if (route?.phase !== "fallback_started") throw new Error("Missing fallback start");
    const retry = { id, attempt_id: route.attempt_id };
    expect(await code(await f.post(retry, routingPath("fallback-retry"), restarted))).toBe("fallback_unconfirmed");
    expect(restarted.getAsk(id)).toMatchObject({ routing: { phase: "fallback_started" } });
  });

  it("keeps a fallback fenced during send and across restart until receipt or external evidence allows recovery", async () => {
    const f = fixture();
    const { id } = await routedAnswer(f, 0);
    let begin!: (request: PaneSendRequest) => void, finish!: (send: PaneSendResponse) => void;
    const sending = new Promise<PaneSendRequest>((resolve) => { begin = resolve; });
    f.send.mockImplementationOnce((request) => new Promise<PaneSendResponse>((resolve) => {
      finish = resolve;
      begin(request);
    }));
    const sweep = fallbackCardAnswers(f.store, f.deps, f.options);
    const request = await sending;
    const route = f.store.getAsk(id)!.routing;
    if (route?.phase !== "fallback_started") throw new Error("Missing fallback start");
    const retry = { id, attempt_id: route.attempt_id };
    const path = routingPath("fallback-retry");
    expect(await code(await f.post({ ...retry, not_sent: true }, path))).toBe("fallback_busy");
    expect(f.peek).not.toHaveBeenCalled();
    f.send.mock.calls[0]![0].beforeWrite?.();
    finish({ ok: true, state: "queued", request_id: request.request_id, pane_id: request.pane_id, duplicate: false });
    await sweep;

    const restarted = new KanbanStore(f.root);
    expect(restarted.getAsk(id)?.routing).toMatchObject({ phase: "fallback_accepted", attempt_id: route.attempt_id });
    await fallbackCardAnswers(restarted, f.deps, f.options);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(await code(await f.post(retry, path, restarted))).toBe("fallback_unconfirmed");
    expect(await code(await f.post({ id }, routingPath("claim"), restarted))).toBe("routing_conflict");
    f.peek.mockImplementationOnce(async () => ({ ok: true, state: "queued", request_id: request.request_id, pane_id: request.pane_id, duplicate: false }));
    expect(await code(await f.post({ ...retry, not_sent: true }, path, restarted))).toBe("fallback_busy");
    expect(f.peek).toHaveBeenLastCalledWith(request.pane_id, request.request_id);
    expect((await f.post({ ...retry, not_sent: true }, path, restarted)).status).toBe(200);
    await fallbackCardAnswers(restarted, f.deps, f.options);
    expect(f.send).toHaveBeenCalledTimes(2);
    const next = f.send.mock.calls[1]![0];
    expect(next.request_id).not.toBe(request.request_id);
    expect(next.text).toBe(request.text);
    expect(await code(await f.post({ ...retry, not_sent: true }, path, restarted))).toBe("routing_conflict");
  });

  it("retries a withdrawn attempt from its receipt once and resolves the next attempt on delivery evidence", async () => {
    const f = fixture();
    const { id } = await routedAnswer(f, 0);
    await fallbackCardAnswers(f.store, f.deps, f.options);
    const path = routingPath("fallback-retry");
    const attempt = () => {
      const route = f.store.getAsk(id)!.routing;
      if (route?.phase !== "fallback_accepted") throw new Error("Missing fallback acceptance");
      return { id, attempt_id: route.attempt_id };
    };
    const receipt = (state: PaneSendResponse["state"]): PaneSendResponse => {
      const { pane_id, request_id } = f.send.mock.calls.at(-1)![0];
      return { ok: state === "sent", state, pane_id, request_id, duplicate: true };
    };
    f.peek.mockImplementation(async () => receipt("refused"));
    const payload = attempt();
    expect((await Promise.all([f.post(payload, path), f.post(payload, path)])).map((response) => response.status).sort()).toEqual([200, 409]);
    await fallbackCardAnswers(f.store, f.deps, f.options);
    f.peek.mockImplementation(async () => receipt("sent"));
    expect(await code(await f.post({ ...attempt(), not_sent: true }, path))).toBe("fallback_sent");
    let startLookup!: () => void, finishLookup!: (send: PaneSendResponse) => void;
    const lookupStarted = new Promise<void>((resolve) => { startLookup = resolve; });
    f.peek.mockImplementationOnce(() => new Promise<PaneSendResponse>((resolve) => {
      finishLookup = resolve;
      startLookup();
    }));
    const retry = f.post(attempt(), path);
    await lookupStarted;
    expect(await (await f.post({ id }, resolvePath)).json()).toMatchObject({ ask: { state: "resolved" } });
    finishLookup(receipt("refused"));
    expect(await code(await retry)).toBe("routing_conflict");
    await fallbackCardAnswers(f.store, f.deps, f.options);
    expect(f.send).toHaveBeenCalledTimes(2);
  });

  it("defaults card-linked asks to the lead and falls back after a stale start across restart", async () => {
    const f = fixture();
    expect((await f.post({ kind: "question", text: "Which?", route: "card" }, createPath)).status).toBe(400);
    const ask = f.store.createAsk(f.ask.project, { kind: "question", text: "Which?", card_id: "T54" });
    const { ref, attachment } = await f.attach(ask.id, "lead.pdf");
    expect((await f.post({ id: ask.id, revision: 0, request_id: "card", text: "Proceed", attachment_refs: [ref] })).status).toBe(200);
    const { token } = await (await f.post({ id: ask.id, accepts_delivery_text: true }, routingPath("claim"))).json();
    const lead = { id: ask.id, token, pane_id: "lead:p1" };
    const text = `[${ask.project}] Q#${ask.id}: Proceed [ask:${ask.id}]\n@${attachment.path}`;
    expect(await (await f.post(lead, routingPath("start"))).json()).toMatchObject({ delivery_text: text });
    const restarted = new KanbanStore(f.root);
    f.deps.now = () => 123 + ANSWER_DELIVERY_GRACE_MS - 1;
    await fallbackCardAnswers(restarted, f.deps, f.options);
    expect(f.send).not.toHaveBeenCalled();
    f.deps.now = () => 123 + ANSWER_DELIVERY_GRACE_MS;
    f.send.mockImplementationOnce(async ({ request_id, pane_id }) => ({ ok: true, state: "sent", request_id, pane_id, duplicate: false }));
    await fallbackCardAnswers(restarted, f.deps, f.options);
    expect(f.send.mock.calls[0]![0]).toMatchObject({
      pane_id: "fake:dispatcher", text: `Delivery to lead lead:p1 could not be confirmed. Please review this answer.\n\n${text}`,
    });
    const secondRestart = new KanbanStore(f.root);
    await fallbackCardAnswers(secondRestart, f.deps, f.options);
    expect(f.send).toHaveBeenCalledTimes(1);
    const status = await (await f.request(readPath, "GET", undefined, secondRestart)).text();
    expect(status).not.toContain("lead_lease_hash");
    expect(await (await f.post(lead, routingPath("delivered"), secondRestart)).json()).toMatchObject({ ask: { state: "resolved", routing: { phase: "delivered" } } });
  });
});
