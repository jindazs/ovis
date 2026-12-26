import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { KanbanDashboard, KanbanDashboardEntry } from "../shared/kanban.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { handleKanbanRequest, KanbanStore, runGit, type KanbanDeps } from "./kanban.ts";
import { dispatcherProjectsRoot, projectDashboard, projectGit, readProjectConfig } from "./kanban-projects.ts";
import type { ServiceDeps } from "./kanban-services.ts";

const roots: string[] = [];
const temp = () => { const path = mkdtempSync(join(tmpdir(), "ovis-projects-")); roots.push(path); return path; };
afterEach(() => { roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });
const services: ServiceDeps = { scan: async () => [], served: async () => [], tcp: async () => false, fetch, now: () => 10 };

describe("project configuration", () => {
  it("merges dispatch paths and testflight only, then overrides and validates services", () => {
    const state = temp();
    const dispatch = join(state, "dispatch.json");
    writeFileSync(dispatch, JSON.stringify({ projects: { app: { path: state, testflight: true, summary: "Ignored dispatch summary", base_branch: "secret", services: [{ name: "ignored" }] }, other: { path: "/missing", testflight: true, summary: "Also ignored" } } }));
    writeFileSync(join(state, "projects.json"), JSON.stringify({ dispatch_config: dispatch, projects: { app: { summary: " Explicit summary ", testflight: false, base_branch: "main", services: [{ name: "dev", port: 65536, ui_url: "javascript:alert(1)", health_url: "file:///etc/passwd", public_url: "https://example.test/" }, { port: 12 }] } } }));
    const result = readProjectConfig(state);
    expect(result.config_error).toBeNull();
    expect(result.projects.app).toMatchObject({ path: state, summary: "Explicit summary", testflight: false, base_branch: "main" });
    expect(result.projects.app!.services).toHaveLength(1);
    expect(result.projects.app!.services![0]).toMatchObject({ port: null, ui_url: null, health_url: null, public_url: "https://example.test/" });
    expect(result.projects.app!.services![0]!.error).toContain("Invalid port");
    expect(result.projects.other).toEqual({ path: "/missing", testflight: true });
  });
  it("trims summaries, omits blanks and preserves up to 120 Unicode code points", () => {
    const state = temp();
    const read = (summary?: string) => {
      writeFileSync(join(state, "projects.json"), JSON.stringify({ projects: { app: { path: state, summary } } }));
      const result = readProjectConfig(state);
      expect(result.config_error).toBeNull();
      return result.projects.app!.summary;
    };
    expect(read("  Project context \n")).toBe("Project context");
    expect(read()).toBeUndefined();
    expect(read(" \t\n ")).toBeUndefined();
    const boundary = "a".repeat(118) + "🚀🌍";
    expect(Array.from(boundary)).toHaveLength(120);
    expect(read(boundary)).toBe(boundary);
    const truncated = read(boundary + "more")!;
    expect(truncated).toBe("a".repeat(118) + "🚀…");
    expect(Array.from(truncated)).toHaveLength(120);
    expect(truncated.endsWith("…")).toBe(true);
  });
  it("rejects non-string summaries as a config_error", () => {
    const state = temp();
    for (const summary of [null, 42, true, [], {}]) {
      writeFileSync(join(state, "projects.json"), JSON.stringify({ projects: { app: { path: state, summary } } }));
      expect(readProjectConfig(state)).toMatchObject({ projects: {}, config_error: "Could not parse projects.json" });
    }
  });
  it("tolerates missing, malformed and unreadable dispatch config without a 500", () => {
    const state = temp();
    expect(readProjectConfig(state)).toMatchObject({ projects: {}, config_error: null });
    for (const text of ["{", "null", "[]", '{"projects":[]}', '{"dispatch_config":1}', '{"projects":{"app":{"path":1}}}', '{"projects":{"app":{"services":[]}}}']) {
      writeFileSync(join(state, "projects.json"), text);
      expect(readProjectConfig(state).config_error).toBeString();
    }
    writeFileSync(join(state, "projects.json"), JSON.stringify({ dispatch_config: "/missing", projects: { app: { path: state } } }));
    expect(readProjectConfig(state).projects.app!.path).toBe(state);
    expect(readProjectConfig(state).config_error).toBeString();
  });
});

