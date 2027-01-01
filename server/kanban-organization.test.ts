import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { organizationFixture } from "./kanban-organization.fixture.ts";
import { organizationStatus, organizationPath } from "./kanban-organization.ts";
import { kanbanDashboard } from "./kanban-dashboard.ts";
import type { KanbanDeps } from "./kanban.ts";

let root: string, fixture: ReturnType<typeof organizationFixture>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ovis-organization-"));
  fixture = organizationFixture(root);
});
afterEach(() => {
  fixture.db.close();
  rmSync(root, { recursive: true, force: true });
});
const panes = (agent_status = "working", agent: string | null = "codex") =>
  [{ pane_id: "fake:p25", agent_status, agent }] as SessionSnapshot["panes"];
const read = (snapshot = panes()) => organizationStatus(organizationPath(root), snapshot, 123);
const row = (snapshot = panes()) => {
  const result = read(snapshot);
  if (result.status !== "ok") throw new Error(JSON.stringify(result));
  return result.rows[0];
};

it("checks only the latest matching run against an agent and leaves the database unchanged", () => {
  fixture.db.exec(`
    INSERT INTO work_session_run VALUES(9,367,'fallback',1,'old','attention',100,NULL,NULL);
    INSERT INTO work_session_run VALUES(11,367,'fallback',1,'old','running',99,NULL,NULL);
    INSERT INTO work_session_run VALUES(12,367,'other',1,'other','attention',101,NULL,NULL);
  `);
  const before = readFileSync(fixture.path);
  expect(row()).toEqual({ message_id: 367, project: "FixtureProject", state: "running", phase: "fallback",
    assignee: "Alice", stage: "fallback", pane_id: "fake:p25", run_state: "running", started_at: 100,
    finished_at: null, group: "working", liveness: "confirmed" });
  for (const snapshot of [panes("idle"), panes("done"), panes("unknown"), panes("working", null)])
    expect(row(snapshot)).toMatchObject({ group: "working", liveness: "unconfirmed" });
  expect(row(panes("blocked"))).toMatchObject({ group: "needs_check", liveness: "blocked" });
  expect(row([])).toMatchObject({ group: "needs_check", liveness: "pane_missing" });
  expect(readFileSync(fixture.path)).toEqual(before);
  fixture.db.exec("UPDATE work_session_run SET state='done' WHERE id=10");
  expect(row()).toMatchObject({ group: "waiting", run_state: "done" });
});

it("uses the current WAL and keeps attention, preparation, finished and unmatched runs distinct", () => {
  const db = fixture.db;
  db.exec("PRAGMA journal_mode=WAL");
  for (const state of ["queued", "assigning", "delegating", "attention"]) {
    db.run("UPDATE delegation SET state=?", [state]);
    expect(row()?.group).toBe(state === "attention" ? "needs_check" : "waiting");
  }
  db.exec("UPDATE delegation SET state='reviewing'; UPDATE work_session_run SET state='attention'");
  expect(row()?.group).toBe("needs_check");
  db.exec("UPDATE work_session_run SET state='starting'");
  expect(row()?.group).toBe("waiting");
  db.exec("UPDATE work_session_run SET state='running', finished_at=200");
  expect(row()?.group).toBe("waiting");
  db.exec("UPDATE delegation SET phase='review'");
  expect(row()).toMatchObject({ group: "waiting", stage: null, assignee: null, pane_id: null });
  db.exec("UPDATE delegation SET state='done'");
  expect(read()).toEqual({ status: "ok", checked_at: 123, rows: [] });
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

it("ignores absent or malformed settings and never creates a missing database", () => {
  const config = join(root, "projects.json");
  fixture.db.close();
  unlinkSync(fixture.path);
  expect(read()).toEqual({ status: "unavailable", reason: "missing_file", last_ok_at: null });
  expect(existsSync(fixture.path)).toBe(false);
  for (const value of ["{}", '{"organization":{"db_path":4}}', "{"]) {
    writeFileSync(config, value);
    expect(read()).toEqual({ status: "unconfigured" });
  }
});

it("reports an exclusive lock with the previous successful check and recovers", () => {
  expect(read().status).toBe("ok");
  fixture.db.exec("BEGIN EXCLUSIVE");
  expect(organizationStatus(fixture.path, [], 456)).toEqual({ status: "unavailable", reason: "busy", last_ok_at: 123 });
  fixture.db.exec("ROLLBACK");
  expect(read().status).toBe("ok");
});

it("rejects schema drift and returns only a reason for unreadable data", () => {
  fixture.db.exec("ALTER TABLE person DROP COLUMN name");
  expect(read()).toEqual({ status: "unavailable", reason: "schema_mismatch", last_ok_at: null });
  fixture.db.close();
  writeFileSync(fixture.path, "invalid database");
  expect(read()).toEqual({ status: "unavailable", reason: "read_error", last_ok_at: null });
});

it("caps open delegations and selects the newest run across stages when the phase is unset", () => {
  fixture.db.exec(`
    UPDATE delegation SET phase=NULL;
    INSERT INTO work_session_run VALUES(11,367,'review',1,'new','starting',101,NULL,NULL);
    WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n < 60)
    INSERT INTO delegation(message_id,project,state) SELECT n,'App','queued' FROM numbers;
  `);
  const result = read();
  if (result.status !== "ok") throw new Error(JSON.stringify(result));
  expect(result.rows).toHaveLength(50);
  expect(result.rows[0]).toMatchObject({ message_id: 367, stage: "review", pane_id: "new", group: "waiting" });
});
