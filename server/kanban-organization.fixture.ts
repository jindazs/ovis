import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export const fixtureRunId = "abcdef0123456789abcdef0123456789";

export function organizationFixture(root: string) {
  const path = join(root, "fixture.sqlite3");
  writeFileSync(join(root, "projects.json"), JSON.stringify({ organization: { db_path: path } }));
  const db = new Database(path);
  db.exec(`
    CREATE TABLE delegation(message_id INTEGER PRIMARY KEY, project TEXT, state TEXT, phase TEXT, body TEXT, subject TEXT);
    CREATE TABLE work_session_run(id TEXT PRIMARY KEY, message_id INTEGER, stage TEXT, actor_id INTEGER,
      pane_id TEXT, state TEXT, created_at INTEGER, finished_at INTEGER, options TEXT);
    CREATE TABLE person(id INTEGER PRIMARY KEY, name TEXT, surname TEXT);
    INSERT INTO person VALUES(1, 'Alice', 'private-surname');
    INSERT INTO delegation VALUES(367, 'FixtureProject', 'running', 'fallback', 'private-body', 'private-subject');
    INSERT INTO work_session_run VALUES('${fixtureRunId}', 367, 'fallback', 1, 'fake:p25', 'running', 100, NULL, 'private-options');
  `);
  return { path, db };
}
