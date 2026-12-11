import { afterEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaneSendRequest, PaneSendResponse, SessionSnapshot } from "../shared/protocol.ts";
import { handleKanbanRequest, KanbanStore, type KanbanDeps } from "./kanban.ts";
import { ChangeEvents } from "./change-events.ts";
import { PendingInputError } from "./pending-input.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ovis-approval-")); roots.push(root);
  const store = new KanbanStore(root);
  const initial = store.add("Ship", "", "project");
  const card = store.change(initial.id, { awaiting_approval: true, approval_prompt: "Merge?" });
  const panes = [{ pane_id: "fake:dispatcher", workspace_id: "fake", cwd: root, agent: "claude", agent_status: "idle" }];
  const snapshot = { workspaces: [{ workspace_id: "project", label: "Project name", worktree: { repo_root: root, repo_name: "repo", is_linked_worktree: false } }], panes } as unknown as SessionSnapshot;
  writeFileSync(join(root, "projects.json"), JSON.stringify({ dispatcher: { pane_id: panes[0]!.pane_id }, projects: { "Configured project": { path: root } } }));
  const deps = { sessionSnapshot: async () => snapshot, now: () => 123, git: mock(() => { throw new Error("approval must not read git"); }) } as unknown as KanbanDeps;
  const send = mock<(request: PaneSendRequest) => Promise<PaneSendResponse>>(async (request) => ({ ok: true, request_id: request.request_id, pane_id: request.pane_id, state: "queued", duplicate: false }));
  const options = { stateDir: root, sendPane: send };
  const post = (body: Record<string, unknown>, path = "/api/kanban/approval") => handleKanbanRequest(new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }), path, store, deps, { timeout() {} }, options).then((response) => response!);
  const body = { id: card.id, revision: card.approval_revision, decision: "approve", request_id: "one" };
  return { root, store, card, panes, deps, send, options, post, body };
}
const code = async (response: Response) => (await response.json() as { error: { code: string } }).error.code;

