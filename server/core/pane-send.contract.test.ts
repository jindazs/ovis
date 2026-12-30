import { appendFileMentions } from "../../shared/attachments.ts";
import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HerdrPane, PaneSendResponse, PanePendingActionResponse, SessionSnapshot, ServerMessage } from "../../shared/protocol.ts";
import * as herdr from "../herdr/client.ts";
import * as processStart from "../process-start.ts";
import { createPendingDelivery, FIRST_MESSAGE_OWNER, REST_OWNER } from "./pending.ts";
import { createSubmitText } from "./composer.ts";
import { connectionData, type Client } from "./connections.ts";
import { handlePaneRequest } from "../pane-routes.ts";
import { createServer } from "../index.ts";
import { dispatchMutationRegistered } from "../dispatch-routes.ts";
import { accountRouteAction } from "../account/account-row-rights.ts";

afterEach(() => mock.restore());

/** All input and pane facts are fakes, including a real composer's immediate-send dependencies. */
function fixture(status: "idle" | "working" = "idle") {
  let clock = Date.now(), afterPaste: (() => void) | undefined, inputWait: Promise<void> | undefined;
  const pane: HerdrPane = { pane_id: "fixture:p", terminal_id: "fixture:t", workspace_id: "fixture:w", tab_id: "fixture:tab", agent: "kiro", agent_status: status, revision: 0, focused: false, grid: { cols: 80, rows: 24 } };
  const snapshot = { panes: [pane], workspaces: [], tabs: [] } as unknown as SessionSnapshot;
  let process = { pid: 42001, name: "kiro", argv: ["kiro"] };
  let screen = "How can I help?\n> ";
  const input: string[] = [], keys: string[] = [], frames: ServerMessage[] = [];
  spyOn(herdr, "paneGet").mockImplementation(async () => ({ ...pane }));
  spyOn(herdr, "sessionSnapshot").mockImplementation(async () => snapshot);
  spyOn(herdr, "paneRead").mockImplementation(async () => ({ text: screen }) as Awaited<ReturnType<typeof herdr.paneRead>>);
  spyOn(herdr, "paneProcessInfo").mockImplementation(async () => ({ pane_id: pane.pane_id, shell_pid: 42000, foreground_processes: [process] }) as Awaited<ReturnType<typeof herdr.paneProcessInfo>>);
  spyOn(processStart, "processStartedAtAsync").mockResolvedValue(1000);
  const prompt = spyOn(herdr, "agentPrompt").mockImplementation(async (_pane, text, _socket, guard, confirm) => {
    if (confirm && !await confirm() || guard && !guard()) throw new herdr.HerdrError("cancelled", "fixture refused");
    input.push(text); if (inputWait) await inputWait;
  });
  spyOn(herdr, "paneSendText").mockImplementation(async (_pane, text, _socket, guard, confirm) => {
    if (confirm && !await confirm() || guard && !guard()) throw new herdr.HerdrError("cancelled", "fixture refused");
    input.push(text); afterPaste?.();
  });
  spyOn(herdr, "paneSendKeys").mockImplementation(async (_pane, chords, _socket, guard, confirm) => {
    if (confirm && !await confirm() || guard && !guard()) throw new herdr.HerdrError("cancelled", "fixture refused");
    keys.push(...chords);
  });
  const client = { data: connectionData({ deviceId: undefined, readOnly: false }), getBufferedAmount: () => 0, send: (text: string) => { frames.push(JSON.parse(text)); return 1; } } as Client;
  client.data.attached.set(pane.pane_id, { keepSize: true });
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <T,>(_id: string, task: () => T | Promise<T>): Promise<T> => { const next = tail.catch(() => {}).then(task); tail = next; return next; };
  const attachments = new Map();
  const submitText = createSubmitText({ options: { submitDelayMs: 0 }, lastTyped: new Map(), attachments, terminalAttach: async () => false, SUBMIT_DEADLINE_MS: 5000, TYPED_SETTLE_MS: 0, SUBMIT_DELAY_MS: 0, DRAFT_CLEAR_WAIT_MS: 0, DRAFT_CLEAR_POLL_MS: 0 });
  const clients = new Set([client]);
  const core = createPendingDelivery({ options: { submitDelayMs: 0 }, now: () => clock, clients, attachments,
    sight: () => ({ origin: null, pty: null, claim: null, write: () => { throw new Error("REST never writes a PTY"); }, facts: () => ({ attached: true, origin: true, sameAttachment: true, samePty: true, sameClaim: true, claimed: true, member: true, ready: true, held: false, currentHeld: false, mirror: true, cols: 80 }) }),
    serialize, lastTyped: new Map(), submitText, authorizeSocket: () => {}, clientSnapshot: async () => snapshot, omo: { sessionOf: () => null }, SUBMIT_DEADLINE_MS: 5000, SUBMIT_DELAY_MS: 0, TYPED_SETTLE_MS: 0 });
  const options = { sendPane: core.sendPane, pendingAction: core.pendingAction, pendingMessages: async (id: string) => core.listPending(id) };
  const post = async (path: string, body: unknown) => (await handlePaneRequest(new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body) }), new URL(`http://localhost${path}`), path, options))!;
  const send = async (request_id: string, delivery = "immediate", text = "hello") => {
    const response = await post("/api/pane/send", { pane_id: pane.pane_id, request_id, text, delivery });
    return { status: response.status, body: await response.json() as PaneSendResponse };
  };
  const act = async (pending_id: string, action: string) => { const response = await post("/api/pane/pending/action", { pane_id: pane.pane_id, pending_id, action }); return { status: response.status, body: await response.json() as PanePendingActionResponse }; };
  const settle = async () => { for (let n = 0; n < 8; n++) { const previous = tail; await previous; if (tail === previous) return; } throw new Error("fixture lane did not settle"); };
  return { core, pane, client, clients, frames, input, keys, prompt, send, act, post, settle, options, setClock: (value: number) => { clock = value; }, clock: () => clock,
    replace: () => { process = { pid: 42002, name: "kiro", argv: ["kiro"] }; }, screen: (value: string) => { screen = value; },
    afterPaste: (run: () => void) => { afterPaste = run; }, waitInput: (wait: Promise<void>) => { inputWait = wait; },
    turn: (next: "working" | "done") => { pane.agent_status = next; core.pending.status(pane.pane_id, next); core.drainPending(pane.pane_id); } };
}

