import { afterEach, expect, it } from "bun:test";
import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { KanbanFollowup, KanbanProjectStatus, KanbanUserAsk } from "../../shared/kanban.ts";
import { emptyProjectStatus } from "../kanban-asks.ts";
import { writePrivateState } from "../private-state.ts";
import { device, fixture } from "./apns.test-helpers.ts";
import { AskAlerts } from "./ask-alerts.ts";
import { readPrivateDocument } from "./devices.ts";
import { ApnsMonitor } from "./monitor.ts";
import type { ApnsNotification } from "./notifications.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

const ask = (id: number, patch: Partial<KanbanUserAsk> = {}): KanbanUserAsk => ({
  id, project: "Project", revision: 1, kind: "question", text: "  \n  Ship?  \nDetails", options: [], card_id: null, blocking: false,
  state: "open", answer: null, created_at: 1, resolved_at: null, cancel_reason: null, ...patch,
});
const followup = (id: number, patch: Partial<KanbanFollowup> = {}): KanbanFollowup => ({
  id, project: "Project", text: "Check result", due_date: "2026-12-26", card_id: null, state: "open", created_at: 1, done_at: null, drop_reason: null, ...patch,
});

function setup(configured = true) {
  const { root, config } = fixture();
  const path = join(root, "apns-ask-state.json");
  const status = emptyProjectStatus();
  const statuses: Record<string, KanbanProjectStatus> = { Project: status };
  const messages: ApnsNotification[] = [];
  const persisted: unknown[] = [];
  const apns = new ApnsMonitor({ stateDir: root, config: configured ? config : { configured: false, reason: "not_configured" },
    usage: { report: async () => ({ providers: [] }) },
    send: async (_, message) => { persisted.push(readPrivateDocument(path)); messages.push(message); return { delivered: true }; } });
  cleanup.push(async () => { await apns.stop(); rmSync(root, { recursive: true, force: true }); });
  apns.devices.upsert(device({ chat_enabled: false }));
  let now = new Date(2026, 11, 25, 12).getTime();
  let pending: (() => Promise<void>) | undefined;
  let timer: (() => void) | undefined;
  let scheduled = 0;
  let cancelled = 0;
  let intervalCancelled = 0;
  let intervalMs = 0;
  const create = () => {
    const alerts = new AskAlerts({ stateDir: root, apns, statuses: () => statuses, now: () => now,
      schedule(fire) { scheduled++; pending = fire; return () => { cancelled++; pending = undefined; }; },
      every(fire, ms) { timer = fire; intervalMs = ms; return () => { intervalCancelled++; timer = undefined; }; },
    });
    cleanup.push(async () => alerts.stop());
    return alerts;
  };
  const fire = async () => { const task = pending; pending = undefined; await task?.(); };
  const check = async (alerts: AskAlerts) => { alerts.changed(); await fire(); };
  return { path, status, messages, persisted, apns, create, fire, check, tick: () => timer?.(),
    setNow: (value: number) => { now = value; }, pending: () => pending, timer: () => timer,
    counts: () => ({ scheduled, cancelled, intervalCancelled, intervalMs }) };
}

it("baselines existing open asks and due follow-ups, then persists new marks before sending once across restarts", async () => {
  const s = setup();
  s.status.asks.push(ask(1));
  s.status.followups.push(followup(1, { due_date: "2026-12-25" }));
  const alerts = s.create();
  await s.check(alerts);
  expect(s.messages).toEqual([]);
  expect(readPrivateDocument(s.path)).toEqual({ asks: [1], followups: [1] });
  s.status.asks.push(ask(2));
  alerts.changed(); alerts.changed();
  expect(s.counts().scheduled).toBe(2);
  await s.fire();
  expect(s.messages).toEqual([{ collapseId: "user-ask:2", payload: {
    aps: { alert: { title: "Question waiting for you", body: "Project: Ship?" }, sound: "default", "thread-id": "user-ask-Project" },
    kind: "user_ask", route: "dashboard", project: "Project", ask_id: 2,
  } }]);
  expect(s.persisted).toEqual([{ asks: [1, 2], followups: [1] }]);
  const inode = statSync(s.path).ino;
  await s.check(alerts);
  expect(statSync(s.path).ino).toBe(inode);
  alerts.stop();
  s.status.asks.push(ask(3));
  const restarted = s.create();
  await s.check(restarted);
  expect(s.messages.map(message => message.payload.ask_id)).toEqual([2, 3]);
  await s.check(restarted);
  expect(s.messages).toHaveLength(2);
});

it("skips closed asks and follow-ups and prunes marks when they close", async () => {
  const s = setup();
  const alerts = s.create();
  await s.check(alerts);
  s.status.asks.push(ask(1, { state: "answered" }), ask(2, { state: "cancelled" }), ask(3, { state: "resolved" }), ask(4));
  s.status.followups.push(followup(1, { state: "done", due_date: "2026-12-25" }), followup(2, { state: "dropped", due_date: "2026-12-25" }), followup(3, { due_date: "2026-12-25" }));
  await s.check(alerts);
  expect(s.messages.map(message => message.collapseId)).toEqual(["user-ask:4", "followup-due:3"]);
  s.status.asks[3]!.state = "answered";
  s.status.followups[2]!.state = "done";
  await s.check(alerts);
  expect(readPrivateDocument(s.path)).toEqual({ asks: [], followups: [] });
  expect(s.messages).toHaveLength(2);
});

