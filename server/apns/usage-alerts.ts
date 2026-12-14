import { createHash } from "node:crypto";
import type { UsageReport, ProviderUsage, UsageWindow } from "../../shared/usage.ts";
import type { ApnsDevice } from "./devices.ts";

export type UsageEvent = "warning" | "limit" | "reset";
export interface CycleState {
  missingReset?: boolean;
  resetsAt: number | null;
  used: number;
  observedAt: number;
  reachedLimit: boolean;
  cycle: number;
  notified: Record<string, { level: number; cycle: number }>;
}
export interface UsageState { version: 2; windows: Record<string, CycleState> }
export interface UsageCandidate {
  category: "usage";
  provider: ProviderUsage;
  window: UsageWindow;
  event: UsageEvent;
  token: string;
  key: string;
  cycle: number;
  threshold?: number;
  scope: "account" | "all_accounts";
  groupReset?: string | null;
  marks: { key: string; cycle: number; level: number }[];
}
export const deviceMark = (token: string): string => createHash("sha256").update(token).digest("hex");
export const usageKey = (provider: Pick<ProviderUsage, "id" | "key">, kind: UsageWindow["kind"]): string =>
  `${provider.id}:${kind}:${createHash("sha256").update(provider.key).digest("hex").slice(0, 16)}`;
export const emptyUsageState = (): UsageState => ({ version: 2, windows: {} });
export function date(value: string | null | undefined): number | null {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

const kinds = ["session", "week"] as const;
const reading = (account: ProviderUsage, kind: typeof kinds[number]) =>
  account.windows.find(w => w.kind === kind && w.scope === null);
function spare(account: ProviderUsage, level: number): boolean {
  return account.failure == null && kinds.every(kind => {
    const used = reading(account, kind)?.used_percent;
    return used !== undefined && Number.isFinite(used) && used < level;
  });
}
function earliest(group: ProviderUsage[], now: number): string | null {
  const deadlines = group.flatMap(account => kinds.map(kind => date(reading(account, kind)?.resets_at)))
    .filter((time): time is number => time !== null && time > now);
  return deadlines.length ? new Date(Math.min(...deadlines)).toISOString() : null;
}

export function evaluateUsage(previous: UsageState, report: UsageReport, devices: readonly ApnsDevice[], now: number): { state: UsageState; events: UsageCandidate[] } {
  const state = structuredClone(previous);
  const events: UsageCandidate[] = [];
  const grouped = new Map<string, UsageCandidate>();
  for (const provider of report.providers) {
    if (!["claude", "codex"].includes(provider.id) || provider.failure != null) continue;
    const group = report.providers.filter(account => account.id === provider.id);
    for (const kind of kinds) {
      const window = reading(provider, kind);
      if (!window || !Number.isFinite(window.used_percent)) continue;
      const key = usageKey(provider, kind);
      const reset = date(window.resets_at);
      const old = state.windows[key];
      const jitter = old?.resetsAt != null && reset !== null && reset > now && Math.abs(reset - old.resetsAt) < 1_800_000;
      const expired = old?.resetsAt != null && !jitter && old.observedAt < old.resetsAt && now >= old.resetsAt;
      const extended = old?.resetsAt != null && reset !== null && reset - old.resetsAt >= 1_800_000;
      const used = window.used_percent;
      const drop = old ? old.used - used : 0;
      const newCycle = expired || extended || drop >= 50 || (drop >= 10 && (reset === null || old?.resetsAt == null || old.missingReset));
      const current: CycleState = newCycle || !old ? { resetsAt: reset, used, observedAt: now, reachedLimit: false, cycle: (old?.cycle ?? 0) + 1, notified: old?.notified ?? {} } : old;
      current.missingReset = reset === null;
      for (const { settings, token } of devices) {
        const id = deviceMark(token);
        const mark = current.notified[id];
        const levels = [...settings.warning_percents, 100];
        if (mark && mark.cycle < current.cycle) {
          mark.level = levels.filter(t => t <= mark.level && used > t - 5).at(-1) ?? 0;
        }
        if (!settings.enabled) continue;
        const base = { category: "usage" as const, provider, window, token, key, cycle: current.cycle };
        if (newCycle && old?.reachedLimit && settings.reset_enabled) events.push({ ...base, event: "reset", scope: "account", marks: [] });
        const level = used >= 100 ? (settings.limit_enabled ? 100 : 0)
          : settings.warning_enabled ? settings.warning_percents.filter(t => used >= t).at(-1) ?? 0 : 0;
        if (level <= (mark?.level ?? 0)) continue;
        const all = settings.all_accounts_only && group.length > 1;
        if (all && group.some(account => account.key !== provider.key && spare(account, level))) {
          current.notified[id] = { level, cycle: current.cycle };
          continue;
        }
        const delivery = { key, level, cycle: current.cycle };
        // Simultaneous crossings share one group alert and one delivery outcome.
        const groupKey = `${id}:${provider.id}:${level}`;
        const pending = all && grouped.get(groupKey);
        if (pending) { pending.marks.push(delivery); continue; }
        const candidate: UsageCandidate = { ...base, event: level === 100 ? "limit" : "warning",
          ...(level < 100 && { threshold: level }), scope: all ? "all_accounts" : "account", marks: [delivery] };
        if (all) {
          candidate.groupReset = earliest(group, now);
          grouped.set(groupKey, candidate);
        }
        events.push(candidate);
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
  const id = deviceMark(event.token);
  for (const { key, cycle, level } of event.marks) {
    const window = state.windows[key];
    if (window?.cycle === cycle) window.notified[id] = { level, cycle };
  }
}

export function groupText(event: UsageCandidate, now: number, language: "ja" | "en") {
  const ja = language === "ja";
  const name = event.provider.id === "claude" ? "Claude" : "Codex";
  const time = remaining(event.groupReset ?? null, now, ja);
  const title = event.event === "limit"
    ? (ja ? `${name} の全アカウントが上限に達しました` : `All ${name} accounts reached the limit`)
    : (ja ? `${name} の全アカウントが${event.threshold}%以上です` : `All ${name} accounts at ${event.threshold}%+`);
  return { title, body: time ? (ja ? `最短リセットまで${time}` : `Next reset in ${time}`) : "" };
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
