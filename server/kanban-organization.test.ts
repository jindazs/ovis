import { afterEach, beforeEach, expect, it, jest, mock } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { fixtureRunId, organizationFixture } from "./kanban-organization.fixture.ts";
import { organizationStatus, organizationPath } from "./kanban-organization.ts";
import { kanbanDashboard } from "./kanban-dashboard.ts";
import type { KanbanDeps } from "./kanban.ts";

let root: string, fixture: ReturnType<typeof organizationFixture>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ovis-organization-"));
  fixture = organizationFixture(root);
});
afterEach(() => {
  jest.useRealTimers();
  fixture.db.close();
  rmSync(root, { recursive: true, force: true });
});
const panes = (agent_status = "working", agent: string | null = "codex") =>
  [{ pane_id: "fake:p25", agent_status, agent }] as SessionSnapshot["panes"];
const wrapper = "/private/tools/work_sessions.py";
const request = (id: string) => `/private/work-sessions/${id}/request.json`;
const info = (pane_id: string, argv = ["python", wrapper, request(fixtureRunId)]) => ({
  pane_id, foreground_processes: [{ argv, name: "private-name", pid: 987654, cwd: "/private/cwd", cmdline: `private-cmd ${wrapper} ${request(fixtureRunId)}` }],
});
const proof = async (pane: string) => info(pane);
const read = (snapshot = panes(), lookup?: KanbanDeps["paneProcessInfo"]) => organizationStatus(organizationPath(root), snapshot, 123, lookup);
const row = async (snapshot = panes(), lookup?: KanbanDeps["paneProcessInfo"]) => {
  const result = await read(snapshot, lookup);
  if (result.status !== "ok") throw new Error(JSON.stringify(result));
  return result.rows[0];
};

it("checks only the latest matching run against its foreground wrapper and leaves the database unchanged", async () => {
  fixture.db.exec(`
    INSERT INTO work_session_run VALUES(9,367,'fallback',1,'old','attention',100,NULL,NULL);
    INSERT INTO work_session_run VALUES(11,367,'fallback',1,'old','running',99,NULL,NULL);
    INSERT INTO work_session_run VALUES(12,367,'other',1,'other','attention',101,NULL,NULL);
  `);
  const before = readFileSync(fixture.path);
  expect(await row(panes("idle"), proof)).toEqual({ message_id: 367, project: "FixtureProject", state: "running", phase: "fallback",
    assignee: "Alice", stage: "fallback", pane_id: "fake:p25", run_state: "running", started_at: 100,
    finished_at: null, group: "working", liveness: "confirmed" });
  for (const snapshot of [panes("idle"), panes("done"), panes("unknown"), panes("working", null), panes()])
    expect(await row(snapshot)).toMatchObject({ group: "needs_check", liveness: "unconfirmed" });
  expect(await row(panes("blocked"))).toMatchObject({ group: "needs_check", liveness: "blocked" });
  expect(await row([])).toMatchObject({ group: "needs_check", liveness: "pane_missing" });
  expect(readFileSync(fixture.path)).toEqual(before);
  fixture.db.run("UPDATE work_session_run SET state='done' WHERE id=?", [fixtureRunId]);
  expect(await row()).toMatchObject({ group: "waiting", run_state: "done" });
});

it("uses the current WAL and keeps attention, preparation, finished and unmatched runs distinct", async () => {
  const db = fixture.db;
  db.exec("PRAGMA journal_mode=WAL");
  for (const state of ["queued", "assigning", "delegating", "attention"]) {
    db.run("UPDATE delegation SET state=?", [state]);
    expect((await row())?.group).toBe(state === "attention" ? "needs_check" : "waiting");
  }
  db.exec("UPDATE delegation SET state='reviewing'; UPDATE work_session_run SET state='attention'");
  expect((await row())?.group).toBe("needs_check");
  db.exec("UPDATE work_session_run SET state='starting'");
  expect((await row())?.group).toBe("waiting");
  db.exec("UPDATE work_session_run SET state='running', finished_at=200");
  expect((await row())?.group).toBe("waiting");
  db.exec("UPDATE delegation SET phase='review'");
  expect(await row()).toMatchObject({ group: "waiting", stage: null, assignee: null, pane_id: null });
  db.exec("UPDATE delegation SET state='done'");
  expect(await read()).toEqual({ status: "ok", checked_at: 123, rows: [] });
});

it("propagates snapshot failures and reports missing panes without a second lookup", async () => {
  writeFileSync(join(root, "projects.json"), JSON.stringify({ projects: false, organization: { db_path: fixture.path } }));
  for (const fail of [true, false]) {
    let calls = 0;
    const deps = { now: () => 123, sessionSnapshot: async () => {
      calls++;
      if (fail) throw new Error("offline");
      return { workspaces: [] };
    } } as unknown as KanbanDeps;
    const dashboard = kanbanDashboard([], deps, { stateDir: root });
    if (fail) await expect(dashboard).rejects.toThrow("offline");
    else {
      const result = await dashboard;
      expect(result.organization).toMatchObject({ status: "ok", rows: [{ liveness: "herdr_unavailable", group: "needs_check" }] });
      expect(result.entries).toEqual([]);
    }
    expect(calls).toBe(1);
  }
});

it("ignores absent or malformed settings and never creates a missing database", async () => {
  const config = join(root, "projects.json");
  fixture.db.close();
  unlinkSync(fixture.path);
  expect(await read()).toEqual({ status: "unavailable", reason: "missing_file", last_ok_at: null });
  expect(existsSync(fixture.path)).toBe(false);
  for (const value of ["{}", '{"organization":{"db_path":4}}', "{"]) {
    writeFileSync(config, value);
    expect(await read()).toEqual({ status: "unconfigured" });
  }
});

