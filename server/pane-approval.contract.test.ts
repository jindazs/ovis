import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationTurn, PaneSendRequest, PaneSendResponse, SessionSnapshot } from "../shared/protocol.ts";
import { homeApprovalRequest } from "../shared/home-approval.ts";
import { approvalMessage } from "../shared/approval-messages.ts";
import { handlePaneRequest, type PaneStores } from "./pane-routes.ts";
import { createServer } from "./index.ts";
import { PendingInputError } from "./pending-input.ts";
import { dispatchMutationRegistered } from "./dispatch-routes.ts";
import { accountRouteAction } from "./account/account-row-rights.ts";

function fixture() {
  const turns: ConversationTurn[] = [{ role: "assistant", ts: "now", parts: [{ kind: "text", text: "【承認依頼】 Merge?" }] }];
  const pane = { pane_id: "fake:chat", agent_status: "idle" };
  const send = mock<(request: PaneSendRequest) => Promise<PaneSendResponse>>(async (request) => ({ ok: true, state: "queued", duplicate: false, pane_id: request.pane_id, request_id: request.request_id }));
  const read = mock<NonNullable<PaneStores["readConversation"]>>(async (_id, _home, page, _devin, _opencode, _hermes, _grok, _muse, onSnapshot) => {
    onSnapshot?.({ workspaces: [], panes: [pane] } as unknown as SessionSnapshot);
    return { source: "claude-transcript", version: "unchanged", turns: page?.since ? [] : turns } as never;
  });
  const options: PaneStores = { sendPane: send, readConversation: read };
  const body = { pane_id: pane.pane_id, revision: homeApprovalRequest(turns, "idle")!.revision, decision: "approve", request_id: "one" };
  const post = (patch: Record<string, unknown> = {}) => {
    const url = new URL("http://localhost/api/pane/approval");
    return handlePaneRequest(new Request(url, { method: "POST", body: JSON.stringify({ ...body, ...patch }) }), url, url.pathname, options).then((response) => response!);
  };
  const get = (query = "", etag?: string) => {
    const url = new URL(`http://localhost/api/pane/conversation?pane_id=${pane.pane_id}${query}`);
    return handlePaneRequest(new Request(url, { headers: etag ? { "if-none-match": etag } : {} }), url, url.pathname, options).then((response) => response!);
  };
  return { turns, pane, send, read, options, body, post, get };
}