it("unions canonical paths, counts states, selects priority then recency, and skips reads for missing paths", async () => {
  const state = temp(), repo = join(state, "repo"), alias = join(state, "alias");
  mkdirSync(repo); symlinkSync(repo, alias, "dir");
  writeFileSync(join(state, "projects.json"), JSON.stringify({ projects: { Configured: { path: alias, testflight: true, summary: " Project overview " }, Missing: { path: join(state, "absent"), services: [{ name: "never", port: 1234 }] } } }));
  const store = new KanbanStore(state);
  const states = ["working", "review", "limit", "stuck", "needs_input", "needs_input", "done", "parking"] as const;
  const entries = states.map((status, index): KanbanDashboardEntry => ({ card: { ...store.add(`Task ${index}`, "", null), repo_root: index === 5 ? null : repo, source_workspace_id: "w" }, state: status, lead: null, implementer: null, progress: null, git: null, started_at: 0, elapsed_ms: 0, updated_at: index }));
  const workspaces = [{ workspace_id: "w", label: "Workspace", worktree: { repo_root: repo, repo_name: "repo", is_linked_worktree: false } }, { workspace_id: "skip", worktree: { repo_root: "/skip", is_linked_worktree: true } }, { workspace_id: "no-info" }] as SessionSnapshot["workspaces"];
  const reads: string[] = [];
  const deps = { now: () => 1000, git: async (cwd: string) => { reads.push(cwd); return { code: 1, stdout: "", stderr: "" }; } } as unknown as KanbanDeps;
  const result = await projectDashboard(entries.map(({ card }) => card), entries, workspaces, deps, { stateDir: state, services });
  expect(result.projects).toHaveLength(2);
  const project = result.projects.find((item) => item.name === "Configured")!;
  expect(project.counts).toEqual({ working: 1, review: 1, limit: 1, attention: 3 });
  expect(project.testflight).toBe(true);
  expect(project.summary).toBe("Project overview");
  expect(result.projects.find((item) => item.missing)!.summary).toBeNull();
  expect(project.representative_card_id).toBe(entries[5]!.card.id);
  expect(project.card_ids).toHaveLength(8);
  expect(result.projects.find((item) => item.missing)!.services).toEqual([]);
  expect(reads.every((cwd) => cwd === repo)).toBe(true);
});

it("keeps activity from old closed cards, canonical roots, main workspaces and requests", async () => {
  const state = temp(), repo = join(state, "repo"), alias = join(state, "alias");
  mkdirSync(repo); symlinkSync(repo, alias, "dir");
  const store = new KanbanStore(state), now = 60 * 24 * 60 * 60 * 1000, old = now - 31 * 24 * 60 * 60 * 1000;
  const closed = { ...store.add("Old closed", "", null), repo_root: alias, column: "closed" as const, created_at: old - 3, updated_at: old - 2, started_at: old - 1, closed_at: old };
  const deps = { now: () => 1000, git: async () => ({ code: 1, stdout: "", stderr: "" }) } as unknown as KanbanDeps;
  const config = { projects: { App: { path: repo }, Empty: { path: join(state, "empty") }, Requested: { path: join(state, "requested") } }, config_error: null, dispatcher: null, projectsRoot: null };
  const workspaces = [{ workspace_id: "main", worktree: { repo_root: repo, is_linked_worktree: false } }, { workspace_id: "linked", worktree: { repo_root: repo, is_linked_worktree: true } }] as SessionSnapshot["workspaces"];
  const options = { stateDir: state, services, requests: { Requested: { summary: "Current goal", updated_at: now } } };
  const result = await projectDashboard([closed], [], workspaces, deps, options, config);
  expect(result.projects.find((project) => project.name === "App")).toMatchObject({ last_activity_at: old, card_ids: [], recent_closed: [] });
  expect(result.projects.find((project) => project.name === "Empty")!.last_activity_at).toBeNull();
  expect(result.projects.find((project) => project.name === "Requested")!.last_activity_at).toBe(now);
  for (const field of ["created_at", "updated_at", "started_at", "closed_at"] as const) {
    const card = { ...closed, repo_root: null, source_workspace_id: "main", [field]: now };
    const updated = await projectDashboard([card], [], workspaces, deps, options, config);
    expect(updated.projects.find((project) => project.name === "App")!.last_activity_at).toBe(now);
  }
  const linked = await projectDashboard([{ ...closed, repo_root: null, source_workspace_id: "linked" }], [], workspaces, deps, options, config);
  expect(linked.projects.find((project) => project.name === "App")!.last_activity_at).toBeNull();
  const requested = await projectDashboard([closed], [], workspaces, deps, { ...options, requests: { App: { summary: "Newer request", updated_at: now } } }, config);
  expect(requested.projects.find((project) => project.name === "App")!.last_activity_at).toBe(now);
});