it("reports an exclusive lock with the previous successful check and recovers", async () => {
  expect((await read()).status).toBe("ok");
  fixture.db.exec("BEGIN EXCLUSIVE");
  expect(await organizationStatus(fixture.path, [], 456)).toEqual({ status: "unavailable", reason: "busy", last_ok_at: 123 });
  fixture.db.exec("ROLLBACK");
  expect((await read()).status).toBe("ok");
});

it("rejects schema drift and returns only a reason for unreadable data", async () => {
  fixture.db.exec("ALTER TABLE person DROP COLUMN name");
  expect(await read()).toEqual({ status: "unavailable", reason: "schema_mismatch", last_ok_at: null });
  fixture.db.close();
  writeFileSync(fixture.path, "invalid database");
  expect(await read()).toEqual({ status: "unavailable", reason: "read_error", last_ok_at: null });
});

it("caps open delegations and selects the newest run across stages when the phase is unset", async () => {
  fixture.db.exec(`
    UPDATE delegation SET phase=NULL;
    INSERT INTO work_session_run VALUES(11,367,'review',1,'new','starting',101,NULL,NULL);
    WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < 60)
    INSERT INTO delegation(message_id,project,state) SELECT n,'App','queued' FROM numbers;
  `);
  const result = await read();
  if (result.status !== "ok") throw new Error(JSON.stringify(result));
  expect(result.rows).toHaveLength(50);
  expect(result.rows[0]).toMatchObject({ message_id: 367, stage: "review", pane_id: "new", group: "waiting" });
});

it("requires the wrapper and exact later run path in one foreground argv of the requested pane", async () => {
  const snapshot = panes("idle", null);
  const path = request(fixtureRunId);
  for (const argv of [
    [wrapper, request("b".repeat(32))], [wrapper, request(fixtureRunId + "x")], [wrapper, request("x" + fixtureRunId)],
    ["python", path], ["other_work_sessions.py", path], [path, wrapper], [wrapper, path.replace("work-sessions", "other-work-sessions")],
    [wrapper, path.replace("work-sessions", "work-sessions/subdir")], [wrapper + " " + path],
  ]) {
    expect(await row(snapshot, async (pane) => info(pane, argv))).toMatchObject({ group: "needs_check", liveness: "unconfirmed" });
  }
  expect((await row(snapshot, async () => info("another:pane")))?.liveness).toBe("unconfirmed");
  expect((await row(snapshot, async (pane) => ({ pane_id: pane, foreground_processes: [
    ...info(pane, [wrapper]).foreground_processes, ...info(pane, [path]).foreground_processes,
  ] })))?.liveness).toBe("unconfirmed");
  for (const present of [snapshot, panes("blocked")])
    expect(await row(present, proof)).toMatchObject({ group: "working", liveness: "confirmed" });
});

it("checks only present running panes and keeps process data out of dashboard JSON", async () => {
  const lookup = mock(proof);
  const deps = { now: () => 123, sessionSnapshot: async () => ({ workspaces: [], panes: panes("idle") }), paneProcessInfo: lookup } as unknown as KanbanDeps;
  const result = await kanbanDashboard([], deps, { stateDir: root });
  expect(result.organization).toMatchObject({ rows: [{ group: "working", liveness: "confirmed" }] });
  const json = JSON.stringify(result);
  for (const secret of [fixtureRunId, "run_id", "argv", "cmdline", "pid", "987654", "python", "private", "work_sessions.py", "request.json"])
    expect(json).not.toContain(secret);
  await read([], lookup);
  await organizationStatus(fixture.path, undefined, 123, lookup);
  for (const state of ["queued", "assigning", "delegating", "attention"]) {
    fixture.db.run("UPDATE delegation SET state=?", [state]);
    await read(panes(), lookup);
  }
  fixture.db.exec("UPDATE delegation SET state='running'");
  for (const state of ["starting", "attention", "done"]) {
    fixture.db.run("UPDATE work_session_run SET state=?", [state]);
    await read(panes(), lookup);
  }
  expect(lookup.mock.calls).toEqual([["fake:p25"]]);
});

it("bounds concurrent lookups and isolates timeouts and errors from confirmed rows", async () => {
  const snapshot = panes();
  const ids = new Map<string, string>([["fake:p25", fixtureRunId]]);
  for (let i = 1; i <= 10; i++) {
    const pane = `fake:p${i}`, id = i.toString(16).padStart(32, "0");
    ids.set(pane, id);
    snapshot.push({ ...snapshot[0]!, pane_id: pane });
    fixture.db.run("INSERT INTO delegation VALUES(?, 'App', 'running', NULL, NULL, NULL)", [i]);
    fixture.db.run("INSERT INTO work_session_run VALUES(?, ?, 'review', 1, ?, 'running', 100, NULL, NULL)", [id, i, pane]);
  }
  jest.useFakeTimers();
  const lookup = mock(async (pane: string) => {
    if (pane === "fake:p25") return new Promise<never>(() => {});
    if (pane === "fake:p10") throw new Error("private-error");
    return info(pane, [wrapper, request(ids.get(pane)!)]);
  });
  const pending = read(snapshot, lookup);
  expect(lookup).toHaveBeenCalledTimes(10);
  jest.advanceTimersByTime(1500);
  const result = await pending;
  if (result.status !== "ok") throw new Error(JSON.stringify(result));
  expect(result.rows.filter((item) => item.group === "working")).toHaveLength(8);
  expect(result.rows.filter((item) => item.group === "needs_check" && item.liveness === "unconfirmed").map((item) => item.message_id)).toEqual([367, 10, 1]);
  expect(JSON.stringify(result)).not.toContain("private-error");
});
