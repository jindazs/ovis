import { expect, it } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fixture, device } from "./apns/apns.test-helpers.ts";
import { DeviceStore } from "./devices.ts";
import { DEVICE_COOKIE } from "./auth.ts";
import { createServer } from "./index.ts";
import { UsageService } from "./usage.ts";
import { dispatchMutationRegistered } from "./dispatch-routes.ts";
import { accountRouteAction } from "./account/account-row-rights.ts";

const token = device().token;
const guard = { "content-type": "application/json", "x-herdr-machine": "1" };
const body = { token, environment: "sandbox" };

it("exposes additive authenticated APNs routes, validates registration, and refuses watch/foreign origins", async () => {
  const f = fixture();
  const store = new DeviceStore(f.root);
  const watch = store.pair(store.startPairing().code, "Fixture watch", "watch")!;
  store.match(watch.token);
  const paired = store.pair(store.startPairing().code, "Fixture drive", "drive")!;
  store.match(paired.token);
  const usage = new UsageService();
  usage.report = async () => ({ providers: [] });
  let sent = 0;
  const server = createServer({ port: 0, hostname: "127.0.0.1", stateDir: f.root, token: "fictional-apns-owner", tailscaleOwner: null, machines: false, sidecar: false, usage,
    apns: { config: f.config, send: async () => { sent++; return { delivered: true, status: 200 }; } } });
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { ...guard, authorization: "Bearer fictional-apns-owner" };
  const call = (path: string, method = "GET", value?: unknown, headers: Record<string, string> = auth) => fetch(`${base}/api/apns/${path}`, { method, headers, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
  try {
    for (const [path, method, value] of [["status", "GET", undefined], ["settings", "PATCH", { token, settings: {} }], ["devices", "POST", body], ["devices", "DELETE", { token }], ["test", "POST", { token }]] as const) {
      expect((await call(path, method, value, guard)).status).toBe(401);
      if (method !== "GET") expect((await call(path, method, value, { ...guard, cookie: `${DEVICE_COOKIE}=${watch.token}` })).status).toBe(403);
    }
    expect((await call("devices", "POST", body, { ...auth, origin: "https://foreign.invalid" })).status).toBe(403);
    expect(await (await call("status")).json()).toMatchObject({ configured: true, topic: f.config.topic, registered: false, devices: 0 });
    expect((await call("test", "POST", { token })).status).toBe(404);
    const settingsPath = `settings?token=${token}`;
    const patch = (settings: unknown) => call("settings", "PATCH", { token, settings });
    expect((await call(settingsPath)).status).toBe(404);
    expect((await patch({})).status).toBe(404);
    for (const invalid of [{ ...body, token: "bad" }, { ...body, environment: "development" }, { ...body, bundle_id: "wrong.bundle" }, { ...body, settings: { warning_percent: 100 } }, { ...body, settings: { enabled: "yes" } }, { ...body, settings: null }]) expect((await call("devices", "POST", invalid)).status).toBe(400);
    expect((await fetch(`${base}/api/apns/devices`, { method: "POST", headers: auth, body: "{" })).status).toBe(400);
    expect((await call("devices", "POST", body)).status).toBe(200);
    expect(await (await call(`status?token=${token.toUpperCase()}`)).json()).toMatchObject({ registered: true, devices: 1 });
    expect((await call("status?token=bad")).status).toBe(400);
    const other = { ...guard, cookie: `${DEVICE_COOKIE}=${paired.token}` };
    expect(await (await call(`status?token=${token}`, "GET", undefined, other)).json()).toMatchObject({ registered: false, devices: 0 });
    expect((await call(settingsPath, "GET", undefined, other)).status).toBe(403);
    expect((await call("settings", "PATCH", { token, settings: {} }, other)).status).toBe(403);
    expect((await call(settingsPath, "GET", undefined, { ...guard, cookie: `${DEVICE_COOKIE}=${watch.token}` })).status).toBe(403);
    expect(await (await call(settingsPath)).json()).toMatchObject({ settings: { card_approval_enabled: true, warning_percents: [95] } });
    expect((await patch({ warning_percents: [] })).status).toBe(400);
    expect((await patch({ card_approval_enabled: 1 })).status).toBe(400);
    const extra = { card_approval_enabled: false, chat_enabled: false, chat_preview: false, all_accounts_only: false };
    expect(await (await patch({ ...extra, language: "ja", warning_percents: [95, 80] })).json()).toMatchObject({ settings: { warning_percents: [80, 95], warning_percent: 80 } });
    expect(await (await patch({ enabled: false })).json()).toMatchObject({ settings: { ...extra, language: "ja", enabled: false } });
    expect(await (await call("devices", "POST", body)).json()).toMatchObject({ settings: { ...extra, language: "en", enabled: true, warning_percents: [80, 95] } });
    await call("devices", "POST", { ...body, settings: { warning_percent: 90 } });
    expect(await (await call(`status?token=${token}`)).json()).toMatchObject({ settings: { ...extra, warning_percents: [90] } });
    expect((await call("devices", "POST", body, other)).status).toBe(403);
    expect((await call("devices", "DELETE", { token }, other)).status).toBe(403);
    expect((await call("test", "POST", { token }, other)).status).toBe(403);
    const tested = await call("test", "POST", { token });
    expect(await tested.json()).toEqual({ delivered: true, status: 200 });
    expect(sent).toBe(1);
    expect((await call("test", "POST", { token })).status).toBe(429);
    expect((await call("devices", "DELETE", { token })).status).toBe(204);
    expect((await call("devices", "DELETE", { token })).status).toBe(204);
    expect(await (await call("status")).json()).toMatchObject({ registered: false, devices: 0 });
    // Existing native-client reads and health keep their contracts.
    const health = await fetch(`${base}/api/health`, { headers: auth });
    expect(await health.json()).toMatchObject({ ok: true, features: expect.arrayContaining(["pane_image_delete", "apns_usage_alerts"]), auth: expect.any(Object), web_ui: { boot_id: expect.any(String) } });
    expect(await (await fetch(`${base}/api/usage`, { headers: auth })).json()).toMatchObject({ providers: [] });
    expect((await fetch(`${base}/api/preferences`, { headers: auth })).status).toBe(200);
    const logs = readFileSync(join(f.root, "http-requests.jsonl"), "utf8");
    expect(logs.includes(token)).toBe(false);
    for (const [method, path] of [["PATCH", "/api/apns/settings"], ["POST", "/api/apns/devices"], ["DELETE", "/api/apns/devices"], ["POST", "/api/apns/test"]]) {
      expect(dispatchMutationRegistered(method!, path!)).toBe(true);
      expect(accountRouteAction(method!, path!)).toEqual({ action: "push_subscribe" });
    }
  } finally { await server.stop(); rmSync(f.root, { recursive: true, force: true }); }
});
it("stores registrations before configuration, bounds devices at 20, and reports test unavailable", async () => {
  const f = fixture();
  const usage = new UsageService(); usage.report = async () => { throw new Error("must not poll unconfigured APNs"); };
  const server = createServer({ port: 0, hostname: "127.0.0.1", stateDir: f.root, token: "fictional-apns-owner", tailscaleOwner: null, machines: false, sidecar: false, usage,
    apns: { config: { configured: false, reason: "not_configured" } } });
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { ...guard, authorization: "Bearer fictional-apns-owner" };
  try {
    for (let i = 0; i < 20; i++) expect((await fetch(`${base}/api/apns/devices`, { method: "POST", headers, body: JSON.stringify({ ...body, token: i.toString(16).padStart(64, "0") }) })).status).toBe(200);
    expect((await fetch(`${base}/api/apns/devices`, { method: "POST", headers, body: JSON.stringify(body) })).status).toBe(409);
    const status = await (await fetch(`${base}/api/apns/status`, { headers })).json();
    expect(status).toMatchObject({ configured: false, reason: "not_configured", registered: true, devices: 20 });
    const health = await (await fetch(`${base}/api/health`, { headers })).json();
    expect(health).toMatchObject({ ok: true, features: expect.arrayContaining(["pane_image_delete", "apns_usage_alerts"]) });
    expect((await fetch(`${base}/api/apns/test`, { method: "POST", headers, body: JSON.stringify({ token: "0".repeat(64) }) })).status).toBe(503);
  } finally { await server.stop(); rmSync(f.root, { recursive: true, force: true }); }
});
it("removes a paired owner's APNs registrations when their Ovis device is revoked", async () => {
  const f = fixture();
  const store = new DeviceStore(f.root);
  const paired = store.pair(store.startPairing().code, "Fixture phone", "drive")!;
  store.match(paired.token);
  const usage = new UsageService(); usage.report = async () => ({ providers: [] });
  const server = createServer({ port: 0, hostname: "127.0.0.1", stateDir: f.root, token: "fictional-apns-owner", tailscaleOwner: null, machines: false, sidecar: false, usage,
    apns: { config: f.config, send: async () => ({ delivered: true }) } });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    expect((await fetch(`${base}/api/apns/devices`, { method: "POST", headers: { ...guard, cookie: `${DEVICE_COOKIE}=${paired.token}` }, body: JSON.stringify(body) })).status).toBe(200);
    expect((await fetch(`${base}/api/devices/${paired.device.id}`, { method: "DELETE", headers: { ...guard, authorization: "Bearer fictional-apns-owner" } })).status).toBe(204);
    expect(JSON.parse(readFileSync(join(f.root, "apns-devices.json"), "utf8"))).toEqual([]);
  } finally { await server.stop(); rmSync(f.root, { recursive: true, force: true }); }
});
