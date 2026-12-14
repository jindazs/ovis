import { expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICE_COOKIE } from "./auth.ts";
import { DeviceStore } from "./devices.ts";
import { createServer } from "./index.ts";
import { accountReadAllowed } from "./account/account-row-rights.ts";
import { DISPATCH_READS } from "./dispatch-routes.ts";
import type { HerdrPane, PaneSendResponse, SessionSnapshot } from "../shared/protocol.ts";
import * as herdr from "./herdr/client.ts";
import * as processStart from "./process-start.ts";

/** the events of a stream as they come, parsed from its SSE text */
function follow(response: Response) {
  const body = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const pump = (async () => {
    for (;;) {
      const { value, done } = await body.read().catch(() => ({ value: undefined, done: true as const }));
      if (done) return;
      text += decoder.decode(value, { stream: true });
    }
  })();
  const blocks = () => text.split("\n\n").slice(0, -1);
  const events = () => blocks().flatMap((block) => {
    const name = /^event: (.+)$/m.exec(block)?.[1];
    const data = /^data: (.+)$/m.exec(block)?.[1];
    return name ? [{ id: /^id: (.+)$/m.exec(block)?.[1], event: name, data: data === undefined ? undefined : JSON.parse(data) as Record<string, unknown> }] : [];
  });
  return {
    text: () => text,
    events,
    async until<T>(found: () => T | undefined, ms = 5000): Promise<T> {
      const deadline = Date.now() + ms;
      for (;;) {
        const value = found();
        if (value !== undefined) return value;
        if (Date.now() > deadline) throw new Error(`not seen in time; stream so far: ${text}`);
        await Bun.sleep(10);
      }
    },
    cancel: async () => { await body.cancel(); await pump; },
  };
}