describe("native pane sends with fake pane input", () => {
  it("batches three ask answers, retaining individual receipts through delivery", async () => {
    const f = fixture("working");
    const answer = (id: number) => appendFileMentions(`Q#${id}: Yes [ask:${id}]`, [{ path: `/fixture/.ovis/attach-report-${id}.pdf` }]);
    const started: number[] = [];
    const send = (id: number) => f.core.sendPane({ pane_id: f.pane.pane_id, request_id: "answer-" + id, text: answer(id), ask_answer: true, delivery: "queue",
      beforeWrite: () => { if (!started.includes(id)) started.push(id); },
    });
    const first = await send(1);
    const second = await send(2);
    expect(second.pending).toMatchObject({ answer_count: 2, id: first.pending_id! });
    const third = await send(3);
    const text = "Q#1: Yes [ask:1]\n@/fixture/.ovis/attach-report-1.pdf\nQ#2: Yes [ask:2]\n@/fixture/.ovis/attach-report-2.pdf\nQ#3: Yes [ask:3]\n@/fixture/.ovis/attach-report-3.pdf";
    expect(f.core.listPending(f.pane.pane_id)).toEqual([expect.objectContaining({ text, answer_count: 3 })]);
    expect(third.pending_id).toBe(first.pending_id);
    expect(await send(2)).toMatchObject({ duplicate: true, request_id: "answer-2", pending: { text } });
    expect(started).toEqual([]);
    f.afterPaste(() => expect(started).toEqual([1, 2, 3]));
    f.turn("done");
    await f.settle();
    expect(f.input).toEqual([`\x1b[200~${text} \x1b[201~`]);
    for (const id of [1, 2, 3]) {
      expect(await send(id)).toMatchObject({ duplicate: true, state: "sent", request_id: "answer-" + id, pending_id: first.pending_id! });
    }
    expect(f.input).toEqual([`\x1b[200~${text} \x1b[201~`]);
  });

  it("refuses a native answer before typing if its write record cannot be saved", async () => {
    const f = fixture();
    const beforeWrite = mock(() => { throw new Error("fixture write record unavailable"); });
    const send = await f.core.sendPane({
      pane_id: f.pane.pane_id, request_id: "answer", text: "Q#1: Yes [ask:1]",
      delivery: "queue", ask_answer: true, beforeWrite,
    });
    expect(beforeWrite).toHaveBeenCalledTimes(1);
    expect(send).toMatchObject({ ok: false, state: "refused" });
    expect(f.input).toEqual([]);
    expect(f.keys).toEqual([]);
  });

  it("isolates ordinary messages and a claimed answer even after a retry", async () => {
    const f = fixture("working");
    const send = (id: string) => f.core.sendPane({ pane_id: f.pane.pane_id, request_id: id, text: id, ask_answer: true, delivery: "queue" });
    const first = await send("a");
    const row = f.core.pending.get(REST_OWNER, f.pane.pane_id, first.pending_id!)!;
    expect(f.core.pending.claim(row, false)).toBe(true);
    expect(f.core.pending.appendAnswer(REST_OWNER, f.pane.pane_id, "b", row.identity)).toBeUndefined();
    f.core.pending.settle(row, { code: "pending_wait", message: "wait" }, false, true);
    await send("b");
    await f.send("ordinary", "queue", "ordinary");
    await send("c");
    expect(f.core.listPending(f.pane.pane_id).map((item) => item.text)).toEqual(["a", "b", "ordinary", "c"]);
  });

  it("reports withdrawal for each batched request and distinguishes an uncertain dismissal", async () => {
    const f = fixture("working");
    const send = (request_id: string) => f.core.sendPane({ pane_id: f.pane.pane_id, request_id, text: request_id, ask_answer: true, delivery: "queue" });
    const first = await send("a");
    await send("b");
    expect((await f.act(first.pending_id!, "discard")).body).toMatchObject({ ok: true, outcome: "discarded" });
    for (const requestId of ["a", "b"]) {
      expect(await f.core.peekPaneSend(f.pane.pane_id, requestId)).toMatchObject({ ok: false, state: "refused", code: "pending_discarded", request_id: requestId });
    }
    const next = await send("c");
    const item = f.core.pending.get(REST_OWNER, f.pane.pane_id, next.pending_id!)!;
    expect(f.core.pending.claim(item, false)).toBe(true);
    f.core.pending.settle(item, { code: "submit_changed", message: "Outcome unknown" }, true);
    expect(await f.core.peekPaneSend(f.pane.pane_id, "c")).toMatchObject({ pending: { state: "uncertain" } });
    expect(f.core.pending.discard(item)).toBe(true);
    const dismissed = await f.core.peekPaneSend(f.pane.pane_id, "c");
    expect(dismissed).toMatchObject({ ok: false, state: "uncertain" });
    expect(dismissed?.pending).toBeUndefined();
  });

  it("sends immediately through the shared composer, and replays the identical body", async () => {
    const f = fixture();
    const first = await f.send("one");
    expect(first.body).toMatchObject({ ok: true, state: "sent", duplicate: false });
    expect(f.prompt).toHaveBeenCalledTimes(1);
    expect(f.input).toEqual(["hello"]);
    expect((await f.send("one")).body).toEqual({ ...first.body, duplicate: true });
    expect(f.input).toHaveLength(1);
  });
  it("refuses a missing agent without typing into its shell", async () => {
    const f = fixture(); f.pane.agent = null;
    const first = await f.send("no-agent");
    expect(first.body).toMatchObject({ ok: false, state: "refused", code: "agent_not_ready" });
    expect((await f.send("no-agent")).body).toEqual({ ...first.body, duplicate: true });
    expect(f.input).toEqual([]); expect(f.keys).toEqual([]);
  });
  it("keeps several native rows per pane, separate from the first-message limit", async () => {
    const f = fixture();
    const one = await f.send("one", "hold"), two = await f.send("two", "hold");
    expect(one.body.state).toBe("held"); expect(two.body.state).toBe("held");
    expect(f.core.listPending(f.pane.pane_id).map((row) => row.request_id)).toEqual([-2, -4]);
    expect(f.input).toEqual([]);
  });
  it("coalesces concurrent identical requests and does not cancel a booked send with HTTP abort", async () => {
    const f = fixture();
    let release!: () => void;
    f.waitInput(new Promise<void>((resolve) => { release = resolve; }));
    const first = f.send("concurrent"), second = f.send("concurrent");
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(b.body).toEqual({ ...a.body, duplicate: true });
    expect(f.input).toHaveLength(1);
    const controller = new AbortController(); controller.abort();
    const request = new Request("http://localhost/api/pane/send", { method: "POST", signal: controller.signal, body: JSON.stringify({ pane_id: f.pane.pane_id, text: "after abort", request_id: "aborted" }) });
    const answer = await handlePaneRequest(request, new URL(request.url), "/api/pane/send", f.options);
    expect(await answer!.json()).toMatchObject({ state: "sent" });
  });
  it.each(["text", "delivery"])("conflicts when a retained ID changes %s", async (field) => {
    const f = fixture(); await f.send("same");
    const answer = await f.post("/api/pane/send", { pane_id: f.pane.pane_id, request_id: "same", text: field === "text" ? "other" : "hello", delivery: field === "delivery" ? "hold" : "immediate" });
    expect(answer.status).toBe(409); expect(await answer.json()).toMatchObject({ error: { code: "request_id_conflict" } });
    expect(f.input).toHaveLength(1);
  });
  it("types a queue request now when free, then delivers a busy queue exactly once at turn end", async () => {
    const f = fixture();
    expect((await f.send("free", "queue")).body).toMatchObject({ state: "sent", typed_now: true });
    expect(f.input).toEqual(["\u001b[200~hello\u001b[201~"]); expect(f.keys).toEqual(["Enter"]);
    f.turn("working");
    const busy = await f.send("busy", "queue", "next");
    expect(busy.body).toMatchObject({ state: "queued", pending: { client_request_id: "busy", agent_only: true } });
    expect(f.input).toHaveLength(1);
    f.turn("done"); await f.settle();
    expect(f.input).toHaveLength(2); expect(f.keys).toEqual(["Enter", "Enter"]);
    f.turn("done"); await f.settle(); expect(f.input).toHaveLength(2);
    expect((await f.send("busy", "queue", "next")).body).toEqual({ ...busy.body, duplicate: true });
  });
  it("holds without typing and exposes the native correlator in GET and WS replay", async () => {
    const f = fixture(); const sent = await f.send("held", "hold");
    expect(sent.body.state).toBe("held"); expect(f.input).toEqual([]);
    const url = new URL(`http://localhost/api/pane/pending?pane_id=${f.pane.pane_id}`);
    const read = await handlePaneRequest(new Request(url), url, url.pathname, f.options);
    expect(await read!.json()).toMatchObject({ messages: [{ client_request_id: "held", request_id: -2, state: "held" }] });
    f.core.attached(f.client, f.pane.pane_id);
    expect(f.frames.at(-1)).toMatchObject({ type: "pending-messages", messages: [{ client_request_id: "held" }] });
    f.turn("done"); await f.settle(); expect(f.input).toEqual([]);
  });
  it("allows native steer and discard, and rejects WS-owned rows", async () => {
    const f = fixture(); const held = await f.send("steer", "hold");
    expect((await f.act(held.body.pending_id!, "steer")).body).toMatchObject({ ok: true, outcome: "sent" });
    expect(f.keys).toEqual(["Enter"]);
    const second = await f.send("discard", "hold");
    expect((await f.act(second.body.pending_id!, "discard")).body).toMatchObject({ ok: true, outcome: "discarded" });
    f.core.pending.enqueue(f.client, f.pane.pane_id, 17, "WS draft", null, { agent: "kiro", terminalId: f.pane.terminal_id, session: null }, true);
    const row = f.core.listPending(f.pane.pane_id)[0]!;
    expect((await f.act(row.id, "discard"))).toMatchObject({ status: 403, body: { code: "pending_not_owned" } });
    expect((await f.act(row.id, "steer"))).toMatchObject({ status: 403, body: { code: "pending_not_owned" } });
  });
  it("serializes concurrent native steer actions and records the sent disposition", async () => {
    const f = fixture(); const held = await f.send("steer-race", "hold");
    const results = await Promise.all([f.act(held.body.pending_id!, "steer"), f.act(held.body.pending_id!, "steer")]);
    expect(results.map((result) => result.body)).toEqual([
      { ok: true, pending_id: held.body.pending_id!, outcome: "sent" },
      { ok: true, pending_id: held.body.pending_id!, outcome: "sent" },
    ]);
    expect(f.input).toHaveLength(1); expect(f.keys).toEqual(["Enter"]);
  });
  it("lets an attached Web connection send a native row using its own lease", async () => {
    const f = fixture("working");
    const beforeWrite = mock(() => {});
    const queued = await f.core.sendPane({ pane_id: f.pane.pane_id, request_id: "web", text: "hello", delivery: "queue", ask_answer: true, beforeWrite });
    expect(beforeWrite).not.toHaveBeenCalled();
    f.afterPaste(() => expect(beforeWrite).toHaveBeenCalled());
    await f.core.pendingFrames["pending-action"](f.client, { type: "pending-action", id: 20, pane_id: f.pane.pane_id, pending_id: queued.pending_id!, action: "steer" });
    expect(f.frames.at(-1)).toMatchObject({ type: "pending-result", ok: true }); expect(f.keys).toEqual(["Enter"]);
  });
  it("allows native discard of a first message without adopting its automatic authority", async () => {
    const f = fixture(); const row = f.core.pending.enqueue(FIRST_MESSAGE_OWNER, f.pane.pane_id, -1, "first", null, { agent: "kiro", terminalId: f.pane.terminal_id, session: null }, true);
    expect((await f.act(row.message.id, "discard")).body).toMatchObject({ outcome: "discarded" });
    expect(f.input).toEqual([]);
  });
  it("tells change listeners of each native row's queueing, hold, expiry and discard for its pane", async () => {
    const f = fixture("working");
    const changed: string[] = [];
    const unsubscribe = f.core.onPendingChange((paneId) => changed.push(paneId));
    const queued = await f.send("observed", "queue");
    expect(queued.body.state).toBe("queued");
    const afterQueue = changed.length;
    expect(afterQueue).toBeGreaterThan(0);
    const held = await f.send("observed-hold", "hold");
    expect(held.body.state).toBe("held");
    const afterHold = changed.length;
    expect(afterHold).toBeGreaterThan(afterQueue);
    f.setClock(f.clock() + 30 * 60 * 1000); f.core.expireRest();
    const afterExpiry = changed.length;
    expect(afterExpiry).toBeGreaterThan(afterHold);
    expect((await f.act(queued.body.pending_id!, "discard")).body).toMatchObject({ ok: true, outcome: "discarded" });
    expect(changed.length).toBeGreaterThan(afterExpiry);
    expect(new Set(changed)).toEqual(new Set([f.pane.pane_id]));
    unsubscribe();
    const seen = changed.length;
    expect((await f.act(held.body.pending_id!, "discard")).body).toMatchObject({ ok: true, outcome: "discarded" });
    expect(changed).toHaveLength(seen);
    expect(f.input).toEqual([]);
  });
  it("expires queued native messages to held after 30 minutes", async () => {
    const f = fixture("working"); const queued = await f.send("expires", "queue");
    f.setClock(f.clock() + 30 * 60 * 1000); f.core.expireRest();
    expect(f.core.listPending(f.pane.pane_id)).toMatchObject([{ state: "held", error: { code: "rest_queue_expired" } }]);
    f.turn("done"); await f.settle(); expect(f.input).toEqual([]);
    expect((await f.act(queued.body.pending_id!, "steer")).body.ok).toBe(true);
  });
  it("holds a queued row for a replacement process and never pastes it", async () => {
    const f = fixture("working"); await f.send("pinned", "queue"); f.replace();
    f.turn("done"); await f.settle();
    expect(f.input).toEqual([]); expect(f.core.listPending(f.pane.pane_id)).toMatchObject([{ state: "held", error: { code: "pending_target_changed" } }]);
  });
  it("withholds Enter after a process replacement during paste and never retries uncertain input", async () => {
    const f = fixture("working"); const queued = await f.send("partial", "queue"); f.afterPaste(f.replace);
    f.turn("done"); await f.settle();
    expect(f.input).toHaveLength(1); expect(f.keys).toEqual([]);
    expect(f.core.listPending(f.pane.pane_id)[0]?.state).toBe("uncertain");
    expect((await f.act(queued.body.pending_id!, "steer")).body.code).toBe("pending_uncertain");
    expect((await f.act(queued.body.pending_id!, "discard")).body.code).toBe("pending_uncertain");
    f.turn("done"); await f.settle(); expect(f.input).toHaveLength(1);
  });
  it("holds, never requeues, an automatic send whose pane was held during its screen check", async () => {
    const f = fixture("working"); await f.send("held-midway", "queue");
    spyOn(herdr, "paneRead").mockImplementation(async () => {
      f.core.holdPendingPane(f.pane.pane_id, { code: "pane_fixture_hold", message: "fixture hold" });
      return { text: "Password:" } as Awaited<ReturnType<typeof herdr.paneRead>>;
    });
    f.turn("done"); await f.settle();
    expect(f.input).toEqual([]);
    expect(f.core.listPending(f.pane.pane_id)).toMatchObject([{ state: "held", error: { code: "pane_fixture_hold" } }]);
  });
  it("automatically delivers without any Client, terminal sighting or PTY", async () => {
    const f = fixture("working"); f.clients.clear(); f.client.data.attached.clear();
    const queued = await f.send("no-client", "queue");
    expect(queued.body.state).toBe("queued");
    f.turn("done"); await f.settle();
    expect(f.input).toEqual(["\u001b[200~hello\u001b[201~"]); expect(f.keys).toEqual(["Enter"]);
  });
  it("withholds Enter if another turn starts after the automatic paste", async () => {
    const f = fixture("working"); await f.send("turn-race", "queue");
    f.afterPaste(() => f.turn("working")); f.turn("done"); await f.settle();
    expect(f.input).toHaveLength(1); expect(f.keys).toEqual([]);
    expect(f.core.listPending(f.pane.pane_id)[0]?.state).toBe("uncertain");
  });
  it("replays canonical text and default delivery without changing WS pending fields", async () => {
    const f = fixture(); const sent = await f.send("canonical");
    const replay = await f.post("/api/pane/send", { pane_id: f.pane.pane_id, request_id: "canonical", text: "hello\r\n", agent_only: true });
    expect(await replay.json()).toEqual({ ...sent.body, duplicate: true });
    await f.core.pendingFrames.submit(f.client, { type: "submit", id: 21, pane_id: f.pane.pane_id, text: "web", payload: "web", delivery: "hold" });
    expect(f.core.listPending(f.pane.pane_id)[0]).toEqual({ id: expect.any(String), request_id: 21, text: "web", state: "held", created_at: expect.any(String) });
  });
  it("refuses masked input without needing an attachment or PTY", async () => {
    const f = fixture(); delete f.pane.grid; f.screen("Password:");
    expect((await f.send("secret", "queue")).body).toMatchObject({ ok: false, state: "refused", code: "agent_blocked" });
    expect(f.input).toEqual([]);
  });
  it.each([
    [{ pane_id: 1 }, "missing_pane_id"], [{ pane_id: " " }, "missing_pane_id"],
    [{ request_id: "" }, "invalid_request_id"], [{ request_id: "a b" }, "invalid_request_id"], [{ request_id: "x".repeat(129) }, "invalid_request_id"], [{ request_id: 1 }, "invalid_request_id"],
    [{ text: 1 }, "missing_text"], [{ text: "" }, "invalid_submit_text"], [{ text: "\u001b[200~bad" }, "invalid_submit_text"], [{ text: "x".repeat(20001) }, "invalid_submit_text"],
    [{ delivery: "later" }, "invalid_delivery"], [{ delivery: null }, "invalid_delivery"], [{ agent_only: false }, "invalid_delivery"],
  ])("rejects malformed input before booking", async (change, code) => {
    const f = fixture();
    const response = await f.post("/api/pane/send", { pane_id: f.pane.pane_id, text: "hello", request_id: "valid", ...change });
    expect(response.status).toBe(400); expect(await response.json()).toMatchObject({ error: { code } }); expect(f.input).toEqual([]);
    expect((await f.send("valid")).body.duplicate).toBe(false);
  });
});

