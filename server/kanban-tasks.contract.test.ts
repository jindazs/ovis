import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { accountRouteAction } from "./account/account-row-rights.ts";
import { dispatchMutationRegistered } from "./dispatch-routes.ts";
import { handleKanbanRequest, KanbanStore, type KanbanDeps } from "./kanban.ts";
import type { TaskKind } from "./kanban-tasks.ts";

// Fake snapshot, no git/services/herdr; isolated disposable state.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ovis-task-contract-")); roots.push(root);
  const store = new KanbanStore(root, () => 100);
  const deps = { now: () => 100, sessionSnapshot: async () => ({ workspaces: [], panes: [] }) as unknown as SessionSnapshot } as unknown as KanbanDeps;
  const request = async (path: string, method = "POST", body?: unknown, raw = false) => (await handleKanbanRequest(new Request(`http://localhost${path}`, { method, ...(body === undefined ? {} : { body: raw ? body as string : JSON.stringify(body) }) }), path, store, deps, { timeout() {} }, { stateDir: root }))!;
  return { root, store, request };
}
const singular = (kind: TaskKind) => kind === "todos" ? "todo" : "followup";
const createPath = (kind: TaskKind) => `/api/kanban/projects/Project%20%E6%97%A5/${kind}`;
const closePath = (kind: TaskKind, action = "done") => `/api/kanban/${kind}/${action}`;
const body = { text: " Task ", date: "2026-12-26", card_id: " card " };
async function error(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ error: { code, message: expect.any(String) } });
}

