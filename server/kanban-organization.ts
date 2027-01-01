import { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OrganizationDelegation, OrganizationStatus } from "../shared/kanban.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";

export function organizationPath(stateDir?: string): string | null {
  if (!stateDir) return null;
  try {
    const path = JSON.parse(readFileSync(join(stateDir, "projects.json"), "utf8"))?.organization?.db_path;
    if (typeof path !== "string" || !path.trim()) return null;
    return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
  } catch { return null; }
}

const columns = {
  delegation: ["message_id", "project", "state", "phase"],
  work_session_run: ["id", "message_id", "stage", "actor_id", "pane_id", "state", "created_at", "finished_at"],
  person: ["id", "name"],
};

type Run = Omit<OrganizationDelegation, "group" | "liveness">;
type Panes = SessionSnapshot["panes"] | undefined;

function classify(row: Run, panes: Panes): Pick<OrganizationDelegation, "group" | "liveness"> {
  if (row.state === "attention" || row.run_state === "attention") return { group: "needs_check", liveness: "attention" };
  if (["queued", "assigning", "delegating"].includes(row.state) || row.run_state !== "running" || row.finished_at !== null)
    return { group: "waiting", liveness: "waiting" };
  if (!panes) return { group: "needs_check", liveness: "herdr_unavailable" };
  const pane = panes.find((item) => item.pane_id === row.pane_id);
  if (!pane) return { group: "needs_check", liveness: "pane_missing" };
  if (pane.agent && pane.agent_status === "blocked") return { group: "needs_check", liveness: "blocked" };
  return { group: "working", liveness: pane.agent && pane.agent_status === "working" ? "confirmed" : "unconfirmed" };
}

// Keep only the last successful check, never the source rows.
const lastOk = new Map<string, number>();
export function organizationStatus(path: string | null, panes: Panes, now: number): OrganizationStatus {
  if (!path) return { status: "unconfigured" };
  const last_ok_at = lastOk.get(path) ?? null;
  try {
    if (!statSync(path).isFile()) return { status: "unavailable", reason: "missing_file", last_ok_at };
    const db = new Database(path, { readonly: true });
    try {
      db.run("PRAGMA query_only=1");
      // macOS SQLite can spend nearly a second retrying a 150 ms exclusive lock.
      db.run(process.platform === "darwin" ? "PRAGMA busy_timeout=25" : "PRAGMA busy_timeout=150");
      for (const [table, required] of Object.entries(columns)) {
        const names = new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((column) => column.name));
        if (!required.every((name) => names.has(name))) return { status: "unavailable", reason: "schema_mismatch", last_ok_at };
      }
      // Choose by phase and recency before interpreting the run state, including completed runs.
      const runs = db.query<Run, []>(`
        SELECT d.message_id, d.project, d.state, d.phase, p.name AS assignee,
               r.stage, r.pane_id, r.state AS run_state, r.created_at AS started_at, r.finished_at
        FROM delegation d
        LEFT JOIN work_session_run r ON r.id = (
          SELECT w.id FROM work_session_run w
          WHERE w.message_id = d.message_id AND (d.phase IS NULL OR d.phase = '' OR w.stage = d.phase)
          ORDER BY w.created_at DESC, w.id DESC LIMIT 1
        )
        LEFT JOIN person p ON p.id = r.actor_id
        WHERE d.state != 'done'
        ORDER BY d.message_id DESC LIMIT 50
      `).all();
      const rows = runs.map((row) => ({ ...row, ...classify(row, panes) }));
      lastOk.set(path, now);
      return { status: "ok", checked_at: now, rows };
    } finally { db.close(); }
  } catch (error) {
    const code = (error as { code?: string }).code;
    const reason = code === "ENOENT" ? "missing_file" : code?.startsWith("SQLITE_BUSY") || code?.startsWith("SQLITE_LOCKED") ? "busy" : "read_error";
    return { status: "unavailable", reason, last_ok_at };
  }
}
