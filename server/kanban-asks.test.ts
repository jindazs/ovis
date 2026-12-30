import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KanbanProjectStatus, KanbanUserAsk, KanbanUserAskAnswer } from "../shared/kanban.ts";
import { KanbanStore } from "./kanban.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const state = mkdtempSync(join(tmpdir(), "ovis-kanban-asks-"));
  roots.push(state);
  let now = 100;
  return { state, store: new KanbanStore(state, () => ++now), reload: () => new KanbanStore(state), path: join(state, "kanban.json") };
}
const question = { kind: "question", text: "Choose?", options: ["Yes", "No"] } as const;
const create = (store: KanbanStore, project = "App") => store.createAsk(project, { ...question, options: [...question.options] });
const answer = (request_id = "req-1"): KanbanUserAskAnswer => ({ text: "Comment", option: "Yes", at: 200, request_id, source: "ui" });
function errorCode(run: () => unknown, code: string) {
  try { run(); throw new Error("Expected a rejection"); } catch (error) { expect(error).toHaveProperty("code", code); }
}

describe("project status and asks store", () => {
  it("roundtrips optional details at the Unicode limits alongside legacy asks", () => {
    const { store, reload } = fixture();
    const legacy = create(store);
    const details = { detail: "🌱".repeat(20000), option_details: [null, "🌱".repeat(1000)], recommended: "No" };
    const made = store.createAsk("App", { ...question, options: [...question.options], ...details });
    expect(made).toMatchObject(details);
    expect(reload().projectStatus().App!.asks).toEqual([legacy, made]);
    expect(reload().getAsk(legacy.id)).not.toHaveProperty("detail");
  });

  it("uses the card route for older open asks and preserves the route of older recorded answers", () => {
    const { store, path, reload } = fixture();
    const open = create(store);
    const answered = create(store);
    store.answerAsk(answered.id, 0, answer());
    const status = store.projectStatus().App!;
    writeFileSync(path, JSON.stringify({ cards: [], project_status: {
      App: { ...status, asks: status.asks.map((ask) => ({ ...ask, card_id: "card" })) },
    } }));
    const restarted = reload();
    expect(restarted.getAsk(open.id)).toMatchObject({ route: "card", fallback_ms: 120_000 });
    expect(restarted.answerAsk(open.id, 0, answer("new-answer"))).toMatchObject({ routing: { phase: "pending" } });
    expect(restarted.getAsk(answered.id)).toMatchObject({ state: "answered", answer: answer() });
    expect(restarted.getAsk(answered.id)).not.toHaveProperty("route");
  });

  it("roundtrips reports and every ask state alongside existing cards and requests", () => {
    const { state, path, store, reload } = fixture();
    const card = store.add("Existing card", "", null);
    store.setRequest("App", "Existing request");
    store.setStatus("App", { goal: " Goal ", report: "First\nSecond", next: "Next" });
    const open = create(store);
    const answered = create(store);
    store.answerAsk(answered.id, 0, answer());
    const resolved = create(store);
    store.resolveAsk(resolved.id, " Done ");
    const cancelled = create(store);
    store.cancelAsk(cancelled.id, " No longer needed ");
    expect(reload().projectStatus()).toEqual(store.projectStatus());
    expect(reload().get(card.id)).toEqual(card);
    expect(reload().projectRequests()).toEqual(store.projectRequests());
    expect(reload().getAsk(open.id)).toMatchObject({ state: "open", revision: 0 });
    expect(reload().getAsk(answered.id)).toMatchObject({ state: "answered", revision: 1, answer: answer() });
    expect(reload().getAsk(resolved.id)).toMatchObject({ state: "resolved", revision: 1, answer: { source: "kd", text: "Done", request_id: null } });
    expect(reload().getAsk(cancelled.id)).toMatchObject({ state: "cancelled", cancel_reason: "No longer needed" });
    expect(JSON.parse(readFileSync(path, "utf8")).ask_seq).toBe(cancelled.id);
    const external = store.projectStatus();
    external.App!.asks.length = 0;
    store.getAsk(open.id)!.options.push("Outside");
    expect(store.getAsk(open.id)?.options).toEqual(["Yes", "No"]);
    expect(new KanbanStore(state).projectStatus().App!.asks).toHaveLength(4);
  });

  it("notifies after saved changes and keeps final-state operations and answer replay idempotent", () => {
    const { store, reload } = fixture();
    let changes = 0;
    const saved: { actual: unknown; expected: unknown }[] = [];
    const stop = store.onChange(() => { changes++; saved.push({ actual: reload().projectStatus(), expected: store.projectStatus() }); });
    store.setStatus("App", {});
    const ask = create(store);
    const recorded = store.answerAsk(ask.id, 0, answer());
    expect(store.answerAsk(ask.id, 0, answer())).toEqual(recorded);
    errorCode(() => store.answerAsk(ask.id, 0, answer("req-2")), "stale_ask");
    const resolved = store.resolveAsk(ask.id, "Ignored because already answered");
    expect(resolved.answer).toEqual(answer());
    expect(resolved.revision).toBe(2);
    expect(store.resolveAsk(ask.id)).toEqual(resolved);
    errorCode(() => store.cancelAsk(ask.id), "ask_resolved");
    const cancelled = store.cancelAsk(create(store).id);
    expect(store.cancelAsk(cancelled.id)).toEqual(cancelled);
    errorCode(() => store.resolveAsk(cancelled.id), "ask_cancelled");
    expect(changes).toBe(6);
    for (const { actual, expected } of saved) expect(actual).toEqual(expected);
    stop();
    create(store, "Other");
    expect(changes).toBe(6);
    errorCode(() => store.answerAsk(999, 0, answer()), "ask_not_found");
  });

  it("drops malformed asks and status records on load and ignores future fields", () => {
    const { store, path, reload } = fixture();
    const valid = create(store);
    const bad: Partial<KanbanUserAsk>[] = [
      { id: -1 }, { id: 1.5 }, { project: "Other" }, { revision: -1 }, { kind: "other" as "question" },
      { text: "" }, { text: "x".repeat(1001) }, { options: ["A", " A "] }, { options: ["A\nB"] },
      { card_id: 1 as unknown as string }, { blocking: "yes" as unknown as boolean }, { state: "unknown" as "open" },
      { created_at: -1 }, { resolved_at: 20 }, { cancel_reason: "Unexpected" }, { answer: answer() },
      { state: "answered" }, { state: "resolved" }, { state: "answered", answer: { ...answer(), option: "Unknown" } },
      { state: "answered", answer: { ...answer(), request_id: null } },
    ];
    const status = store.projectStatus().App!;
    writeFileSync(path, JSON.stringify({ cards: [], project_status: {
      App: { ...status, future: { todos: [] }, asks: [null, {}, ...bad.map((patch) => ({ ...valid, ...patch })), { ...valid, future: true }] },
      "Bad/name": status, badText: { ...status, goal: "x".repeat(501) }, missingTexts: { asks: [], reported_at: null }, badTime: { ...status, reported_at: -1 }, badAsks: { ...status, asks: {} },
    } }));
    expect(reload().projectStatus()).toEqual({ App: status, badText: { ...status, goal: null, asks: [] }, missingTexts: { ...status, asks: [], reported_at: null } });
  });

  it("keeps asks when individual loaded report fields are missing or invalid", () => {
    const { store, path, reload } = fixture();
    const ask = create(store);
    const status = store.projectStatus().App!;
    for (const patch of [{ goal: 3, report: "x".repeat(501), next: "One\nTwo" }, { goal: undefined, report: undefined, next: undefined }]) {
      writeFileSync(path, JSON.stringify({ cards: [], project_status: { App: { ...status, ...patch } } }));
      expect(reload().projectStatus().App).toEqual({ ...status, goal: null, report: null, next: null, asks: [ask] });
    }
  });

  it("never reuses global ids after closing, trimming or reload, including a lost counter", () => {
    const { store, path, reload } = fixture();
    for (let i = 0; i < 25; i++) store.resolveAsk(create(store).id);
    expect(create(store, "Other").id).toBe(26);
    expect(create(reload()).id).toBe(27);
    const data = JSON.parse(readFileSync(path, "utf8"));
    delete data.ask_seq;
    // Recover even an id on an entry dropped during validation.
    data.project_status.App.asks.push({ id: 100 });
    writeFileSync(path, JSON.stringify(data));
    expect(create(reload()).id).toBe(101);
    const trimmed = JSON.parse(readFileSync(path, "utf8"));
    trimmed.ask_seq = 200;
    writeFileSync(path, JSON.stringify(trimmed));
    expect(create(reload(), "Third").id).toBe(201);
  });

  it("counts answered asks toward the 30-open limit independently for each project", () => {
    const { store, reload } = fixture();
    const first = create(store);
    store.answerAsk(first.id, 0, answer());
    for (let i = 1; i < 30; i++) create(store);
    errorCode(() => create(store), "too_many_asks");
    errorCode(() => create(reload()), "too_many_asks");
    expect(create(store, "Other").id).toBe(31);
    store.resolveAsk(first.id);
    expect(create(store).id).toBe(32);
  });

  it("keeps the 20 most recent closures per project by closure time on write and load", () => {
    const { store, path, reload } = fixture();
    const first = create(store);
    const closed: number[] = [];
    for (let i = 0; i < 23; i++) {
      const ask = create(store);
      if (i % 2) store.cancelAsk(ask.id); else store.resolveAsk(ask.id);
      closed.push(ask.id);
    }
    store.resolveAsk(first.id);
    expect(reload().projectStatus().App!.asks.map((ask) => ask.id)).toEqual([first.id, ...closed.slice(-19).reverse()]);
    const status = store.projectStatus().App!;
    const entries = Array.from({ length: 25 }, (_, i) => ({ ...status.asks[0]!, id: i + 1, resolved_at: 1000 + i }));
    writeFileSync(path, JSON.stringify({ cards: [], project_status: { App: { ...status, asks: entries }, Other: { ...status, asks: [] } } }));
    expect(reload().projectStatus().App!.asks.map((ask) => ask.id)).toEqual(entries.slice(-20).reverse().map((ask) => ask.id));
    expect(create(reload(), "Other").id).toBe(26);
  });

  it("validates status lengths by Unicode character, supports clearing, and allows report newlines only", () => {
    const { store, reload } = fixture();
    for (const key of ["goal", "report", "next"] as const) {
      expect(store.setStatus("App", { [key]: "😀".repeat(500) })[key]).toBe("😀".repeat(500));
      errorCode(() => store.setStatus("App", { [key]: "😀".repeat(501) }), "invalid_status");
      errorCode(() => store.setStatus("App", { [key]: 12 } as unknown as Partial<KanbanProjectStatus>), "invalid_status");
    }
    const before = store.setStatus("App", { report: " Line one\nLine two " });
    for (const key of ["goal", "next"] as const) for (const newline of ["\r", "\n", "\u2028", "\u2029"]) errorCode(() => store.setStatus("App", { [key]: `One${newline}Two` }), "invalid_status");
    expect(store.setStatus("App", { goal: null, next: " " })).toMatchObject({ goal: null, next: null, report: "Line one\nLine two" });
    expect(store.setStatus("App", {}).reported_at).toBeGreaterThan(before.reported_at!);
    expect(reload().projectStatus()).toEqual(store.projectStatus());
    expect(store.setStatus("__proto__", { goal: "Safe" }).goal).toBe("Safe");
    expect(reload().projectStatus()["__proto__"]?.goal).toBe("Safe");
  });

  it("validates and normalizes new asks and answers without changing saved state on rejection", () => {
    const { store, reload } = fixture();
    for (const project of ["", " ", "A/B", "A\\B"]) {
      errorCode(() => create(store, project), "invalid_project");
      errorCode(() => store.setStatus(project, {}), "invalid_project");
    }
    const invalid = [
      { kind: "invalid" }, { text: " " }, { text: "😀".repeat(1001) }, { options: Array(7).fill("A") },
      { options: ["A", " A "] }, { options: [""] }, { options: ["😀".repeat(61)] }, { options: ["A\nB"] },
      { options: [3] }, { blocking: "yes" }, { card_id: " " },
    ];
    for (const patch of invalid) errorCode(() => store.createAsk("App", { ...question, options: [], ...patch } as never), "invalid_ask");
    const ask = store.createAsk("日本語 project", { kind: "action", text: ` ${"😀".repeat(998)}\nX `, options: [" 😀 "], card_id: " card ", blocking: true });
    expect(ask).toMatchObject({ id: 1, text: `${"😀".repeat(998)}\nX`, options: ["😀"], card_id: "card", blocking: true });
    const q = create(store);
    for (const patch of [{ option: "Unknown" }, { text: "x".repeat(1001) }, { request_id: "bad id" }, { at: -1 }, { source: "kd", request_id: null }]) errorCode(() => store.answerAsk(q.id, 0, { ...answer(), ...patch } as KanbanUserAskAnswer), "invalid_ask");
    errorCode(() => store.answerAsk(q.id, 1, answer()), "stale_ask");
    expect(store.getAsk(q.id)?.state).toBe("open");
    expect(reload().projectStatus()).toEqual(store.projectStatus());
  });
});
