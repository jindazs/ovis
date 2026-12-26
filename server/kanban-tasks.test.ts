import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KanbanStore } from "./kanban.ts";
import { taskLimit, type TaskKind } from "./kanban-tasks.ts";

// Disposable state only; no herdr session or user board.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ovis-tasks-")); roots.push(root);
  let now = 100;
  const store = new KanbanStore(root, () => now++);
  const path = join(root, "kanban.json");
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  const write = (value: unknown) => writeFileSync(path, JSON.stringify(value));
  const reload = () => new KanbanStore(root, () => now++);
  return { root, store, read, write, reload };
}
const create = (store: KanbanStore, kind: TaskKind, project = "App") => kind === "todos" ? store.createTodo(project, { text: " Task ", card_id: " card " }) : store.createFollowup(project, { text: " Follow up ", date: "2026-12-26", card_id: " card " });
const code = (fn: () => unknown, expected: string) => {
  try { fn(); throw new Error("expected rejection"); } catch (error) { expect(error).toHaveProperty("code", expected); }
};

describe("project todos and followups store", () => {
  it("roundtrips independent ids, reports, asks, linked tasks and every closure state", () => {
    const f = fixture();
    f.store.setStatus("App", { goal: "Goal" });
    f.store.createAsk("App", { kind: "question", text: "Ask?" });
    for (const kind of ["todos", "followups"] as const) {
      const task = create(f.store, kind);
      expect(task).toMatchObject({ id: 1, project: "App", state: "open", done_at: null, drop_reason: null });
      expect(create(f.store, kind, "Other").id).toBe(2);
      const done = f.store.finishTask(kind, "done", { id: task.id, project: "App", card_id: "second" });
      expect(done).toMatchObject({ state: "done", done_at: expect.any(Number) });
      expect(f.store.finishTask(kind, "done", { id: task.id, card_id: "second" })).toEqual(done);
      if (kind === "todos") expect(done).toHaveProperty("card_ids", ["card", "second"]);
      code(() => f.store.finishTask(kind, "dropped", { id: task.id }), kind === "todos" ? "todo_done" : "followup_done");
      const third = create(f.store, kind);
      const dropped = f.store.finishTask(kind, "dropped", { id: third.id, reason: " Obsolete " });
      expect(dropped).toMatchObject({ state: "dropped", drop_reason: "Obsolete" });
      expect(f.store.finishTask(kind, "dropped", { id: third.id, reason: "Changed" })).toEqual(dropped);
      code(() => f.store.finishTask(kind, "done", { id: third.id }), kind === "todos" ? "todo_dropped" : "followup_dropped");
      code(() => f.store.finishTask(kind, "dropped", { id: third.id, project: "Other" }), "project_mismatch");
    }
    expect(f.reload().projectStatus()).toEqual(f.store.projectStatus());
    expect(f.read()).toMatchObject({ ask_seq: 1, todo_seq: 3, followup_seq: 3 });
  });

  it.each(["todos", "followups"] as const)("enforces %s limits independently, trims closures and never reuses ids after reload/deletion", (kind) => {
    const f = fixture();
    const ids = Array.from({ length: taskLimit(kind) }, () => create(f.store, kind).id);
    const before = f.read();
    code(() => create(f.store, kind), `too_many_${kind}`);
    expect(f.read()).toEqual(before);
    expect(create(f.store, kind, "Other").id).toBe(taskLimit(kind) + 1);
    for (const id of ids) f.store.finishTask(kind, id % 2 ? "done" : "dropped", { id });
    const retained = f.store.projectStatus().App![kind];
    expect(retained).toHaveLength(20);
    expect(retained.map((task) => task.id)).toEqual(ids.slice(-20).reverse());
    expect(f.reload().projectStatus()).toEqual(f.store.projectStatus());
    const saved = f.read();
    delete saved.project_status.Other;
    saved.project_status.App[kind] = [];
    f.write(saved);
    expect(create(f.reload(), kind).id).toBe(taskLimit(kind) + 2);
  });

  it("loads phase-1 records with empty arrays, drops malformed entries, dedupes ids, recovers raw high-water marks", () => {
    const f = fixture();
    const todo = create(f.store, "todos");
    const followup = create(f.store, "followups");
    const saved = f.read();
    const original = saved.project_status.App;
    saved.todo_seq = 0; saved.followup_seq = 0;
    saved.project_status.Old = { goal: "Old", report: null, next: null, reported_at: null, asks: [] };
    saved.project_status.App.todos = [todo, { ...todo }, ...[
      { id: 80, text: "\n" }, { id: 81, project: "Other" }, { id: 82, state: "invalid" },
      { id: 83, card_ids: [null] }, { id: 84, card_ids: Array(11).fill("a") },
      { id: 85, state: "done", done_at: null }, { id: 86, created_at: -1 },
      { id: 87, drop_reason: "reason" }, { id: 88, card_ids: ["same", "same"] },
    ].map((patch) => ({ ...todo, ...patch }))];
    saved.project_status.App.followups = [followup, ...[
      { id: 90, due_date: "2026-02-30" }, { id: 91, card_id: "" },
      { id: 92, state: "dropped", done_at: 4, drop_reason: "x".repeat(301) },
      { id: 93, text: "one\ntwo" },
    ].map((patch) => ({ ...followup, ...patch }))];
    saved.project_status.Bad = { ...original, todos: [{ ...todo, id: 100 }], followups: [{ ...followup, id: 110 }], reported_at: -1 };
    f.write(saved);
    const store = f.reload();
    expect(store.projectStatus().Old).toMatchObject({ todos: [], followups: [] });
    expect(store.projectStatus().Bad).toBeUndefined();
    expect(store.projectStatus().App!.todos as unknown[]).toEqual([todo]);
    expect(store.projectStatus().App!.followups as unknown[]).toEqual([followup]);
    expect(create(store, "todos").id).toBe(101);
    expect(create(store, "followups").id).toBe(111);
    expect(f.reload().projectStatus()).toEqual(store.projectStatus());
  });

  it.each(["todos", "followups"] as const)("trims loaded %s using closure time then id, before recovering counter", (kind) => {
    const f = fixture();
    const task = create(f.store, kind);
    const saved = f.read();
    saved.project_status.App[kind] = Array.from({ length: 25 }, (_, i) => ({ ...task, id: i + 1, state: "done", done_at: 200 }));
    delete saved[kind === "todos" ? "todo_seq" : "followup_seq"];
    f.write(saved);
    const loaded = f.reload();
    expect(loaded.projectStatus().App![kind].map((item) => item.id)).toEqual(Array.from({ length: 20 }, (_, i) => 25 - i));
    expect(create(loaded, kind).id).toBe(26);
  });

  it("appends and deduplicates links on done replay while preserving closure time, rejects an eleventh link atomically", () => {
    const f = fixture();
    const todo = f.store.createTodo("App", { text: "Task" });
    const done = f.store.finishTask("todos", "done", { id: todo.id });
    for (let i = 0; i < 10; i++) f.store.finishTask("todos", "done", { id: todo.id, card_id: `c${i}` });
    expect(f.store.finishTask("todos", "done", { id: todo.id, card_id: "c9" })).toMatchObject({ done_at: done.done_at, card_ids: Array.from({ length: 10 }, (_, i) => `c${i}`) });
    const before = f.read();
    code(() => f.store.finishTask("todos", "done", { id: todo.id, card_id: "extra" }), "too_many_card_links");
    expect(f.read()).toEqual(before);
  });

  it.each(["todos", "followups"] as const)("refuses exhausted %s ids without mutating state", (kind) => {
    const f = fixture(); create(f.store, kind);
    const saved = f.read(); saved[kind === "todos" ? "todo_seq" : "followup_seq"] = Number.MAX_SAFE_INTEGER; f.write(saved);
    code(() => create(f.reload(), kind), kind === "todos" ? "todo_id_exhausted" : "followup_id_exhausted");
    expect(f.read()).toEqual(saved);
  });
});