it("checks the server-local due date through the 15 minute timer and notifies once", async () => {
  const s = setup();
  s.status.followups.push(followup(1));
  const alerts = s.create();
  alerts.start(); alerts.start();
  expect(s.counts().intervalMs).toBe(15 * 60 * 1000);
  await s.fire();
  s.tick(); await s.fire();
  expect(s.messages).toEqual([]);
  s.setNow(new Date(2026, 11, 26, 0).getTime());
  s.tick(); await s.fire();
  expect(s.messages).toEqual([{ collapseId: "followup-due:1", payload: {
    aps: { alert: { title: "Follow-up due", body: "Project: Check result" }, sound: "default", "thread-id": "followup-Project" },
    kind: "followup_due", route: "dashboard", project: "Project", followup_id: 1, due_date: "2026-12-26",
  } }]);
  s.tick(); await s.fire();
  expect(s.messages).toHaveLength(1);
  alerts.stop();
  await s.check(s.create());
  expect(s.messages).toHaveLength(1);
});

for (const language of ["ja", "en"] as const) for (const preview of [true, false]) {
  it(`uses ${language} titles and ${preview ? "preview" : "generic"} bodies for all request kinds`, async () => {
    const s = setup();
    const alerts = s.create();
    await s.check(alerts);
    s.apns.devices.upsert(device({ language, chat_preview: preview }));
    s.status.asks.push(ask(1), ask(2, { kind: "approval" }), ask(3, { kind: "action" }));
    s.status.followups.push(followup(1, { due_date: "2026-12-25" }));
    await s.check(alerts);
    const titles = language === "ja" ? ["回答待ちの質問", "承認依頼", "操作の依頼", "期限のフォローアップ"]
      : ["Question waiting for you", "Approval requested", "Action requested", "Follow-up due"];
    const genericAsk = language === "ja" ? "回答を待っている依頼があります" : "A request is waiting for your answer";
    const genericFollowup = language === "ja" ? "期限が来たフォローアップがあります" : "A follow-up is due";
    expect(s.messages.map(message => message.payload.aps.alert)).toEqual(titles.map((title, index) => ({
      title, body: preview ? (index === 3 ? "Project: Check result" : "Project: Ship?") : (index === 3 ? genericFollowup : genericAsk),
    })));
  });
}

it("truncates previews by code point and uses the existing card approval setting", async () => {
  const s = setup();
  const alerts = s.create();
  await s.check(alerts);
  s.status.asks.push(ask(1, { text: "🌻".repeat(90) }));
  s.status.followups.push(followup(1, { text: "🌻".repeat(90), due_date: "2026-12-25" }));
  await s.check(alerts);
  expect(s.messages.map(message => message.payload.aps.alert.body)).toEqual(Array(2).fill("Project: " + "🌻".repeat(71) + "…"));
  s.apns.devices.upsert(device({ card_approval_enabled: false }));
  s.status.asks.push(ask(2));
  s.status.followups.push(followup(2, { due_date: "2026-12-25" }));
  await s.check(alerts);
  expect(s.messages).toHaveLength(2);
});

it("cancels the debounce and interval on stop, including callbacks already queued", async () => {
  const s = setup();
  const alerts = s.create();
  alerts.start(); await s.fire();
  s.status.asks.push(ask(1));
  s.tick();
  const stalePending = s.pending();
  const staleTimer = s.timer();
  alerts.stop();
  expect(s.counts().cancelled).toBe(1);
  expect(s.counts().intervalCancelled).toBe(1);
  await stalePending?.(); staleTimer?.();
  alerts.start(); alerts.changed(); await s.fire();
  expect(s.counts().scheduled).toBe(2);
  expect(s.messages).toEqual([]);
});

it("does no work without APNs configuration, even with invalid saved state", async () => {
  const s = setup(false);
  writePrivateState(s.path, { invalid: true });
  const alerts = s.create();
  s.status.asks.push(ask(1));
  alerts.start(); await s.check(alerts);
  expect(s.counts().scheduled).toBe(0);
  expect(s.counts().intervalMs).toBe(0);
  expect(readPrivateDocument(s.path)).toEqual({ invalid: true });
  expect(s.messages).toEqual([]);
});

it("rejects malformed or oversized persisted marks", () => {
  const s = setup();
  for (const invalid of [null, [], {}, { asks: [] }, { asks: [], followups: [], extra: true },
    ...[-1, 1.5, "1", null, Number.MAX_SAFE_INTEGER + 1].map(id => ({ asks: [id], followups: [] })),
    { asks: [], followups: "1" }, { asks: [], followups: [-1] }, { asks: [1, 1], followups: [] },
    { asks: Array.from({ length: 201 }, (_, id) => id), followups: [] }, { asks: [], followups: Array.from({ length: 201 }, (_, id) => id) }]) {
    writePrivateState(s.path, invalid);
    expect(s.create).toThrow("apns: invalid ask state");
  }
});

it("bounds persisted marks while retaining every live mark in memory", async () => {
  const s = setup();
  s.status.asks.push(...Array.from({ length: 201 }, (_, id) => ask(id + 1)));
  s.status.followups.push(...Array.from({ length: 201 }, (_, id) => followup(id + 1, { due_date: "2026-12-25" })));
  const alerts = s.create();
  await s.check(alerts);
  expect(readPrivateDocument(s.path)).toEqual({ asks: Array.from({ length: 200 }, (_, id) => id + 2), followups: Array.from({ length: 200 }, (_, id) => id + 2) });
  await s.check(alerts);
  s.status.asks.push(ask(202));
  await s.check(alerts);
  expect(s.messages.map(message => message.collapseId)).toEqual(["user-ask:202"]);
});