describe("pane approval with fake transcript and send only", () => {
  it.each(["en", "ja", "ko", "zh"] as const)("sends both decisions in %s", async (locale) => {
    const f = fixture();
    for (const decision of ["approve", "hold"] as const) {
      const response = await f.post({ locale, decision }); expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ send: { state: "queued" }, approval_request: { text: "Merge", revision: f.body.revision } });
      expect(f.send).toHaveBeenLastCalledWith({ pane_id: "fake:chat", request_id: "pane-approval:one", delivery: "queue", agent_only: true, text: approvalMessage("pane", decision, locale, { request: "Merge" }) });
    }
  });
  it("replays a receipt after the request disappears, without another send", async () => {
    const f = fixture();
    const first = await (await f.post()).json() as { send: PaneSendResponse };
    f.options.peekPaneSend = (paneId, requestId) => paneId === first.send.pane_id && requestId === first.send.request_id
      ? Promise.resolve({ ...first.send, duplicate: true }) : undefined;
    f.turns.splice(0); f.pane.agent_status = "working";
    const replay = await f.post();
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ send: { ...first.send, duplicate: true }, approval_request: null, duplicate: true });
    expect((await f.post({ request_id: "different" })).status).toBe(409);
    expect(f.send).toHaveBeenCalledTimes(1);
    f.read.mockRejectedValue(new Error("reader unavailable"));
    expect(await (await f.post()).json()).toMatchObject({ duplicate: true, approval_request: null });
    expect(f.send).toHaveBeenCalledTimes(1);
  });
  it("uses a nonempty delta's newest turn without a second read", async () => {
    const f = fixture();
    f.read.mockImplementation(async (_id, _home, _page, _devin, _opencode, _hermes, _grok, _muse, onSnapshot) => {
      onSnapshot?.({ panes: [f.pane] } as unknown as SessionSnapshot);
      return { source: "claude-transcript", version: "delta", turns: f.turns } as never;
    });
    expect(await (await f.get("&since=latest")).json()).toMatchObject({ approval_request: { text: "Merge", revision: f.body.revision } });
    expect(f.read).toHaveBeenCalledTimes(1);
    f.turns.push({ role: "user", ts: "later", parts: [{ kind: "text", text: "Proceed" }] });
    expect(await (await f.get("&since=latest")).json()).toMatchObject({ approval_request: null });
    expect(f.read).toHaveBeenCalledTimes(2);
  });
  it("refuses stale, absent and working requests without sending", async () => {
    const f = fixture(); expect((await f.post({ revision: "old" })).status).toBe(409);
    f.pane.agent_status = "working"; expect((await f.post()).status).toBe(409);
    f.pane.agent_status = "idle"; f.turns.splice(0); expect((await f.post()).status).toBe(409); expect(f.send).not.toHaveBeenCalled();
  });
  it("includes approval in latest and delta answers and varies ETag with status and content", async () => {
    const f = fixture(); const initial = await f.get(); const tag = initial.headers.get("etag")!;
    expect(await initial.json()).toMatchObject({ approval_request: { text: "Merge", revision: f.body.revision } });
    expect((await f.get("", tag)).status).toBe(304);
    const delta = await f.get("&since=latest"); expect(await delta.json()).toMatchObject({ turns: [], approval_request: { text: "Merge", revision: f.body.revision } });
    expect(f.read).toHaveBeenLastCalledWith("fake:chat", undefined, { prompts: 1 }, undefined, undefined, undefined, undefined, undefined, expect.any(Function));
    f.pane.agent_status = "working"; const working = await f.get("", tag); expect(working.status).toBe(200); expect(await working.json()).toMatchObject({ approval_request: null });
    expect(working.headers.get("etag")).not.toBe(tag);
    f.pane.agent_status = "idle"; f.turns[0]!.parts = [{ kind: "text", text: "【承認依頼】 Different?" }];
    const changed = await f.get("", tag); expect(changed.status).toBe(200); expect(changed.headers.get("etag")).not.toBe(tag);
    for (const query of ["&before=old", "&from=old", "&history_id=old"]) expect(await (await f.get(query)).json()).not.toHaveProperty("approval_request");
  });
  it.each([{ pane_id: "" }, { revision: "" }, { revision: 1 }, { decision: "bad" }, { request_id: "bad id" }, { request_id: "a".repeat(129) }, { locale: "bad" }])("rejects malformed input %j", async (patch) => {
    const f = fixture(); expect((await f.post(patch)).status).toBe(400); expect(f.send).not.toHaveBeenCalled();
  });
  it.each([["request_id_conflict", 409], ["pending_limit", 503]] as const)("maps %s", async (code, status) => {
    const f = fixture(); f.send.mockRejectedValue(new PendingInputError(code, "fixture")); expect((await f.post()).status).toBe(status);
  });
});

afterEach(() => mock.restore());
it("advertises approvals and refuses unauthenticated and read-only callers before any send", async () => {
  const root = mkdtempSync(join(tmpdir(), "ovis-approval-gates-"));
  const watch = "a".repeat(64);
  writeFileSync(join(root, "devices.json"), JSON.stringify({ gate_closed_at: new Date().toISOString(), devices: [{ id: "0123456789abcdef", label: "Fixture", role: "watch", token_hash: createHash("sha256").update(watch).digest("hex"), created_at: new Date().toISOString(), last_seen_at: null }] }));
  const server = createServer({ port: 0, stateDir: root, token: "approval-fixture", sidecar: false, terminalAttach: false });
  const send = spyOn(server.context.services.core, "sendPane").mockRejectedValue(new Error("gate failed"));
  const origin = `http://localhost:${server.port}`;
  try {
    for (const path of ["/api/kanban/approval", "/api/pane/approval"]) {
      expect(dispatchMutationRegistered("POST", path)).toBe(true); expect(accountRouteAction("POST", path)).toEqual({ action: "drive" });
      expect((await fetch(origin + path, { method: "POST", body: "{}" })).status).toBe(401);
      const readonly = await fetch(origin + path, { method: "POST", body: "{}", headers: { cookie: `ovis_device=${watch}`, origin } });
      expect(readonly.status).toBe(403); expect(await readonly.json()).toMatchObject({ error: { code: "read_only" } });
    }
    const health = await (await fetch(origin + "/api/health?scope=bridge", { headers: { authorization: "Bearer approval-fixture" } })).json() as { features: string[] };
    expect(health.features).toEqual(expect.arrayContaining(["kanban_approval", "pane_approval"])); expect(send).not.toHaveBeenCalled();
  } finally { await server.stop(); rmSync(root, { recursive: true, force: true }); }
});