it("lists every owned parked card newest first and keeps them out of project activity", async () => {
  const state = temp(), repo = join(state, "repo");
  mkdirSync(repo);
  const store = new KanbanStore(state), now = 60 * 24 * 60 * 60 * 1000, old = now - 31 * 24 * 60 * 60 * 1000;
  const parked = (title: string, at: number, extra = {}) => ({ ...store.add(title, "【パーキングロット: 後日着手】", "main"), created_at: at, updated_at: at, ...extra });
  const cards = [parked("[App][パーキング] Older idea", now - 2), parked("Hand-made idea", now - 1), parked("[Other] Elsewhere", now, { source_workspace_id: "elsewhere" }),
    { ...store.add("Old closed", "", null), repo_root: repo, column: "closed" as const, created_at: old, updated_at: old, started_at: old, closed_at: old }];
  const deps = { now: () => 1000, git: async () => ({ code: 1, stdout: "", stderr: "" }) } as unknown as KanbanDeps;
  const config = { projects: { App: { path: repo } }, config_error: null, dispatcher: null, projectsRoot: null };
  const workspaces = [{ workspace_id: "main", worktree: { repo_root: repo, is_linked_worktree: false } }] as SessionSnapshot["workspaces"];
  const result = await projectDashboard(cards, [], workspaces, deps, { stateDir: state, services }, config);
  const app = JSON.parse(JSON.stringify(result.projects.find((project) => project.name === "App")));
  expect(app.last_activity_at).toBe(old);
  expect(app.parked).toEqual([
    { id: cards[1]!.id, title: "Hand-made idea", short_title: "Hand-made idea", created_at: now - 1, updated_at: now - 1 },
    { id: cards[0]!.id, title: "[App][パーキング] Older idea", short_title: "Older idea", created_at: now - 2, updated_at: now - 2 },
  ]);
  const started = await projectDashboard([{ ...cards[0]!, column: "active" as const }], [], workspaces, deps, { stateDir: state, services }, config);
  expect(started.projects[0]).toMatchObject({ last_activity_at: now - 2, parked: [] });
});

it("reads main-checkout git state and an upstream ahead count from a real isolated repository", async () => {
  const root = temp(), repo = join(root, "repo"), remote = join(root, "remote.git");
  const git = async (args: string[]) => { const result = await runGit(repo, args); expect(result.code).toBe(0); return result.stdout.trim(); };
  await runGit(root, ["init", "-q", "-b", "main", repo]);
  await git(["config", "user.name", "Test"]); await git(["config", "user.email", "test@example.invalid"]); await git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repo, "file"), "first"); await git(["add", "."]); await git(["commit", "-qm", "Initial base"]);
  expect(await projectGit(repo, undefined, { git: runGit })).toMatchObject({ branch: "main", dirty: false, upstream: null, ahead: null, base_branch: "main", last_merge_subject: "Initial base" });
  await runGit(root, ["init", "--bare", "-q", remote]); await git(["remote", "add", "origin", remote]); await git(["push", "-u", "origin", "main"]);
  await git(["checkout", "-qb", "feature"]); await git(["branch", "--set-upstream-to=origin/main"]);
  writeFileSync(join(repo, "file"), "second"); await git(["commit", "-qam", "Local work"]); writeFileSync(join(repo, "dirty"), "untracked");
  const status = await projectGit(repo, undefined, { git: runGit });
  expect(status).toMatchObject({ branch: "feature", dirty: true, upstream: "origin/main", ahead: 1, base_branch: "main", last_merge_subject: "Initial base" });
  expect(status.last_merge_at).toBeNumber();
});


it("detects services beneath main and linked checkouts, suppressing declared ports", async () => {
  const root = temp(), state = temp(), linked = temp();
  writeFileSync(join(state, "projects.json"), JSON.stringify({ projects: { App: { path: root, services: [{ name: "Declared", port: 5173 }] } } }));
  const deps = { now: () => 1000, git: async (_cwd: string, args: string[]) => ({ code: 0, stdout: args[0] === "worktree" ? `worktree ${root}\n\nworktree ${linked}\n` : "", stderr: "" }) } as unknown as KanbanDeps;
  const scan = async () => [
    { pid: 1, process: "node", port: 5173, cwd: root },
    { pid: 2, process: "bun", port: 7317, cwd: join(linked, "server") },
    { pid: 3, process: "other", port: 80, cwd: root + "-elsewhere" },
  ];
  const result = await projectDashboard([], [], [], deps, { stateDir: state, services: { ...services, scan } });
  expect(result.projects[0]!.services.map((service) => [service.name, service.source, service.pid])).toEqual([["Declared", "declared", null], ["bun", "detected", 2]]);
  expect(result.projects[0]!.services[1]!.open).toEqual({ href: null, reason: "this_pc_only" });
});