it("serves GET /api/events to readers, tells board changes, keeps alive, and enforces its limit", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "ovis-change-events-"));
  const store = new DeviceStore(stateDir);
  const watch = store.pair(store.startPairing().code, "Fixture watch", "watch")!;
  store.match(watch.token);
  const server = createServer({ port: 0, hostname: "127.0.0.1", stateDir, token: "fictional-events-owner", tailscaleOwner: null, machines: false, sidecar: false,
    changeEvents: { maxStreams: 2, keepAliveMs: 50, coalesceMs: 20 } });
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { authorization: "Bearer fictional-events-owner", "content-type": "application/json" };
  const streams: Array<ReturnType<typeof follow>> = [];
  try {
    // capability, alongside the features older clients already read
    const health = await (await fetch(`${base}/api/health`, { headers })).json() as { features: string[] };
    expect(health.features).toEqual(expect.arrayContaining(["pane_image_delete", "apns_usage_alerts", "usage_alert_settings", "chat_push", "change_events"]));
    // registered as a read, for an account's devices too, and asked with a token like the dashboard
    expect(DISPATCH_READS.has("/api/events")).toBe(true);
    expect(accountReadAllowed("GET", "/api/events")).toBe(true);
    expect((await fetch(`${base}/api/events`)).status).toBe(401);
    expect((await fetch(`${base}/api/events`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${base}/api/events?topics=nope`, { headers })).status).toBe(400);
    expect((await fetch(`${base}/api/events?${Array.from({ length: 17 }, (_, i) => `pane_id=p${i}`).join("&")}`, { headers })).status).toBe(400);

    // a watching device reads it as it reads the dashboard
    const watched = await fetch(`${base}/api/events?topics=dashboard`, { headers: { cookie: `${DEVICE_COOKIE}=${watch.token}` } });
    expect(watched.status).toBe(200);
    expect(watched.headers.get("content-type")).toStartWith("text/event-stream");
    expect(watched.headers.get("cache-control")).toBe("no-store");
    expect(watched.headers.get("x-accel-buffering")).toBe("no");
    const viewer = follow(watched);
    streams.push(viewer);

    const owner = follow(await fetch(`${base}/api/events?pane_id=w1:p1`, { headers }));
    streams.push(owner);
    const ready = await owner.until(() => owner.events().find((event) => event.event === "ready"));
    expect(owner.text()).toStartWith("retry: 3000\n\n");
    expect(ready).toMatchObject({ id: "1", data: { topics: ["dashboard", "conversation", "pending"], conversations: [{ pane_id: "w1:p1" }], pending: [{ pane_id: "w1:p1" }] } });
    const first = (ready.data!["dashboard"] as { signature: string }).signature;
    expect(first).toBeString();

    // the limit (2 here) refuses a third
    const refused = await fetch(`${base}/api/events`, { headers });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: { code: "too_many_event_streams" } });

    // a card made through the board tells both streams, with a new signature
    const made = await fetch(`${base}/api/kanban/cards`, { method: "POST", headers, body: JSON.stringify({ title: "Events fixture" }) });
    expect(made.status).toBe(201);
    const changed = await owner.until(() => owner.events().find((event) => event.event === "dashboard-changed"));
    expect(changed.data!["signature"]).not.toBe(first);
    await viewer.until(() => viewer.events().find((event) => event.event === "dashboard-changed"));
    // and the dashboard a client refetches is still the one it knew
    expect((await fetch(`${base}/api/kanban/dashboard`, { headers })).status).toBe(200);

    await owner.until(() => owner.text().includes(": keep-alive\n\n") ? true : undefined);

    // a client that leaves frees its place
    await viewer.cancel();
    const deadline = Date.now() + 5000;
    let reopened: Response | null = null;
    while (reopened === null) {
      const response = await fetch(`${base}/api/events?topics=pending`, { headers });
      if (response.status === 200) reopened = response;
      else {
        await response.body?.cancel();
        if (Date.now() > deadline) throw new Error(`a left stream kept its place: ${response.status}`);
        await Bun.sleep(25);
      }
    }
    streams.push(follow(reopened));
  } finally {
    for (const stream of streams) await stream.cancel().catch(() => {});
    await server.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

it("tells pending-changed for a native REST row sent to a fake pane, and its discard", async () => {
  // a fake pane with an agent at work: every herdr read is a fixture and every input call fails the test
  const pane: HerdrPane = { pane_id: "fixture:p", terminal_id: "fixture:t", workspace_id: "fixture:w", tab_id: "fixture:tab", agent: "kiro", agent_status: "working", revision: 0, focused: false, grid: { cols: 80, rows: 24 } };
  const snapshot = { panes: [pane], workspaces: [], tabs: [] } as unknown as SessionSnapshot;
  const spies = [
    spyOn(herdr, "paneGet").mockImplementation(async () => ({ ...pane })),
    spyOn(herdr, "sessionSnapshot").mockImplementation(async () => snapshot),
    spyOn(herdr, "paneRead").mockImplementation(async () => ({ text: "> " }) as Awaited<ReturnType<typeof herdr.paneRead>>),
    spyOn(herdr, "paneProcessInfo").mockImplementation(async () => ({ pane_id: pane.pane_id, shell_pid: 42000, foreground_processes: [{ pid: 42001, name: "kiro", argv: ["kiro"] }] }) as Awaited<ReturnType<typeof herdr.paneProcessInfo>>),
    spyOn(processStart, "processStartedAtAsync").mockResolvedValue(1000),
    spyOn(herdr, "agentPrompt").mockImplementation(async () => { throw new Error("a queued row must not be typed"); }),
    spyOn(herdr, "paneSendText").mockImplementation(async () => { throw new Error("a queued row must not be typed"); }),
    spyOn(herdr, "paneSendKeys").mockImplementation(async () => { throw new Error("a queued row must not be typed"); }),
  ];
  const stateDir = mkdtempSync(join(tmpdir(), "ovis-change-events-send-"));
  const server = createServer({ port: 0, hostname: "127.0.0.1", stateDir, token: "fictional-events-owner", tailscaleOwner: null, machines: false, sidecar: false, terminalAttach: false,
    changeEvents: { coalesceMs: 10 } });
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { authorization: "Bearer fictional-events-owner", "content-type": "application/json" };
  const stream = follow(await fetch(`${base}/api/events?topics=pending&pane_id=${encodeURIComponent(pane.pane_id)}`, { headers }));
  try {
    await stream.until(() => stream.events().find((event) => event.event === "ready"));
    const sent = await fetch(`${base}/api/pane/send`, { method: "POST", headers, body: JSON.stringify({ pane_id: pane.pane_id, request_id: "events-fixture", text: "hello", delivery: "hold" }) });
    const body = await sent.json() as PaneSendResponse;
    expect(body).toMatchObject({ ok: true, state: "held" });
    const told = await stream.until(() => stream.events().find((event) => event.event === "pending-changed"));
    expect(told.data).toEqual({ pane_id: pane.pane_id });
    const count = () => stream.events().filter((event) => event.event === "pending-changed").length;
    const before = count();
    const discarded = await fetch(`${base}/api/pane/pending/action`, { method: "POST", headers, body: JSON.stringify({ pane_id: pane.pane_id, pending_id: body.pending_id, action: "discard" }) });
    expect(await discarded.json()).toMatchObject({ ok: true, outcome: "discarded" });
    await stream.until(() => count() > before ? true : undefined);
  } finally {
    await stream.cancel().catch(() => {});
    await server.stop();
    for (const spy of spies) spy.mockRestore();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