describe("project todo/followup API", () => {
  it.each(["todos", "followups"] as const)("creates and closes %s idempotently and rejects cross-state/project transitions", async (kind) => {
    const f = fixture();
    const made = await f.request(createPath(kind), "POST", body);
    expect(made.status).toBe(201);
    const name = singular(kind);
    const task = (await made.json())[name];
    expect(task).toMatchObject({ id: 1, project: "Project 日", text: "Task", state: "open", created_at: 100, done_at: null, drop_reason: null });
    expect(task).toMatchObject(kind === "todos" ? { card_ids: ["card"] } : { due_date: "2026-12-26", card_id: "card" });
    await error(await f.request(closePath(kind), "POST", { id: 1, project: "Other" }), 409, "project_mismatch");
    const done = await (await f.request(closePath(kind), "POST", { id: 1, project: "Project 日", card_id: "extra" })).json();
    expect(done[name]).toMatchObject({ state: "done", done_at: 100 });
    expect(await (await f.request(closePath(kind), "POST", { id: 1, card_id: "extra" })).json()).toEqual(done);
    await error(await f.request(closePath(kind), "POST", { id: 1, project: "Other" }), 409, "project_mismatch");
    await error(await f.request(closePath(kind, "drop"), "POST", { id: 1 }), 409, `${name}_done`);
    const second = (await (await f.request(createPath(kind), "POST", body)).json())[name];
    const dropped = await (await f.request(closePath(kind, "drop"), "POST", { id: second.id, reason: " Obsolete " })).json();
    expect(dropped[name]).toMatchObject({ state: "dropped", done_at: 100, drop_reason: "Obsolete" });
    expect(await (await f.request(closePath(kind, "drop"), "POST", { id: second.id })).json()).toEqual(dropped);
    await error(await f.request(closePath(kind), "POST", { id: second.id }), 409, `${name}_dropped`);
    expect(new KanbanStore(f.root).projectStatus()).toEqual(f.store.projectStatus());
  });

  it.each(["todos", "followups"] as const)("validates %s text, optional fields, ids, projects, methods and JSON", async (kind) => {
    const f = fixture();
    const invalid = `invalid_${singular(kind)}`;
    for (const patch of [{ text: null }, { text: 1 }, { text: " " }, { text: "😀".repeat(501) }, { text: "a\nb" }, { text: "a\rb" }, { text: "a\u2028b" }, { text: "a\u2029b" }, { card_id: " " }, { card_id: 1 }]) {
      await error(await f.request(createPath(kind), "POST", { ...body, ...patch }), 400, invalid);
    }
    expect((await f.request(createPath(kind), "POST", { ...body, text: "😀".repeat(500), card_id: null })).status).toBe(201);
    for (const action of ["done", "drop"]) {
      for (const id of [null, 0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 1]) await error(await f.request(closePath(kind, action), "POST", { id }), 400, invalid);
      await error(await f.request(closePath(kind, action), "POST", {}), 400, invalid);
      await error(await f.request(closePath(kind, action), "POST", { id: 900 }), 404, `${singular(kind)}_not_found`);
      for (const project of [null, " ", "a/b", "a\\b", 1]) await error(await f.request(closePath(kind, action), "POST", { id: 1, project }), 400, "invalid_project");
    }
    for (const reason of [" ", 3, "a\nb", "😀".repeat(301)]) await error(await f.request(closePath(kind, "drop"), "POST", { id: 1, reason }), 400, invalid);
    expect((await f.request(closePath(kind, "drop"), "POST", { id: 1, reason: "😀".repeat(300) })).status).toBe(200);
    for (const path of [createPath(kind), closePath(kind), closePath(kind, "drop")]) {
      await error(await f.request(path, "GET"), 400, "method_not_allowed");
      await error(await f.request(path, "POST", "{", true), 400, "invalid_json");
      await error(await f.request(path, "POST", []), 400, "invalid_body");
    }
    for (const project of ["%", "%2F", "%20", "a%5Cb"]) await error(await f.request(`/api/kanban/projects/${project}/${kind}`, "POST", body), 400, "invalid_project");
  });

  it("validates real calendar dates and strict format including leap-year rules", async () => {
    const f = fixture();
    for (const date of [undefined, null, 20261226, "2026-02-30", "2026-02-29", "1900-02-29", "2026-2-03", "2026-02-3", "2026-00-01", "2026-13-01", "2026-01-00", "2026-04-31", "2026-12-26T00:00:00Z", " 2026-12-26 ", "0000-01-01"]) {
      await error(await f.request(createPath("followups"), "POST", { ...body, date }), 400, "invalid_followup");
    }
    for (const date of ["2024-02-29", "2000-02-29", "0001-01-01", "9999-12-31"]) expect((await f.request(createPath("followups"), "POST", { ...body, date })).status).toBe(201);
  });

  it.each(["todos", "followups"] as const)("returns documented open %s limits with a clear message", async (kind) => {
    const f = fixture();
    for (let i = 0; i < (kind === "todos" ? 50 : 30); i++) expect((await f.request(createPath(kind), "POST", body)).status).toBe(201);
    const result = await f.request(createPath(kind), "POST", body);
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ error: { code: `too_many_${kind}`, message: `A project may have at most ${kind === "todos" ? 50 : 30} open ${kind}` } });
  });

  it("caps todo links on done replay and validates card_id", async () => {
    const f = fixture(); await f.request(createPath("todos"), "POST", body);
    for (const card_id of ["", " ", 1]) await error(await f.request(closePath("todos"), "POST", { id: 1, card_id }), 400, "invalid_todo");
    for (let i = 1; i < 10; i++) expect((await f.request(closePath("todos"), "POST", { id: 1, card_id: `c${i}` })).status).toBe(200);
    expect((await f.request(closePath("todos"), "POST", { id: 1, card_id: "c9" })).status).toBe(200);
    await error(await f.request(closePath("todos"), "POST", { id: 1, card_id: "extra" }), 409, "too_many_card_links");
  });

  it("registers every mutation under the existing account drive policy", () => {
    for (const kind of ["todos", "followups"] as const) for (const path of [createPath(kind), closePath(kind), closePath(kind, "drop")]) {
      expect(dispatchMutationRegistered("POST", path)).toBe(true);
      expect(accountRouteAction("POST", path)).toEqual({ action: "drive" });
      expect(dispatchMutationRegistered("PUT", path)).toBe(false);
    }
  });
});
