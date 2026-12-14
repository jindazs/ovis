import { describe, expect, it } from "bun:test";
import { device, report } from "./apns.test-helpers.ts";
import { emptyUsageState, evaluateUsage, markDelivered, remaining, usageText, usageKey, type UsageState } from "./usage-alerts.ts";
import { notification } from "./notifications.ts";

function engine(settings = {}, initial: UsageState = emptyUsageState()) {
  let state = initial;
  const row = device(settings);
  return { row, get state() { return state; }, run(used: number, now = 0, reset: number | null = 10_000_000, deliver = true) {
    const next = evaluateUsage(state, report(used, reset), [row], now);
    state = next.state;
    if (deliver) next.events.forEach(event => markDelivered(state, event));
    return next.events.map(event => event.event);
  } };
}
describe("D-027 cycle and delivery semantics", () => {
  it("notifies on first observation, dedupes and jumps straight to limit", () => {
    const e = engine();
    expect(e.run(95)).toEqual(["warning"]);
    expect(e.run(95)).toEqual([]);
    expect(e.run(100)).toEqual(["limit"]);
    expect(e.run(100)).toEqual([]);
    const jump = engine();
    expect(jump.run(105)).toEqual(["limit"]);
    expect(jump.run(99)).toEqual([]);
  });
  it("does not consume disabled events, and enabling mid-cycle fires once", () => {
    const e = engine({ enabled: false });
    expect(e.run(100)).toEqual([]);
    e.row.settings.enabled = true;
    e.row.settings.limit_enabled = false;
    expect(e.run(100)).toEqual([]);
    e.row.settings.limit_enabled = true;
    expect(e.run(100)).toEqual(["limit"]);
    const w = engine({ warning_enabled: false });
    expect(w.run(99)).toEqual([]);
    w.row.settings.warning_enabled = true;
    expect(w.run(99)).toEqual(["warning"]);
    const limit = engine({ warning_enabled: false });
    expect(limit.run(100)).toEqual(["limit"]);
    limit.row.settings.warning_enabled = true;
    expect(limit.run(99)).toEqual([]);
  });
  it("retries undelivered warning/limit and dedupes separately per token", () => {
    const e = engine();
    expect(e.run(95, 0, null, false)).toEqual(["warning"]);
    expect(e.run(95, 1, null)).toEqual(["warning"]);
    const next = evaluateUsage(e.state, report(95, null), [e.row, device({}, "cd".repeat(32))], 2);
    expect(next.events.map(event => event.token)).toEqual(["cd".repeat(32)]);
  });
  it("detects a drop of ten points, preserving baseline while notifications are off", () => {
    const e = engine({ enabled: false, reset_enabled: true, warning_percent: 90 });
    e.run(100);
    e.row.settings.enabled = true;
    expect(e.run(90, 1, null)).toEqual(["reset", "warning"]);
    expect(e.run(90, 2)).toEqual([]);
    const noLimit = engine({ reset_enabled: true });
    noLimit.run(99);
    expect(noLimit.run(0, 1)).toEqual([]);
  });
  it("consumes deadline crossings once, even with repeated expired timestamps", () => {
    const e = engine({ reset_enabled: true });
    e.run(100, 0, 1000);
    expect(e.run(100, 1000, 1000)).toEqual(["reset"]);
    expect(e.run(100, 1001, 1000)).toEqual([]);
  });
  it("preserves anchors through jitter, but treats an extension >=30min as a cycle", () => {
    const e = engine({ reset_enabled: true });
    e.run(100, 0, 1000);
    expect(e.run(100, 1001, 2000)).toEqual([]);
    expect(e.state.windows[usageKey(report(0).providers[0]!, "session")]!.resetsAt).toBe(1000);
    expect(e.run(100, 1002, 1_801_000)).toEqual(["reset"]);
    expect(e.run(100, 1003, 1_801_001)).toEqual([]);
  });
  it("does not defer a reset missed through settings or failed delivery", () => {
    const e = engine();
    e.run(100);
    e.run(0, 1);
    e.row.settings.reset_enabled = true;
    expect(e.run(0, 2)).toEqual([]);
    const failed = engine({ reset_enabled: true });
    failed.run(100);
    expect(failed.run(0, 1, null, false)).toEqual(["reset"]);
    expect(failed.run(0, 2, null)).toEqual([]);
  });
  it("preserves baseline on failure and empty windows; ignores scoped/other/nonfinite windows", () => {
    const e = engine({ reset_enabled: true });
    e.run(100);
    const input = report(0);
    const provider = input.providers[0]!;
    for (const patch of [{ failure: "network" as const }, { windows: [] }, { windows: [{ ...provider.windows[0]!, scope: "Sonnet" }] }, { windows: [{ ...provider.windows[0]!, used_percent: NaN }] }, { id: "cursor" as const }]) {
      const result = evaluateUsage(e.state, { providers: [{ ...provider, ...patch }] }, [e.row], 1);
      expect(result.events).toEqual([]);
      expect(result.state).toEqual(e.state);
    }
    expect(e.run(0, 2)).toEqual(["reset"]);
  });
  it("matches Swift report order and the first unscoped session/week of each account", () => {
    const first = report(95).providers[0]!;
    const second = report(100).providers[0]!;
    const result = evaluateUsage(emptyUsageState(), { providers: [{ ...first, windows: [{ ...first.windows[0]!, scope: "model", used_percent: 100 }, ...first.windows, { ...first.windows[0]!, used_percent: 100 }] }, { ...second, key: "second-account" }] }, [device()], 0);
    expect(result.events.map(event => [event.provider.key, event.event])).toEqual([["test:account", "warning"], ["second-account", "limit"]]);
    expect(evaluateUsage(emptyUsageState(), report(95, null, "week"), [device()], 0).events[0]!.key).toBe(usageKey(report(0).providers[0]!, "week"));
  });
});
it("ports ja/en time formatting and messages without leaking account data", () => {
  for (const [minutes, en, ja] of [[1, "1m", "1分"], [60, "1h 0m", "1時間0分"], [1439, "23h 59m", "23時間59分"], [1501, "1d 1h", "1日1時間"]] as const) {
    const reset = new Date(minutes * 60_000 - 1).toISOString();
    expect(remaining(reset, 0, false)).toBe(en);
    expect(remaining(reset, 0, true)).toBe(ja);
  }
  expect(remaining(null, 0, false)).toBeNull();
  expect(remaining(new Date(0).toISOString(), 0, true)).toBeNull();
  const provider = { ...report(100, 60_000, "week").providers[0]!, id: "codex" as const, resets: { available: 2, expires_at: null } };
  expect(usageText(provider, provider.windows[0]!, "limit", 0, "en")).toEqual({ title: "Codex weekly limit reached", body: "Resets in 1m\n2 resets available" });
  expect(usageText(provider, provider.windows[0]!, "limit", 0, "ja")).toEqual({ title: "Codex の週の枠が上限に達しました", body: "リセットまで1分\nリセット権 2回" });
  expect(usageText(provider, provider.windows[0]!, "reset", 0, "ja")).toEqual({ title: "Codex の週の枠がリセットされました", body: "" });
  const event = evaluateUsage(emptyUsageState(), report(95, 60_000), [device()], 0).events[0]!;
  const message = notification(event, 0, "en");
  expect(message).toEqual({ collapseId: "usage:claude:session:warning:95", payload: { aps: { alert: { title: "Claude 5-hour limit at 95%", body: "Resets in 1m" }, sound: "default", "thread-id": "usage" }, route: "dashboard", kind: "usage", provider: "claude", window: "session", event: "warning", threshold: 95, scope: "account" } });
  expect(JSON.stringify(message)).not.toContain("test:account");
});
it("handles missing anchors, first expired observations, and exact cycle/threshold boundaries", () => {
  const e = engine({ reset_enabled: true, warning_percent: 50 });
  expect(e.run(49, 1000, null)).toEqual([]);
  expect(e.run(50, 1001, 2000)).toEqual(["warning"]);
  expect(e.state.windows[usageKey(report(0).providers[0]!, "session")]!.resetsAt).toBe(2000);
  expect(e.run(59, 1002, 2001)).toEqual([]);
  // Nine points down remains in the same cycle.
  expect(e.run(50, 1003, 2002)).toEqual([]);
  expect(e.run(100, 1004, 2003)).toEqual(["limit"]);
  expect(e.run(100, 2000, 2000)).toEqual(["reset"]);
  const expired = engine({ reset_enabled: true });
  expect(expired.run(100, 2000, 1000)).toEqual(["limit"]);
  expect(expired.run(100, 2001, 1000)).toEqual([]);
  const disabledReset = engine({ enabled: false, reset_enabled: true });
  disabledReset.run(100, 0, 1000);
  disabledReset.run(0, 1000, 1000);
  disabledReset.row.settings.enabled = true;
  expect(disabledReset.run(0, 1001, 1000)).toEqual([]);
});
it("filters reset-credit status and uses the earliest eligible expiry or fallback", () => {
  const expiry = new Date(2030, 1, 3, 4, 5).toISOString();
  const fallback = new Date(2031, 2, 4, 5, 6).toISOString();
  const provider = { ...report(100, null, "week").providers[0]!, resets: { available: 2, expires_at: fallback, credits: [
    { status: " USED ", expires_at: new Date(0).toISOString(), title: null, type: null },
    { status: "available", expires_at: expiry, title: null, type: null },
  ] } };
  expect(usageText(provider, provider.windows[0]!, "limit", 0, "en").body).toBe("2 resets available (expire Feb 3, 04:05)");
  expect(usageText(provider, provider.windows[0]!, "limit", 0, "ja").body).toBe("リセット権 2回（期限 2/3 04:05）");
  provider.resets.credits = [];
  expect(usageText(provider, provider.windows[0]!, "limit", 0, "en").body).toBe("2 resets available (expire Mar 4, 05:06)");
  const noCredits = { ...provider, resets: { available: 0 } };
  expect(usageText(noCredits, provider.windows[0]!, "limit", 0, "en").body).toBe("");
});
it("keeps independent account cycles and delivery marks, including recorded readings", () => {
  const a = { ...report(100, 10_000_000).providers[0]!, key: "account-a-secret" };
  const b = { ...report(95, 20_000_000).providers[0]!, key: "account-b-secret", recorded: { by: "omp" as const, stale: false, signed_in: false } };
  const row = device({ reset_enabled: true });
  let state = emptyUsageState();
  const run = (providers: typeof a[], now: number) => {
    const result = evaluateUsage(state, { providers }, [row], now);
    state = result.state;
    result.events.forEach(event => markDelivered(state, event));
    return result.events;
  };
  const first = run([a, b], 0);
  expect(first.map(event => [event.provider.key, event.event])).toEqual([[a.key, "limit"], [b.key, "warning"]]);
  expect(Object.keys(state.windows)).toHaveLength(2);
  expect(Object.keys(state.windows).every(key => /^claude:session:[a-f0-9]{16}$/.test(key))).toBe(true);
  expect(JSON.stringify(state)).not.toContain(a.key);
  expect(JSON.stringify(state)).not.toContain(b.key);
  for (let now = 1; now < 4; now++) expect(run(now % 2 ? [b, a] : [a, b], now)).toEqual([]);
  expect(Object.values(state.windows).map(window => window.cycle)).toEqual([1, 1]);
  const limitedB = { ...b, windows: report(100, 20_000_000).providers[0]!.windows };
  expect(run([a, limitedB], 4).map(event => [event.provider.key, event.event])).toEqual([[b.key, "limit"]]);
  expect(run([a, limitedB], 5)).toEqual([]);
  const resetB = { ...b, windows: report(0, 30_000_000).providers[0]!.windows };
  expect(run([resetB, a], 6).map(event => [event.provider.key, event.event])).toEqual([[b.key, "reset"]]);
  expect(state.windows[usageKey(a, "session")]!.cycle).toBe(1);
  expect(state.windows[usageKey(b, "session")]!.cycle).toBe(2);
  const message = notification(first[1]!, 0, "en");
  expect(message.collapseId).toBe("usage:claude:session:warning:95");
  expect(message.payload).toMatchObject({ provider: "claude", window: "session", event: "warning" });
  expect(JSON.stringify(message)).not.toContain(b.key);
});