describe("card approval with fake dependencies only", () => {
  it("sends the canonical project and card id, records acceptance without clearing or bumping, and never resends a durable replay", async () => {
    const f = fixture();
    const response = await f.post(f.body);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ card: { approval_revision: 1, awaiting_approval: true, approval_decision: { decision: "approve", request_id: "one", revision: 1, decided_at: 123 } } });
    expect(f.send).toHaveBeenCalledWith({ pane_id: "fake:dispatcher", request_id: "kanban-approval:one", delivery: "queue", agent_only: true, text: `[Configured project] Approve Ship [card:${f.card.id}]` });
    expect(await (await f.post(f.body)).json()).toMatchObject({ duplicate: true, card: { approval_decision: { decision: "approve" } } });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(await code(await f.post({ ...f.body, request_id: "two" }))).toBe("already_decided");
    expect(f.deps.git).not.toHaveBeenCalled();
  });
  it("replays the recorded decision after kd clears awaiting approval and the dispatcher disappears", async () => {
    const f = fixture();
    const first = await (await f.post(f.body)).json() as { send: PaneSendResponse };
    Object.assign(f.options, { peekPaneSend: async (paneId: string, requestId: string) => {
      expect(paneId).toBe("fake:dispatcher"); expect(requestId).toBe("kanban-approval:one");
      return { ...first.send, duplicate: true };
    } });
    await f.post({ id: f.card.id, awaiting_approval: false, approval_prompt: null }, "/api/kanban/update");
    f.panes.splice(0);
    f.deps.sessionSnapshot = async () => { throw new Error("a replay must not resolve the dispatcher"); };
    const replay = await f.post(f.body);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ duplicate: true, card: { awaiting_approval: false, approval_revision: 2, approval_decision: { revision: 1, decision: "approve" } }, send: { duplicate: true } });
    expect(await code(await f.post({ ...f.body, request_id: "different" }))).toBe("stale_approval");
    expect(f.send).toHaveBeenCalledTimes(1);
    const restarted = new KanbanStore(f.root);
    const response = await handleKanbanRequest(new Request("http://localhost/api/kanban/approval", { method: "POST", body: JSON.stringify(f.body) }), "/api/kanban/approval", restarted, f.deps, { timeout() {} }, f.options);
    expect(await response!.json()).toMatchObject({ duplicate: true, card: { awaiting_approval: false }, dispatcher_pane_id: null });
    expect(f.send).toHaveBeenCalledTimes(1);
  });
  it("publishes revision updates and accepted decisions through the real ChangeEvents hub", async () => {
    const f = fixture();
    const hub = new ChangeEvents("approval-fixture", {
      onBoard: (listener) => f.store.onChange(listener), onSession: () => () => {},
      onPending: () => () => {}, onConversation: () => () => {}, holdConversation: () => () => {}, conversationSignature: () => null,
    }, { coalesceMs: 0 });
    const url = new URL("http://localhost/api/events?topics=dashboard");
    const reader = hub.handle(new Request(url), url, () => {}).body!.getReader();
    const decoder = new TextDecoder();
    const dashboardEvent = async () => {
      let text = "";
      while (!text.includes("event: dashboard-changed")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("change stream ended before approval update");
        text += decoder.decode(chunk.value, { stream: true });
      }
      expect(text).toContain(`"signature":"${hub.signature()}"`);
    };
    try {
      const before = hub.signature();
      await f.post({ awaiting_approval: true, approval_prompt: "New request", id: f.card.id }, "/api/kanban/update");
      expect(f.store.get(f.card.id)?.approval_revision).toBe(2); expect(hub.signature()).not.toBe(before);
      await dashboardEvent();
      const updated = hub.signature();
      expect((await f.post({ ...f.body, revision: 2 })).status).toBe(200);
      expect(f.store.get(f.card.id)?.approval_decision).toMatchObject({ decision: "approve", revision: 2 });
      expect(hub.signature()).not.toBe(updated); await dashboardEvent();
    } finally { await reader.cancel(); hub.stop(); }
  });
  it.each(["en", "ja", "ko", "zh"] as const)("uses the Web card wording in %s", async (locale) => {
    const f = fixture();
    const expected = { en: "[Configured project] Hold Ship", ja: "[Configured project] Ship は保留", ko: "[Configured project] Ship 보류", zh: "[Configured project] 暂缓 Ship" };
    await f.post({ ...f.body, decision: "hold", locale });
    expect(f.send.mock.calls[0]![0].text).toBe(`${expected[locale]} [card:${f.card.id}]`);
  });
  it("loads old and invalid stored approval fields conservatively", () => {
    const f = fixture();
    for (const patch of [{ approval_revision: undefined, approval_decision: undefined }, { approval_revision: -1, approval_decision: { decision: "approve", revision: 1.5, request_id: "ok", decided_at: 1 } }, { approval_revision: 1.5, approval_decision: { decision: ["approve"], revision: 1, request_id: "ok", decided_at: 1 } }]) {
      writeFileSync(join(f.root, "kanban.json"), JSON.stringify({ cards: [{ ...f.card, ...patch }] }));
      expect(new KanbanStore(f.root).get(f.card.id)).toMatchObject({ approval_revision: 0, approval_decision: null });
    }
  });
  it("uses the source workspace label for an unassigned card", async () => {
    const f = fixture();
    const snapshot = await f.deps.sessionSnapshot();
    delete snapshot.workspaces[0]!.worktree;
    await f.post(f.body);
    expect(f.send.mock.calls[0]![0].text).toBe(`[Project name] Approve Ship [card:${f.card.id}]`);
  });
  it("rechecks the revision after asynchronous dispatcher resolution", async () => {
    const f = fixture();
    const snapshot = await f.deps.sessionSnapshot();
    f.deps.sessionSnapshot = async () => {
      f.store.change(f.card.id, { approval_prompt: "A newer request" });
      return snapshot;
    };
    expect(await code(await f.post(f.body))).toBe("stale_approval");
    expect(f.send).not.toHaveBeenCalled();
  });
  it("returns the original volatile send receipt on replay", async () => {
    const f = fixture(); const sent = await (await f.post(f.body)).json() as { send: PaneSendResponse };
    Object.assign(f.options, { peekPaneSend: async () => ({ ...sent.send, duplicate: true }) });
    expect(await (await f.post(f.body)).json()).toMatchObject({ duplicate: true, send: { state: "queued", duplicate: true } });
    expect(f.send).toHaveBeenCalledTimes(1);
  });
  it("allows hold to approve but refuses a second hold", async () => {
    const f = fixture(); expect((await f.post({ ...f.body, decision: "hold" })).status).toBe(200);
    expect(await code(await f.post({ ...f.body, decision: "hold", request_id: "two" }))).toBe("already_decided");
    expect((await f.post({ ...f.body, request_id: "three" })).status).toBe(200);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.store.get(f.card.id)?.approval_decision?.decision).toBe("approve");
  });
  it("shares concurrent identical requests and refuses a different request", async () => {
    const f = fixture(); let release!: () => void; let started!: () => void;
    const sending = new Promise<void>((resolve) => { started = resolve; });
    f.send.mockImplementation(async (request) => { await new Promise<void>((resolve) => { release = resolve; started(); }); return { ok: true, state: "sent", duplicate: false, pane_id: request.pane_id, request_id: request.request_id }; });
    const first = f.post(f.body), same = f.post(f.body);
    expect(await code(await f.post({ ...f.body, request_id: "other" }))).toBe("approval_in_flight");
    await sending;
    release();
    expect(await (await first).json()).toEqual(await (await same).json()); expect(f.send).toHaveBeenCalledTimes(1);
  });
  it("rejects stale, non-awaiting and missing cards without sending", async () => {
    const f = fixture(); expect(await code(await f.post({ ...f.body, revision: 0 }))).toBe("stale_approval");
    f.store.change(f.card.id, { awaiting_approval: false });
    expect(await code(await f.post({ ...f.body, revision: 2 }))).toBe("stale_approval");
    expect((await f.post({ ...f.body, id: "missing" })).status).toBe(404); expect(f.send).not.toHaveBeenCalled();
  });
  it("resolves none, missing, ambiguous and mismatched dispatchers", async () => {
    const f = fixture();
    expect(await code(await f.post({ ...f.body, dispatcher_pane_id: "wrong" }))).toBe("dispatcher_mismatch");
    f.panes.splice(0); expect(await code(await f.post(f.body))).toBe("dispatcher_not_found");
    writeFileSync(join(f.root, "projects.json"), JSON.stringify({ projects: {} }));
    expect(await code(await f.post(f.body))).toBe("dispatcher_not_found");
    // Override the auto-detection root with a canonical directory, just as a symlinked config would.
    writeFileSync(join(f.root, "projects.json"), JSON.stringify({ dispatcher: { cwd: f.root } }));
    f.panes.push(...["fake:a", "fake:b"].map((pane_id) => ({ pane_id, workspace_id: "fake", cwd: f.root, agent: "claude", agent_status: "idle" })));
    expect(await code(await f.post(f.body))).toBe("dispatcher_ambiguous");
    expect(await code(await f.post({ ...f.body, dispatcher_pane_id: "wrong" }))).toBe("dispatcher_ambiguous");
    expect((await f.post({ ...f.body, dispatcher_pane_id: "fake:b" })).status).toBe(200);
    expect(f.send.mock.calls[0]![0].pane_id).toBe("fake:b");
  });
  it("keeps kd update payloads and old fields, bumping only actual approval changes", async () => {
    const f = fixture();
    const update = (patch: Record<string, unknown>) => f.post({ ...patch, id: f.card.id }, "/api/kanban/update");
    expect(await (await update({ awaiting_approval: true, approval_prompt: "Another request" })).json()).toMatchObject({ card: { id: f.card.id, title: "Ship", note: "", column: "parking", approval_revision: 2, awaiting_approval: true, approval_prompt: "Another request" } });
    await update({ title: "New title" }); expect(f.store.get(f.card.id)?.approval_revision).toBe(2);
    await update({ awaiting_approval: true, approval_prompt: "Another request" }); expect(f.store.get(f.card.id)?.approval_revision).toBe(2);
    await update({ awaiting_approval: false, approval_prompt: null }); expect(f.store.get(f.card.id)?.approval_revision).toBe(3);
    const reloaded = new KanbanStore(f.root); expect(reloaded.get(f.card.id)?.approval_revision).toBe(3);
    const board = await handleKanbanRequest(new Request("http://localhost/api/kanban"), "/api/kanban", f.store, f.deps, { timeout() {} });
    expect(await board!.json()).toEqual({ cards: f.store.list() });
  });
  it.each(["refused", "uncertain"] as const)("records nothing for %s", async (state) => {
    const f = fixture(); f.send.mockImplementation(async (request) => ({ ok: false, state, duplicate: false, pane_id: request.pane_id, request_id: request.request_id }));
    await f.post(f.body); expect(f.store.get(f.card.id)?.approval_decision).toBeNull();
  });
  it.each([["request_id_conflict", 409], ["pending_limit", 503]] as const)("maps %s", async (code, status) => {
    const f = fixture(); f.send.mockRejectedValue(new PendingInputError(code, "fixture")); expect((await f.post(f.body)).status).toBe(status); expect(f.store.get(f.card.id)?.approval_decision).toBeNull();
  });
  it.each([{ id: "" }, { revision: 1.5 }, { revision: -1 }, { decision: "other" }, { request_id: "" }, { request_id: "a b" }, { request_id: "a".repeat(129) }, { locale: "fr" }, { locale: null }])("rejects malformed input %j", async (patch) => {
    const f = fixture(); expect((await f.post({ ...f.body, ...patch })).status).toBe(400); expect(f.send).not.toHaveBeenCalled();
  });
});
