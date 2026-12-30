import { expect, it, spyOn } from "bun:test";
import { buildHomeRows } from "../src/lib/home.ts";
import { filterHomeRows } from "../src/lib/home-asks.ts";
import { cardInProgress, localDate, projectChecks } from "../server/kanban-checks.ts";
import type { KanbanDashboard, KanbanProjectStatus } from "../shared/kanban.ts";

it("demo dashboard exposes every ask kind and answers with stale/replay/read-only semantics", async () => {
  const saved = new Map(["setTimeout", "clearTimeout", "window", "location", "PushManager"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const clock = spyOn(Date, "now").mockReturnValue(new Date(2032, 11, 30, 12).getTime());
  try {
    globalThis.setTimeout = (() => 0) as never;
    globalThis.clearTimeout = (() => {}) as never;
    const storage = new Map<string, string>();
    const demo = { fetch, WebSocket, EventSource: class {}, localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } };
    Object.defineProperty(globalThis, "window", { configurable: true, value: demo });
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://demo.test/demo/app/") });
    const transport = "../site/demo/transport.ts?asks";
    await import(transport);
    const data = await (await demo.fetch("/api/kanban/dashboard")).json() as KanbanDashboard;
    expect(data.projects.length).toBeGreaterThanOrEqual(4);
    expect(filterHomeRows(buildHomeRows(data), "progress").length).toBeGreaterThan(0);
    const working = data.entries.find((entry) => entry.state === "working")!;
    expect(working.card.column).toBe("active");
    expect(data.projects.find((project) => project.card_ids.includes(working.card.id))!.counts.working).toBeGreaterThan(0);
    const approval = data.entries.find((entry) => entry.card.awaiting_approval)!;
    expect(approval.state).toBe("review"); expect(approval.card.approval_prompt).toBeTruthy();
    const approvalProject = data.projects.find((project) => project.card_ids.includes(approval.card.id))!;
    expect(approvalProject.status!.attention_count).toBe(approvalProject.status!.asks.filter((ask) => ask.state === "open").length + 1);
    const calm = data.projects.find((project) => project.status!.asks.length === 0)!;
    expect(calm).toBeDefined(); expect(calm.status).toMatchObject({ attention_count: 0 });
    expect(calm.status!.goal).toBeTruthy(); expect(calm.status!.report).toBeTruthy(); expect(calm.status!.next).toBeTruthy();
    const unmatched = data.projects.filter((project) => project.key.startsWith("status:"));
    expect(unmatched).toHaveLength(3);
    for (const project of unmatched) expect(project).toMatchObject({ repo_root: "", missing: true, summary: null, workspace_id: null, git: null, card_ids: [], services: [], parked: [], recent_closed: [], counts: { working: 0, review: 0, limit: 0, attention: 0 } });
    const asks = data.projects.flatMap((project) => project.status?.asks ?? []);
    expect(new Set(asks.map((ask) => ask.kind))).toEqual(new Set(["question", "approval", "action"]));
    expect(asks.some((ask) => ask.state === "answered")).toBe(true);
    expect(asks.some((ask) => ask.blocking)).toBe(true);
    const detailed = asks.find((ask) => ask.detail)!;
    expect(detailed.option_details).toHaveLength(detailed.options.length);
    expect(detailed.options).toContain(detailed.recommended!);
    expect(asks.some((ask) => ask.state === "open" && !ask.detail)).toBe(true);
    expect(data.attention!.count).toBe(data.projects.reduce((sum, project) => sum + project.status!.attention_count, 0));
    // Soft checks must exactly match the server computation, without adding explicit attention.
    const expectedChecks = data.projects.map((project) => {
      const status = project.status!;
      expect(status.todos).toBeArray(); expect(status.followups).toBeArray();
      const owned = data.entries.filter((entry) => project.card_ids.includes(entry.card.id));
      const expected = projectChecks(status as KanbanProjectStatus, owned.some((entry) => cardInProgress(entry.card)), data.generated_at);
      expect(status).toMatchObject(expected);
      return { project: project.name, flags: expected.flags, due_followups: expected.due_followup_count };
    }).filter((project) => project.flags.length > 0);
    expect(data.check).toEqual({ count: expectedChecks.length, projects: expectedChecks });
    expect(new Set(expectedChecks.flatMap((project) => project.flags))).toEqual(new Set(["stale_report", "todo_without_next", "answered_unhandled", "followup_due"]));
    expect(data.attention!.count).toBe(5); // Phase 1: four open asks and one card approval.
    const plan = data.projects.find((project) => project.name === "followup-plan")!;
    expect(plan.status).toMatchObject({ attention_count: 0, open_todo_count: 3, due_followup_count: 1, flags: ["stale_report", "todo_without_next", "followup_due"] });
    expect(plan.status!.todos!.every((todo) => todo.state === "open" && todo.card_ids.length > 0)).toBe(true);
    expect(plan.status!.todos!.flatMap((todo) => todo.card_ids).every((id) => data.entries.some((entry) => entry.card.id === id))).toBe(true);
    expect(plan.status!.followups!.length).toBeGreaterThan(3);
    expect(plan.status!.followups![0]!.due_date).toBe("2032-12-30");
    expect(plan.status!.followups![1]!.due_date).toBe("2033-01-02");
    expect(plan.status!.followups!.some((followup) => followup.due_date > localDate(data.generated_at))).toBe(true);
    const ask = asks.find((ask) => ask.state === "open" && ask.options.length)!;
    const file = new File(["approved"], "review.txt", { type: "text/plain" });
    const upload = { method: "POST", headers: { "x-ovis-filename": "review.txt" }, body: file };
    const pane = await demo.fetch(`/api/pane/attachment?pane_id=${encodeURIComponent(data.dispatcher.pane_id!)}`, upload);
    expect(pane.status).toBe(201);
    expect(await pane.json()).toMatchObject({ attachment: { name: "review.txt", size: 8 } });
    const attached = await demo.fetch(`/api/kanban/asks/attachment?id=${ask.id}`, upload);
    expect(attached.status).toBe(201);
    const { ref, attachment } = await attached.json();
    const input = { id: ask.id, revision: ask.revision, request_id: "demo-ask-answer", option: ask.options[0], text: "Looks good", attachment_refs: [ref], dispatcher_pane_id: data.dispatcher.pane_id };
    const answer = (body: object) => demo.fetch("/api/kanban/asks/answer", { method: "POST", body: JSON.stringify(body) });
    const stale = await answer({ ...input, revision: ask.revision + 1 });
    expect(stale.status).toBe(409); expect((await stale.json()).error.code).toBe("stale_ask");
    const result = await (await answer(input)).json();
    expect(result.ask).toMatchObject({ state: "answered", revision: ask.revision + 1, answer: { option: ask.options[0], text: "Looks good", request_id: input.request_id, attachments: [attachment] } });
    expect(result.send).toMatchObject({ ok: true, state: "queued" });
    expect((await (await answer(input)).json()).duplicate).toBe(true);
    const updated = await (await demo.fetch("/api/kanban/dashboard")).json() as KanbanDashboard;
    expect(updated.attention!.count).toBe(data.attention!.count - 1);
    expect(updated.projects.find((project) => project.status!.asks.some((item) => item.id === ask.id))!.status!.flags).toContain("answered_unhandled");
    const approved = await demo.fetch("/api/kanban/approval", { method: "POST", body: JSON.stringify({ id: approval.card.id, revision: approval.card.approval_revision, decision: "approve", request_id: "demo-home-approval", dispatcher_pane_id: data.dispatcher.pane_id, locale: "en" }) });
    expect(approved.status).toBe(200);
    expect((await approved.json()).card.approval_decision.decision).toBe("approve");
    const refreshed = await (await demo.fetch("/api/kanban/dashboard")).json() as KanbanDashboard;
    expect(refreshed.entries.find((entry) => entry.card.id === approval.card.id)!.card.approval_decision!.decision).toBe("approve");
    expect(refreshed.entries).toHaveLength(data.entries.length);
    Object.defineProperty(globalThis, "location", { configurable: true, value: new URL("http://demo.test/demo/app/?demo_devices=watch") });
    const watchTransport = "../site/demo/transport.ts?asks-watch";
    await import(watchTransport);
    const denied = await answer({ ...input, request_id: "watch-replay" });
    expect(denied.status).toBe(403);
  } finally {
    clock.mockRestore();
    for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
});