it("publishes pane_send through health and gates native routes for authentication, Origin and watch devices", async () => {
  const root = mkdtempSync(join(tmpdir(), "ovis-native-gates-"));
  const watch = "a".repeat(64);
  writeFileSync(join(root, "devices.json"), JSON.stringify({ gate_closed_at: new Date().toISOString(), devices: [{ id: "0123456789abcdef", label: "Fixture", role: "watch", token_hash: createHash("sha256").update(watch).digest("hex"), created_at: new Date().toISOString(), last_seen_at: null }] }));
  const server = createServer({ port: 0, stateDir: root, token: "native-fixture", sidecar: false, terminalAttach: false });
  const base = `http://localhost:${server.port}`;
  const send = spyOn(server.context.services.core, "sendPane").mockResolvedValue({ ok: true, request_id: "id", pane_id: "fixture:p", state: "sent", duplicate: false });
  const action = spyOn(server.context.services.core, "pendingAction").mockResolvedValue({ ok: true, pending_id: "row", outcome: "discarded" });
  let socket: WebSocket | undefined;
  try {
    for (const [path, body] of [["/api/pane/send", { pane_id: "fixture:p", text: "hello", request_id: "id" }], ["/api/pane/pending/action", { pane_id: "fixture:p", pending_id: "row", action: "discard" }]] as const) {
      const post = (headers: HeadersInit) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
      expect((await post({})).status).toBe(401);
      expect((await post({ authorization: "Bearer native-fixture", origin: "https://wrong.invalid" })).status).toBe(403);
      expect((await post({ cookie: `ovis_device=${watch}` })).status).toBe(403);
      expect(send).not.toHaveBeenCalled(); expect(action).not.toHaveBeenCalled();
      expect((await post({ authorization: "Bearer native-fixture" })).status).toBe(200);
      send.mockClear(); action.mockClear();
      expect(dispatchMutationRegistered("POST", path)).toBe(true); expect(accountRouteAction("POST", path)).toEqual({ action: "drive" });
    }
    spyOn(herdr, "ping").mockResolvedValue({ version: "fixture", terminal_attach: false } as Awaited<ReturnType<typeof herdr.ping>>);
    for (const suffix of ["", "?scope=bridge"]) {
      const health = await fetch(base + "/api/health" + suffix, { headers: { authorization: "Bearer native-fixture" } });
      expect(health.status).toBe(200);
      expect((await health.json() as { features: string[] }).features).toContain("pane_send");
    }
    socket = new WebSocket(base.replace("http", "ws") + "/ws", { headers: { authorization: "Bearer native-fixture" } } as unknown as string[]);
    const features = await new Promise<string[]>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("No feature frame")), 3000);
      socket!.onmessage = (event) => { const frame = JSON.parse(String(event.data)); if (frame.type === "features") { clearTimeout(timeout); resolve(frame.features); } };
    });
    expect(features).not.toContain("pane_send");
    expect(features).not.toContain("pane-send");
  } finally { socket?.close(); await server.stop(); rmSync(root, { recursive: true, force: true }); }
});