it("keeps the board route free of project reads and returns dashboard options with safe remote defaults", async () => {
  const state = temp();
  const store = new KanbanStore(state);
  writeFileSync(join(state, "projects.json"), JSON.stringify({ projects: { App: { path: state, services: [{ name: "Dev", ui_url: "http://127.0.0.1:5173/" }] } } }));
  let snapshots = 0;
  const deps = { now: () => 123, sessionSnapshot: async () => { snapshots++; return { workspaces: [] }; }, git: async () => ({ code: 1, stdout: "", stderr: "" }) } as unknown as KanbanDeps;
  const request = async (path: string, local?: boolean) => (await handleKanbanRequest(new Request(`http://localhost${path}`), path, store, deps, { timeout() {} }, { stateDir: state, local, services }))!;
  const board = await (await request("/api/kanban")).json();
  expect(board).toEqual({ cards: [] });
  expect(snapshots).toBe(0);
  const remote = await (await request("/api/kanban/dashboard")).json();
  expect(remote.client_local).toBe(false);
  expect(remote.config_error).toBeNull();
  expect(remote.projects[0].summary).toBeNull();
  expect(remote.projects[0].services[0].open).toEqual({ href: null, reason: "this_pc_only" });
  const local = await (await request("/api/kanban/dashboard", true)).json();
  expect(local.client_local).toBe(true);
  expect(local.projects[0].services[0].open).toEqual({ href: "http://127.0.0.1:5173/", via: "local" });
  writeFileSync(join(state, "projects.json"), "{");
  expect((await (await request("/api/kanban/dashboard")).json()).config_error).toBeString();
});


