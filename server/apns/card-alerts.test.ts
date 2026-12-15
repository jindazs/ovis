import { afterEach, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { KanbanStore } from "../kanban.ts";
import { writePrivateState } from "../private-state.ts";
import { device, fixture } from "./apns.test-helpers.ts";
import { CardAlerts } from "./card-alerts.ts";
import { readPrivateDocument } from "./devices.ts";
import { ApnsMonitor } from "./monitor.ts";
import type { ApnsNotification } from "./notifications.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function setup(configured = true, project: string | null = "Project") {
  const { root, config } = fixture();
  const path = join(root, "apns-card-state.json");
  const board = new KanbanStore(root);
  const { id } = board.add("[work] Private title", "", null);
  const messages: ApnsNotification[] = [];
  const apns = new ApnsMonitor({ stateDir: root, config: configured ? config : { configured: false, reason: "not_configured" },
    usage: { report: async () => ({ providers: [] }) },
    send: async (_, message) => { messages.push(message); return { delivered: true }; } });
  cleanup.push(async () => { await apns.stop(); rmSync(root, { recursive: true, force: true }); });
  apns.devices.upsert(device({ chat_enabled: false }));
  let pending: (() => Promise<void>) | undefined;
  let scheduled = 0;
  const create = () => new CardAlerts({
    stateDir: root, apns, cards: () => board.list(), project: () => project,
    schedule(fire) { scheduled++; pending = fire; return () => { pending = undefined; }; },
  });
  const fire = async () => { const task = pending; pending = undefined; await task?.(); };
  const check = async (alerts: CardAlerts) => { alerts.changed(); await fire(); };
  return { id, board, messages, apns, create, check, fire, path, scheduled: () => scheduled };
}

it("coalesces edits and delivers each pending revision once across restarts", async () => {
  const { id, board, messages, create, check, fire, scheduled, path } = setup();
  const alerts = create();
  await check(alerts);
  const unsubscribe = board.onChange(() => alerts.changed());
  board.change(id, { awaiting_approval: true });
  board.change(id, { approval_prompt: "  \n  Ship?  \nDetails" });
  expect(scheduled()).toBe(2);
  await fire();
  expect(messages).toEqual([{ collapseId: `card-approval:${id}:2`, payload: {
    aps: { alert: { title: "Card approval requested", body: "Project: Ship?" }, sound: "default", "thread-id": `card-approval-${id}`, category: "CARD_APPROVAL" },
    kind: "card_approval", route: "dashboard", card_id: id, approval_revision: 2,
  } }]);
  await check(alerts);
  unsubscribe();
  alerts.stop();
  const restarted = create();
  await check(restarted);
  expect(messages).toHaveLength(1);
  board.change(id, { approval_prompt: " " });
  await check(restarted);
  expect(messages[1]?.payload.aps.alert.body).toBe("Project: Private title");
  expect(messages[1]?.payload.approval_revision).toBe(3);
  board.remove(id);
  await check(restarted);
  expect(readPrivateDocument(path)).toEqual({});
});

it("baselines pending cards once and skips decisions, cancellations and stopped timers", async () => {
  const { id, board, messages, create, check, fire, path } = setup();
  board.change(id, { awaiting_approval: true });
  const alerts = create();
  await check(alerts);
  expect(readPrivateDocument(path)).toEqual({ [id]: 1 });
  board.change(id, { approval_prompt: "New?", approval_decision: { revision: 2, decision: "approve", decided_at: 1, request_id: "request" } });
  await check(alerts);
  board.change(id, { awaiting_approval: false });
  await check(alerts);
  board.change(id, { awaiting_approval: true });
  alerts.changed();
  alerts.stop();
  await fire();
  expect(messages).toEqual([]);
});

it("omits private text with previews off and respects the independent card switch", async () => {
  const { id, board, messages, apns, create, check } = setup();
  const alerts = create();
  await check(alerts);
  apns.devices.upsert(device({ chat_preview: false, language: "ja" }));
  board.change(id, { awaiting_approval: true, approval_prompt: "Secret question" });
  await check(alerts);
  expect(messages[0]?.payload.aps.alert).toEqual({ title: "カードの承認依頼", body: "承認待ちのカードがあります" });
  expect(JSON.stringify(messages)).not.toMatch(/Secret|Private|Project/);
  apns.devices.upsert(device({ card_approval_enabled: false }));
  board.change(id, { approval_prompt: "Again?" });
  await check(alerts);
  expect(messages).toHaveLength(1);
});

it("truncates the question by code point without a project", async () => {
  const { id, board, messages, create, check } = setup(true, null);
  const alerts = create();
  await check(alerts);
  board.change(id, { awaiting_approval: true, approval_prompt: "🌻".repeat(81) });
  await check(alerts);
  expect(messages[0]?.payload.aps.alert.body).toBe("🌻".repeat(80) + "…");
});

it("rejects malformed state when configured", () => {
  const { path, create } = setup();
  for (const invalid of [[], { card: -1 }, { card: 1.5 }, { card: "1" }, { "": 1 }]) {
    writePrivateState(path, invalid);
    expect(create).toThrow("apns: invalid card state");
  }
});

it("does no work without APNs configuration", async () => {
  const { id, board, messages, create, check, scheduled } = setup(false);
  const alerts = create();
  await check(alerts);
  board.change(id, { awaiting_approval: true });
  await check(alerts);
  expect(scheduled()).toBe(0);
  expect(messages).toEqual([]);
});
