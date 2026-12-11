import { createHash } from "node:crypto";
import type { UsageReport, ProviderUsage, UsageWindow } from "../../shared/usage.ts";
import type { ApnsDevice } from "./devices.ts";

export type UsageEvent = "warning" | "limit" | "reset";
export interface CycleState {
  resetsAt: number | null;
  used: number;
  observedAt: number;
  reachedLimit: boolean;
  cycle: number;
  notified: Record<string, UsageEvent[]>;
}
export interface UsageState { windows: Record<string, CycleState> }
export interface UsageCandidate {
  category: "usage";
  provider: ProviderUsage;
  window: UsageWindow;
  event: UsageEvent;
  token: string;
  key: string;
  cycle: number;
  marks: UsageEvent[];
}
export const deviceMark = (token: string): string => createHash("sha256").update(token).digest("hex");
export const usageKey = (provider: Pick<ProviderUsage, "id" | "key">, kind: UsageWindow["kind"]): string =>
  `${provider.id}:${kind}:${createHash("sha256").update(provider.key).digest("hex").slice(0, 16)}`;
export const emptyUsageState = (): UsageState => ({ windows: {} });
export function date(value: string | null | undefined): number | null {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/** OvisKit UsageAlertEngine (D-027), with per-account cycles and delivery marks only after APNs accepts. */
export function evaluateUsage(previous: UsageState, report: UsageReport, devices: readonly ApnsDevice[], now: number): { state: UsageState; events: UsageCandidate[] } {
  const state = structuredClone(previous);
  const events: UsageCandidate[] = [];
  const pending = new Map<string, Set<UsageEvent>>();
  for (const provider of report.providers) {
    if (!["claude", "codex"].includes(provider.id) || provider.failure != null) continue;
    for (const kind of ["session", "week"] as const) {
      const window = provider.windows.find(window => window.kind === kind && window.scope === null);
      if (!window || !Number.isFinite(window.used_percent)) continue;
      const key = usageKey(provider, kind);
      const reset = date(window.resets_at);
      const old = state.windows[key];
      const jitter = old?.resetsAt != null && reset !== null && reset > now && Math.abs(reset - old.resetsAt) < 1_800_000;
      const expired = old?.resetsAt != null && !jitter && old.observedAt < old.resetsAt && now >= old.resetsAt;
      const extended = old?.resetsAt != null && reset !== null && reset - old.resetsAt >= 1_800_000;
      const dropped = old !== undefined && old.used - window.used_percent >= 10;
      const newCycle = expired || extended || dropped;
      const current: CycleState = newCycle || !old ? { resetsAt: reset, used: window.used_percent, observedAt: now, reachedLimit: false, cycle: (old?.cycle ?? 0) + 1, notified: {} } : old;
      for (const device of devices) {
        const settings = device.settings;
        if (!settings.enabled) continue;
        const pendingKey = `${key}:${current.cycle}:${deviceMark(device.token)}`;
        const marks = pending.get(pendingKey) ?? new Set(current.notified[deviceMark(device.token)] ?? []);
        pending.set(pendingKey, marks);
        const emit = (event: UsageEvent, consume: UsageEvent[] = [event]) => {
          if (!marks.has(event)) {
            events.push({ category: "usage", provider, window, event, token: device.token, key, cycle: current.cycle, marks: consume });
            consume.forEach(mark => marks.add(mark));
          }
        };
        if (newCycle && old?.reachedLimit && settings.reset_enabled) emit("reset");
        if (window.used_percent >= 100) {
          if (settings.limit_enabled) emit("limit", settings.warning_enabled ? ["limit", "warning"] : ["limit"]);
        } else if (window.used_percent >= settings.warning_percent && settings.warning_enabled) emit("warning");
      }
      if (window.used_percent >= 100) current.reachedLimit = true;
      current.used = window.used_percent;
      current.observedAt = now;
      current.resetsAt ??= reset;
      state.windows[key] = current;
    }
  }
  return { state, events };
}

export function markDelivered(state: UsageState, event: UsageCandidate): void {
  const window = state.windows[event.key];
  if (!window || window.cycle !== event.cycle) return;
  const key = deviceMark(event.token);
  window.notified[key] = [...new Set([...(window.notified[key] ?? []), ...event.marks])];
}

export function remaining(value: string | null, now: number, japanese: boolean): string | null {
  const reset = date(value);
  if (reset === null) return null;
  const minutes = Math.ceil((reset - now) / 60_000);
  if (minutes <= 0) return null;
  if (minutes < 60) return japanese ? `${minutes}分` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return japanese ? `${hours}時間${minutes % 60}分` : `${hours}h ${minutes % 60}m`;
  return japanese ? `${Math.floor(hours / 24)}日${hours % 24}時間` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function usageText(provider: ProviderUsage, window: UsageWindow, event: UsageEvent, now: number, language: "ja" | "en"): { title: string; body: string } {
  const ja = language === "ja";
  const name = provider.id === "claude" ? "Claude" : "Codex";
  const frame = ja ? (window.kind === "session" ? "5時間枠" : "週の枠") : (window.kind === "session" ? "5-hour limit" : "weekly limit");
  const percent = Math.floor(window.used_percent);
  const title = event === "limit" ? (ja ? `${name} の${frame}が上限に達しました` : `${name} ${frame} reached`)
    : event === "warning" ? (ja ? `${name} の${frame}が${percent}%に達しました` : `${name} ${frame} at ${percent}%`)
    : (ja ? `${name} の${frame}がリセットされました` : `${name} ${frame} has reset`);
  const lines: string[] = [];
  const time = remaining(window.resets_at, now, ja);
  if (event !== "reset" && time !== null) lines.push(ja ? `リセットまで${time}` : `Resets in ${time}`);
  if (event === "limit" && window.kind === "week" && (provider.resets?.available ?? 0) > 0) {
    let text = ja ? `リセット権 ${provider.resets!.available}回` : `${provider.resets!.available} resets available`;
    const expiries = (provider.resets?.credits ?? [])
      .filter(credit => !["used", "consumed", "redeemed", "expired", "paused"].includes((credit.status ?? "").trim().toLowerCase()))
      .map(credit => date(credit.expires_at)).filter((value): value is number => value !== null);
    const expiry = expiries.length ? Math.min(...expiries) : date(provider.resets?.expires_at);
    if (expiry !== null) {
      const date = new Date(expiry);
      const hm = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
      const formatted = ja ? `${date.getMonth() + 1}/${date.getDate()} ${hm}` : `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getMonth()]} ${date.getDate()}, ${hm}`;
      text += ja ? `（期限 ${formatted}）` : ` (expire ${formatted})`;
    }
    lines.push(text);
  }
  return { title, body: lines.join("\n") };
}
