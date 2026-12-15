import { join } from "node:path";
import type { UsageReport } from "../../shared/usage.ts";
import type { ApnsDelivery, ApnsStatus } from "../../shared/apns.ts";
import { writePrivateState } from "../private-state.ts";
import { ApnsDevices, readPrivateDocument, type ApnsDevice } from "./devices.ts";
import { loadApnsConfig, type ApnsConfig } from "./config.ts";
import { ApnsClient, invalidDevice, type ApnsSend } from "./client.ts";
import { notification, type ApnsNotification } from "./notifications.ts";
import { emptyUsageState, evaluateUsage, markDelivered, deviceMark, type UsageState } from "./usage-alerts.ts";

export class ApnsMonitor {
  readonly devices: ApnsDevices;
  readonly config: ApnsConfig;
  private state: UsageState;
  private path: string;
  private client: ApnsClient | undefined;
  private send: ApnsSend | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> | undefined;
  private stopped = false;
  private tests = new Map<string, number>();
  constructor(private options: { stateDir: string; usage: { report(refresh: boolean): Promise<UsageReport> }; config?: ApnsConfig; send?: ApnsSend; now?: () => number }) {
    this.config = options.config ?? loadApnsConfig(options.stateDir);
    this.devices = new ApnsDevices(options.stateDir);
    this.path = join(options.stateDir, "apns-usage-state.json");
    const saved = readPrivateDocument(this.path);
    this.state = saved === undefined ? emptyUsageState() : loadUsageState(saved);
    if (this.config.configured) { this.client = new ApnsClient(this.config, this.now); this.send = options.send ?? this.client.send; }
  }
  private now = () => (this.options.now ?? Date.now)();
  status(owner: string | null | undefined, token?: string | null): ApnsStatus {
    const rows = this.devices.list().filter(row => owner !== undefined && row.device_id === owner);
    const settings = rows.find(row => row.token === token)?.settings;
    return { ...(settings && { settings }), configured: this.config.configured, ...(this.config.configured ? { topic: this.config.topic } : { reason: this.config.reason }),
      environments: ["production", "sandbox"], ...(owner === undefined ? {} : { registered: token ? rows.some(row => row.token === token) : rows.length > 0, devices: rows.length }) };
  }
  changed(): void {
    const live = new Set(this.devices.list().map(row => deviceMark(row.token)));
    for (const window of Object.values(this.state.windows)) for (const mark of Object.keys(window.notified)) if (!live.has(mark)) delete window.notified[mark];
    if (!this.stopped && this.config.configured && this.devices.list().length) {
      if (!this.timer) {
        this.timer = setInterval(() => { void this.tick(); }, 120_000);
        this.timer.unref();
        void this.tick();
      }
    } else { clearInterval(this.timer); this.timer = undefined; }
  }
  revokeDevice(id: string): void { this.devices.revokeDevice(id); this.changed(); }
  /** No overlapping polls, and no refresh=true: UsageService owns freshness and upstream backoff. */
  tick(): Promise<void> {
    if (this.running) return this.running;
    if (this.stopped || !this.send || !this.devices.list().length) return Promise.resolve();
    this.running = this.poll().catch(() => { console.warn("apns: monitor tick failed"); }).finally(() => { this.running = undefined; });
    return this.running;
  }
  private async poll(): Promise<void> {
    const report = await this.options.usage.report(false);
    if (this.stopped) return;
    const now = this.now();
    const evaluated = evaluateUsage(this.state, report, this.devices.list(), now);
    this.state = evaluated.state;
    // Persist the cycle baseline before delivery; a failed write must never send an untracked reset.
    writePrivateState(this.path, this.state);
    for (const event of evaluated.events) {
      if (this.stopped) return;
      const row = this.devices.get(event.token);
      if (!row || !this.ownerLive(row)) continue;
      const result = await this.deliver(row, notification(event, now, row.settings.language));
      if (result.delivered && this.devices.get(row.token) === row) {
        markDelivered(this.state, event);
        writePrivateState(this.path, this.state);
      }
    }
  }
  /** Rechecked against the authoritative Ovis registry immediately before every delivery. */
  ownerLive: (device: ApnsDevice) => boolean = () => true;
  deliverChat(message: (settings: ApnsDevice["settings"]) => ApnsNotification) {
    return this.broadcast("chat_enabled", message);
  }
  deliverCard(message: (settings: ApnsDevice["settings"]) => ApnsNotification) {
    return this.broadcast("card_approval_enabled", message);
  }
  private async broadcast(setting: "chat_enabled" | "card_approval_enabled", message: (settings: ApnsDevice["settings"]) => ApnsNotification): Promise<void> {
    for (const row of this.devices.list()) {
      if (!this.send || this.stopped) return;
      if (row.settings[setting] && this.devices.get(row.token) === row && this.ownerLive(row)) await this.deliver(row, message(row.settings));
    }
  }
  private async deliver(row: ApnsDevice, message: ApnsNotification): Promise<ApnsDelivery> {
    let result: ApnsDelivery;
    try { result = await this.send!(row, message); } catch { result = { delivered: false, reason: "network" }; }
    if (invalidDevice(result) && this.devices.get(row.token) === row) { this.devices.remove(row.token); this.changed(); }
    return result;
  }
  async test(row: ApnsDevice): Promise<ApnsDelivery | "rate_limited" | "not_configured"> {
    if (!this.send || this.stopped) return "not_configured";
    const now = this.now();
    const key = deviceMark(row.token);
    if (now - (this.tests.get(key) ?? -Infinity) < 10_000) return "rate_limited";
    // Bounded by the registry; removed tokens leave no unbounded rate-limit entries.
    for (const mark of this.tests.keys()) if (!this.devices.list().some(row => deviceMark(row.token) === mark)) this.tests.delete(mark);
    this.tests.set(key, now);
    if (!this.ownerLive(row)) return { delivered: false, reason: "revoked" };
    return this.deliver(row, notification({ category: "test", language: row.settings.language }, now, row.settings.language));
  }
  async stop(): Promise<void> { this.stopped = true; clearInterval(this.timer); this.timer = undefined; this.client?.close(); await this.running; }
}
/** Provider-wide records cannot be attributed to an account; keep only the account-scoped format. */
function loadUsageState(value: unknown): UsageState {
  if (!value || typeof value !== "object" || !("windows" in value) || !value.windows || typeof value.windows !== "object" || Array.isArray(value.windows)) throw new Error("apns: invalid usage state");
  if ("version" in value && value.version !== 2) throw new Error("apns: invalid usage state");
  const state = { version: 2, windows: Object.fromEntries(Object.entries(value.windows).filter(([key]) => !/^(claude|codex):(session|week)$/.test(key))) };
  if (!("version" in value)) {
    for (const row of Object.values(state.windows)) {
      for (const [id, events] of Object.entries(row?.notified ?? {})) {
        if (!Array.isArray(events) || !events.every(event => ["warning", "limit", "reset"].includes(event))) throw new Error("apns: invalid usage state");
        const level = events.includes("limit") ? 100 : events.includes("warning") ? Math.min(99, Math.floor(row.used)) : 0;
        row.notified[id] = { level, cycle: row.cycle };
      }
    }
  }
  if (!validUsageState(state)) throw new Error("apns: invalid usage state");
  return state;
}
function validUsageState(value: unknown): value is UsageState {
  if (!value || typeof value !== "object" || !("windows" in value)) return false;
  const windows = value.windows;
  return windows !== null && typeof windows === "object" && !Array.isArray(windows) && Object.entries(windows).every(([key, row]) =>
    /^(claude|codex):(session|week):[a-f0-9]{16}$/.test(key) && row && typeof row === "object" && (row.resetsAt === null || Number.isFinite(row.resetsAt))
    && (row.missingReset === undefined || typeof row.missingReset === "boolean")
    && Number.isFinite(row.used) && Number.isFinite(row.observedAt) && typeof row.reachedLimit === "boolean" && Number.isSafeInteger(row.cycle) && row.cycle > 0
    && row.notified && typeof row.notified === "object" && !Array.isArray(row.notified) && Object.entries(row.notified).every(([mark, delivery]) => /^[a-f0-9]{64}$/.test(mark)
      && delivery && typeof delivery === "object" && "level" in delivery && typeof delivery.level === "number" && Number.isInteger(delivery.level) && delivery.level <= 100
      && "cycle" in delivery && typeof delivery.cycle === "number" && Number.isSafeInteger(delivery.cycle) && delivery.cycle > 0 && delivery.cycle <= row.cycle));
}
