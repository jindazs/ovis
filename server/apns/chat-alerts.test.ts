import { expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { homeApprovalRequest } from "../../shared/home-approval.ts";
import type { ConversationTurn } from "../../shared/protocol.ts";
import { device, fixture } from "./apns.test-helpers.ts";
import { ChatAlerts } from "./chat-alerts.ts";
import { ApnsMonitor } from "./monitor.ts";
import type { ApnsNotification } from "./notifications.ts";

const turn = (text: string, role: ConversationTurn["role"] = "assistant"): ConversationTurn =>
  ({ role, ts: null, parts: [{ kind: "text", text }] });

it("baselines, cancels working and unresolved dispatchers, coalesces replies and protects previews", async () => {
  const f = fixture();
  const messages: ApnsNotification[] = [];
  const apns = new ApnsMonitor({ stateDir: f.root, config: f.config, usage: { report: async () => ({ providers: [] }) },
    send: async (_, message) => { messages.push(message); return { delivered: true }; } });
  let status = "idle";
  let resolved = true;
  let turns = [turn("old")];
  let pending: (() => Promise<void>) | undefined;
  const fire = async () => { const task = pending; pending = undefined; await task?.(); };
  const create = () => new ChatAlerts({
    stateDir: f.root, apns, resolve: async () => resolved ? { pane: "p1", status } : null,
    read: async () => ({ turns, status }),
    schedule(task) { pending = task; return () => { pending = undefined; }; },
  });
  let chat = create();
  try {
    apns.devices.upsert(device());
    apns.devices.upsert(device({ chat_enabled: false }, "cc".repeat(32)));
    await chat.changed();
    expect(pending).toBeUndefined();
    await chat.changed(); await fire();
    turns = [turn("partial")];
    await chat.changed();
    status = "working";
    await chat.changed();
    expect(pending).toBeUndefined();
    status = "done";
    await chat.changed();
    resolved = false;
    await fire();
    resolved = true;
    turns = [turn("mine", "user")];
    await chat.changed(); await fire();
    expect(messages).toHaveLength(0);
    turns = [turn("first")];
    await chat.changed();
    const stale = pending;
    turns.push(turn("\n  second\nother"));
    await chat.changed(); await stale?.(); await fire();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ collapseId: "chat:dispatcher", payload: { kind: "chat", route: "chat", url: "ovisremote://chat",
      pane_id: "p1", aps: { category: "DISPATCHER_CHAT", "thread-id": "dispatcher-chat", alert: { title: "Dispatcher", body: "second" } } } });
    chat.stop();
    chat = create();
    const reply = turns;
    turns = [turn("mine", "user")];
    await chat.changed();
    turns = reply;
    await chat.changed(); await fire();
    expect(messages).toHaveLength(1);
    apns.devices.upsert(device({ chat_preview: false, language: "ja" }, "dd".repeat(32)));
    status = "blocked";
    turns = [turn("intro\n【承認依頼】 approve this?")];
    await chat.changed(); await fire();
    expect(messages).toHaveLength(3);
    const approval = { pane_id: "p1", revision: homeApprovalRequest(turns, status)!.revision };
    expect(messages[1]?.payload).toMatchObject({ approval, aps: { category: "DISPATCHER_APPROVAL", alert: { title: "Approval requested", body: "approve this" } } });
    expect(messages[2]?.payload).toMatchObject({ approval, aps: { alert: { title: "承認依頼", body: "新しいメッセージがあります" } } });
    expect(JSON.stringify(messages[2])).not.toMatch(/approve this|intro/);
    turns = [turn("🌿".repeat(81))];
    await chat.changed(); await fire();
    expect(messages[3]?.payload.aps.alert.body).toBe("🌿".repeat(80) + "…");
    expect(JSON.stringify(messages[4])).not.toContain("🌿");
  } finally { chat.stop(); await apns.stop(); rmSync(f.root, { recursive: true, force: true }); }
});

it("keeps the original deadline through unrelated session changes and cancels on working", async () => {
  const f = fixture();
  let sent = 0;
  const apns = new ApnsMonitor({ stateDir: f.root, config: f.config, usage: { report: async () => ({ providers: [] }) },
    send: async () => { sent++; return { delivered: true }; } });
  let status = "idle";
  let turns = [turn("baseline")];
  const tasks: (() => Promise<void>)[] = [];
  let cancelled = 0;
  const chat = new ChatAlerts({
    stateDir: f.root, apns, resolve: async () => ({ pane: "dispatcher", status }),
    read: async () => ({ turns, status }),
    schedule(task) { tasks.push(task); return () => { cancelled++; }; },
  });
  try {
    apns.devices.upsert(device());
    await chat.changed();
    turns = [turn("finished")];
    await chat.changed();
    for (let i = 0; i < 6; i++) await chat.changed();
    expect(tasks).toHaveLength(1);
    expect(cancelled).toBe(0);
    await tasks[0]!();
    expect(sent).toBe(1);
    turns = [turn("partial")];
    await chat.changed();
    status = "working";
    await chat.changed();
    expect(cancelled).toBe(1);
    status = "idle";
    await chat.changed();
    await tasks[1]!();
    expect(sent).toBe(1);
    await tasks[2]!();
    expect(sent).toBe(2);
  } finally { chat.stop(); await apns.stop(); rmSync(f.root, { recursive: true, force: true }); }
});