describe("dispatcher configuration and dashboard wiring", () => {
  it("keeps valid projects when dispatcher or any dispatcher field has invalid types", () => {
    const state = temp();
    const write = (dispatcher: unknown) => writeFileSync(join(state, "projects.json"), JSON.stringify({ projects: { App: { path: state } }, dispatcher }));
    for (const dispatcher of [null, 1, "pane", [], { pane_id: 1 }, { workspace_id: null }, { cwd: [] }, { pane_id: "fake:p1", cwd: false }]) {
      write(dispatcher);
      const config = readProjectConfig(state);
      expect(config.projects.App?.path).toBe(state);
      expect(config.dispatcher).toBeNull();
      expect(config.config_error).toContain("dispatcher");
    }
    write({ pane_id: "fake:p1", workspace_id: "fake", cwd: state });
    expect(readProjectConfig(state)).toMatchObject({ dispatcher: { pane_id: "fake:p1", workspace_id: "fake", cwd: realpathSync(state) }, config_error: null });
    write({});
    expect(readProjectConfig(state)).toMatchObject({ dispatcher: {}, config_error: null });
  });

  it("preserves the production projects root through a symlinked dispatch directory and detects its Claude pane", async () => {
    const root = temp(), state = join(root, "state"), projects = join(root, "projects"), dispatch = join(root, "real", "dispatch");
    for (const dir of [state, projects, dispatch]) mkdirSync(dir, { recursive: true });
    symlinkSync(dispatch, join(projects, "dispatch"), "dir");
    const target = join(projects, "dispatch", "ovis-projects.json");
    writeFileSync(target, "{}");
    symlinkSync(relative(state, target), join(state, "projects.json"));
    for (const stateDir of [state, state + "/"]) {
      expect(dispatcherProjectsRoot(stateDir)).toBe(realpathSync(projects));
      expect(readProjectConfig(stateDir).projectsRoot).toBe(realpathSync(projects));
    }
    const panes = [{ pane_id: "fake-production:p1", workspace_id: "fake-production", agent: "claude", agent_status: "idle", cwd: projects }];
    const deps = { sessionSnapshot: async () => ({ workspaces: [], panes }), now: () => 100 } as unknown as KanbanDeps;
    const path = "/api/kanban/dashboard";
    const response = (await handleKanbanRequest(new Request(`http://localhost${path}`), path, new KanbanStore(state), deps, { timeout() {} }, { stateDir: state, services }))!;
    expect(response.status).toBe(200);
    expect((await response.json() as KanbanDashboard).dispatcher).toMatchObject({ state: "detected", pane_id: "fake-production:p1", root: realpathSync(projects), source: "auto" });
  });

  it("prefers the written dispatch_config path before following directory or file links", () => {
    const root = temp(), state = temp(), projects = join(root, "projects"), dispatch = join(root, "real", "dispatch");
    mkdirSync(projects); mkdirSync(dispatch, { recursive: true });
    symlinkSync(dispatch, join(projects, "dispatch"), "dir");
    const config = join(projects, "dispatch", "config.json");
    writeFileSync(join(dispatch, "actual.json"), '{"projects":{}}');
    symlinkSync("actual.json", config);
    writeFileSync(join(state, "projects.json"), JSON.stringify({ dispatch_config: config }));
    for (const dispatchConfig of [config, config + "/", relative(process.cwd(), config)]) {
      expect(dispatcherProjectsRoot(state + "/", dispatchConfig)).toBe(realpathSync(projects));
      expect(dispatcherProjectsRoot(undefined, dispatchConfig)).toBe(realpathSync(projects));
    }
    expect(readProjectConfig(state).projectsRoot).toBe(realpathSync(projects));
    const alias = join(root, "projects-alias");
    symlinkSync(projects, alias, "dir");
    expect(dispatcherProjectsRoot(state, join(alias, "dispatch", "config.json"))).toBe(realpathSync(projects));
    // Explicit config also wins over a symlinked projects.json in a different root.
    const linkedState = temp();
    symlinkSync(join(state, "projects.json"), join(linkedState, "projects.json"));
    expect(readProjectConfig(linkedState).projectsRoot).toBe(realpathSync(projects));
  });

  it("uses the real location of a regular projects.json and returns null when absent", () => {
    const root = temp(), state = join(root, "state"), alias = join(root, "state-alias");
    mkdirSync(state); symlinkSync(state, alias, "dir");
    writeFileSync(join(state, "projects.json"), "{}");
    expect(dispatcherProjectsRoot(state)).toBe(realpathSync(root));
    expect(dispatcherProjectsRoot(alias + "/")).toBe(realpathSync(root));
    expect(readProjectConfig(state).projectsRoot).toBe(realpathSync(root));
    expect(dispatcherProjectsRoot(temp())).toBeNull();
    expect(dispatcherProjectsRoot()).toBeNull();
    expect(dispatcherProjectsRoot(undefined, join(root, "missing", "config.json"))).toBe(realpathSync(root));
    expect(dispatcherProjectsRoot(undefined, "~/dispatch/config.json/")).toBe(realpathSync(homedir()));
  });

  it("returns dispatcher selection through GET using only fake panes and temporary paths", async () => {
    const root = temp(), state = temp(), dispatch = join(root, "dispatch"), alias = join(root, "alias");
    mkdirSync(dispatch);
    symlinkSync(root, alias, "dir");
    const target = join(dispatch, "ovis-projects.json");
    writeFileSync(target, "{}");
    symlinkSync(target, join(state, "projects.json"));
    const panes = [{ pane_id: "fake-dispatch:p1", workspace_id: "fake-dispatch", agent: "claude", agent_status: "idle", cwd: alias, label: "Fake dispatcher" }];
    const store = new KanbanStore(state);
    const deps = { sessionSnapshot: async () => ({ workspaces: [], panes }), now: () => 100 } as unknown as KanbanDeps;
    const read = async () => {
      const path = "/api/kanban/dashboard";
      const response = (await handleKanbanRequest(new Request(`http://localhost${path}`), path, store, deps, { timeout() {} }, { stateDir: state, services }))!;
      expect(response.status).toBe(200);
      return await response.json() as KanbanDashboard;
    };
    expect((await read()).dispatcher).toMatchObject({ state: "detected", pane_id: "fake-dispatch:p1", root: realpathSync(root), source: "auto" });
    writeFileSync(target, JSON.stringify({ dispatcher: { pane_id: "fake-missing" } }));
    expect((await read()).dispatcher).toMatchObject({ state: "missing", source: "config", pane_id: null });
    writeFileSync(target, JSON.stringify({ dispatcher: { workspace_id: "fake-dispatch" } }));
    expect((await read()).dispatcher).toMatchObject({ state: "configured", pane_id: "fake-dispatch:p1" });
    writeFileSync(target, JSON.stringify({ dispatcher: { cwd: alias } }));
    expect((await read()).dispatcher).toMatchObject({ state: "configured", root: realpathSync(root) });
    writeFileSync(target, JSON.stringify({ dispatcher: { pane_id: false }, projects: { App: { path: "/fake/missing-project" } } }));
    const invalid = await read();
    expect(invalid.config_error).toContain("dispatcher");
    expect(invalid.projects[0]?.name).toBe("App");
    writeFileSync(target, "{}");
    panes[0]!.cwd = join(root, "missing-cwd");
    expect((await read()).dispatcher.state).toBe("none");
  });
});