it("consumes lower thresholds and requires a real reset plus five points of headroom", () => {
  const e = engine({ warning_percents: [70, 85, 95] });
  expect(e.run(96)).toEqual(["warning"]);
  expect(e.run(86)).toEqual([]);
  expect(e.run(96)).toEqual([]);
  expect(e.run(89)).toEqual([]);
  expect(e.run(96)).toEqual([]);
  expect(e.run(91, 1, 12_000_000)).toEqual([]);
  expect(e.run(96, 2, 12_000_000)).toEqual([]);
  expect(e.run(90, 3, 12_000_000)).toEqual([]);
  expect(e.run(95, 4, 12_000_000)).toEqual(["warning"]);
  expect(e.run(100)).toEqual(["limit"]);
  expect(e.run(96, 5, 14_000_000)).toEqual([]);
  expect(e.run(100, 6, 14_000_000)).toEqual([]);
  expect(e.run(95, 7, 14_000_000)).toEqual([]);
  expect(e.run(100, 8, 14_000_000)).toEqual(["limit"]);
});

it("consumes suppressed crossings and counts weekly exhaustion against spare capacity", () => {
  const account = (key: string, session: number, week: number) => ({
    ...report(session, 120_000).providers[0]!, key,
    windows: [...report(session, 120_000).providers[0]!.windows, ...report(week, 60_000, "week").providers[0]!.windows],
  });
  const a = account("a", 97, 10);
  const b = account("b", 20, 10);
  const row = device();
  const first = evaluateUsage(emptyUsageState(), { providers: [a, b] }, [row], 0);
  expect(first.events).toEqual([]);
  expect(evaluateUsage(first.state, { providers: [a] }, [row], 1).events).toEqual([]);
  const last = evaluateUsage(first.state, { providers: [a, account("b", 20, 95)] }, [row], 1);
  expect(last.events).toHaveLength(1);
  expect(notification(last.events[0]!, 1, "en")).toMatchObject({ collapseId: "usage:claude:week:warning:95",
    payload: { threshold: 95, scope: "all_accounts", aps: { alert: { title: "All Claude accounts at 95%+", body: "Next reset in 1m" } } } });
  const both = { providers: [account("a", 100, 10), account("b", 20, 100)] };
  const limit = evaluateUsage(last.state, both, [row], 2);
  expect(limit.events).toHaveLength(1);
  markDelivered(limit.state, limit.events[0]!);
  expect(evaluateUsage(limit.state, both, [row], 3).events).toEqual([]);
  expect(evaluateUsage(emptyUsageState(), both, [device({ all_accounts_only: false })], 0).events).toHaveLength(2);
});
