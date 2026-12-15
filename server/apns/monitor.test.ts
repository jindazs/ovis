import { expect, it } from "bun:test";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApnsMonitor } from "./monitor.ts";
import { device, fixture, report } from "./apns.test-helpers.ts";
import { ApnsDevices, parseSettings } from "./devices.ts";
import { deviceMark, usageKey } from "./usage-alerts.ts";

it("stores private registrations, defaults, enforces 20 devices and revokes owners", () => {
  const f = fixture();
  try {
    const store = new ApnsDevices(f.root);
    for (let i = 0; i < 20; i++) expect(store.upsert({ ...device({}, i.toString(16).padStart(64, "0")), device_id: String(i) })).toBe(true);
    expect(store.upsert(device())).toBe(false);
    expect(store.upsert({ ...store.list()[0]!, updated_at: 4 })).toBe(true);
    expect(new ApnsDevices(f.root).list()).toHaveLength(20);
    store.revokeDevice("0");
    expect(new ApnsDevices(f.root).list()).toHaveLength(19);
    if (process.platform !== "win32") expect(statSync(join(f.root, "apns-devices.json")).mode & 0o777).toBe(0o600);
    expect(parseSettings(undefined)).toEqual({ enabled: true, warning_enabled: true, warning_percent: 95, warning_percents: [95], all_accounts_only: true, card_approval_enabled: true, chat_enabled: true, chat_preview: true, limit_enabled: true, reset_enabled: false, language: "en" });
    for (const settings of [null, [], { enabled: 1 }, { warning_percent: 49 }, { warning_percent: 100 }, { warning_percent: 90.5 }, { language: "fr" }]) expect(parseSettings(settings)).toBeNull();
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
it("persists successful delivery across restart, retries failure next tick and preserves baseline", async () => {
  const f = fixture();
  let monitor: ApnsMonitor | undefined;
  let sent = 0;
  let succeed = false;
  let used = 95;
  const reads: boolean[] = [];
  const options = { stateDir: f.root, config: f.config, usage: { report: async (refresh: boolean) => { reads.push(refresh); return report(used, null); } }, send: async () => { sent++; return { delivered: succeed, status: succeed ? 200 : 503 }; } };
  try {
    monitor = new ApnsMonitor(options);
    monitor.devices.upsert(device());
    monitor.changed();
    await monitor.tick();
    expect(sent).toBe(1);
    succeed = true;
    await monitor.tick();
    expect(sent).toBe(2);
    await monitor.stop();
    monitor = new ApnsMonitor(options);
    await monitor.tick();
    expect(sent).toBe(2);
    used = 100;
    await monitor.tick();
    expect(sent).toBe(3);
    expect(reads.every(refresh => refresh === false)).toBe(true);
    const saved = readFileSync(join(f.root, "apns-usage-state.json"), "utf8");
    expect(saved).not.toContain(device().token);
    expect(saved).not.toContain("account");
    if (process.platform !== "win32") expect(statSync(join(f.root, "apns-usage-state.json")).mode & 0o777).toBe(0o600);
  } finally { await monitor?.stop(); rmSync(f.root, { recursive: true, force: true }); }
});
it("runs only configured with devices, serializes ticks, and stops without sending late reports", async () => {
  const f = fixture();
  let reads = 0;
  let sends = 0;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const options = { stateDir: f.root, config: f.config, usage: { report: async () => { reads++; await waiting; return report(100); } }, send: async () => { sends++; return { delivered: true }; } };
  let monitor = new ApnsMonitor({ ...options, config: { configured: false, reason: "not_configured" } });
  try {
    monitor.devices.upsert(device()); monitor.changed(); await monitor.tick();
    expect(reads).toBe(0);
    await monitor.stop();
    monitor.devices.remove(device().token);
    monitor = new ApnsMonitor(options);
    await monitor.tick(); expect(reads).toBe(0);
    monitor.devices.upsert(device()); monitor.changed();
    const first = monitor.tick();
    expect(monitor.tick()).toBe(first);
    expect(reads).toBe(1);
    const stopping = monitor.stop();
    release(); await stopping;
    expect(sends).toBe(0);
  } finally { release(); await monitor.stop(); rmSync(f.root, { recursive: true, force: true }); }
});
it("removes APNs-invalid registrations, rate limits tests, and checks revoked owners before sending", async () => {
  for (const [status, reason] of [[410, "Unregistered"], [400, "BadDeviceToken"], [400, "DeviceTokenNotForTopic"]] as const) {
    const f = fixture();
    const monitor = new ApnsMonitor({ stateDir: f.root, config: f.config, usage: { report: async () => ({ providers: [] }) }, send: async () => ({ delivered: false, status, reason }), now: () => 0 });
    try {
      monitor.devices.upsert(device());
      expect(await monitor.test(monitor.devices.get(device().token)!)).toEqual({ delivered: false, status, reason });
      expect(monitor.devices.list()).toHaveLength(0);
      expect(new ApnsDevices(f.root).list()).toHaveLength(0);
    } finally { await monitor.stop(); rmSync(f.root, { recursive: true, force: true }); }
  }
  const f = fixture();
  let sent = 0;
  const monitor = new ApnsMonitor({ stateDir: f.root, config: f.config, usage: { report: async () => report(100) }, send: async () => { sent++; return { delivered: true }; }, now: () => 0 });
  try {
    const row = device(); monitor.devices.upsert(row);
    await monitor.test(row);
    expect(await monitor.test(row)).toBe("rate_limited");
    monitor.ownerLive = () => false;
    await monitor.tick(); expect(sent).toBe(1);
    monitor.revokeDevice("paired");
    expect(monitor.devices.list()).toHaveLength(1);
  } finally { await monitor.stop(); rmSync(f.root, { recursive: true, force: true }); }
});
it("refuses malformed state instead of silently resending after losing dedupe", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, "apns-usage-state.json"), "not json", { mode: 0o600 });
    expect(() => new ApnsMonitor({ stateDir: f.root, config: f.config, usage: { report: async () => report(100) }, send: async () => ({ delivered: true }) })).toThrow("apns: invalid state document");
    writeFileSync(join(f.root, "apns-usage-state.json"), JSON.stringify({ windows: { bad: {} } }));
    expect(() => new ApnsMonitor({ stateDir: f.root, config: f.config, usage: { report: async () => report(100) } })).toThrow("apns: invalid usage state");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

it("drops provider-wide state on load while preserving account-scoped delivery marks", async () => {
  const f = fixture();
  const input = report(95, null);
  const key = usageKey(input.providers[0]!, "session");
  const second = device({}, "cd".repeat(32));
  const legacy = { cycle: 3, observedAt: 0, used: 95.8, resetsAt: null, reachedLimit: true,
    notified: { [deviceMark(device().token)]: ["warning"], [deviceMark(second.token)]: ["limit", "warning"] } };
  writeFileSync(join(f.root, "apns-usage-state.json"), JSON.stringify({ windows: { "claude:session": legacy, [key]: legacy } }), { mode: 0o600 });
  let sent = 0;
  const monitor = new ApnsMonitor({ stateDir: f.root, config: f.config, usage: { report: async () => input }, now: () => 1, send: async () => { sent++; return { delivered: true }; } });
  try {
    monitor.devices.upsert(device());
    monitor.devices.upsert(second);
    await monitor.tick();
    expect(sent).toBe(0);
    const saved = JSON.parse(readFileSync(join(f.root, "apns-usage-state.json"), "utf8"));
    expect(saved.version).toBe(2);
    expect(Object.values(saved.windows[key].notified)).toEqual([{ level: 95, cycle: 3 }, { level: 100, cycle: 3 }]);
    expect(Object.keys(saved.windows)).toEqual([key]);
  } finally { await monitor.stop(); rmSync(f.root, { recursive: true, force: true }); }
});

it("normalizes legacy and multiple thresholds and rejects invalid settings", () => {
  expect(parseSettings({ warning_percent: 90 })?.warning_percents).toEqual([90]);
  expect(parseSettings({ warning_percents: [99, 50, 90] })).toMatchObject({ warning_percent: 50, warning_percents: [50, 90, 99] });
  for (const warning_percents of [null, [], [95, 95], [50, 60, 70, 80], [49], [100], [90.1], ["95"]]) expect(parseSettings({ warning_percents })).toBeNull();
  for (const key of ["card_approval_enabled", "chat_enabled", "chat_preview", "all_accounts_only"]) expect(parseSettings({ [key]: 1 })).toBeNull();
});
