/** Project configuration and main-checkout status, read only by the dashboard. */
import { existsSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parkingTitle, type KanbanCard, type KanbanDashboardEntry, type KanbanProjectRequest, type KanbanProjectGit, type KanbanDashboardProject, type KanbanProjectStatus } from "../shared/kanban.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";
import type { KanbanDeps } from "./kanban.ts";
import type { DispatcherConfig } from "./dispatcher.ts";
import { kanbanChecks } from "./kanban-checks.ts";
import { kanbanAttention, projectStatusKey } from "./kanban-attention.ts";
import { emptyProjectStatus, isClosedAsk } from "./kanban-asks.ts";
import { mapCards } from "./kanban-concurrency.ts";
import { below, checkServices, httpUrl, serviceDeps, type ServiceConfig, type ServiceDeps } from "./kanban-services.ts";

interface ProjectConfig { path: string; summary?: string; base_branch?: string; testflight?: boolean; services?: ServiceConfig[] }
export interface ProjectOptions { project_status?: Record<string, KanbanProjectStatus>; requests?: Record<string, KanbanProjectRequest>; stateDir?: string; local?: boolean; services?: ServiceDeps }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const expand = (path: string) => path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
export const projectKey = (path: string): string => { try { return realpathSync(path); } catch { return path; } };

const normalizeSummary = (summary: string): string | undefined => {
  const points = Array.from(summary.trim());
  return points.length > 120 ? points.slice(0, 119).join("") + "…" : points.join("") || undefined;
};

export interface ProjectsConfig {
  projects: Record<string, ProjectConfig>; config_error: string | null;
  dispatcher: DispatcherConfig | null; projectsRoot: string | null;
}

/** Prefer the written dispatch_config path, then one projects.json link, then its real location;
 * canonicalize only the derived projects root so it matches pane cwds without following dispatch-directory links. */
export function dispatcherProjectsRoot(stateDir?: string, dispatchConfig?: string): string | null {
  if (dispatchConfig !== undefined) return projectKey(dirname(dirname(resolve(expand(dispatchConfig)))));
  if (stateDir) {
    const path = join(stateDir, "projects.json");
    try { return projectKey(dirname(dirname(resolve(stateDir, readlinkSync(path))))); } catch { /* not a readable symlink */ }
    try { return projectKey(dirname(dirname(realpathSync(path)))); } catch { /* no projects root available */ }
  }
  return null;
}

export function readProjectConfig(stateDir?: string): ProjectsConfig {
  const empty: ProjectsConfig = { projects: {}, config_error: null, dispatcher: null, projectsRoot: dispatcherProjectsRoot(stateDir) };
  if (!stateDir || !existsSync(join(stateDir, "projects.json"))) return empty;
  try {
    const config: unknown = JSON.parse(readFileSync(join(stateDir, "projects.json"), "utf8"));
    if (!object(config) || (config.projects !== undefined && !object(config.projects)) || (config.dispatch_config !== undefined && typeof config.dispatch_config !== "string")) throw new Error("Invalid projects.json object");
    const projects: Record<string, ProjectConfig> = Object.create(null);
    let config_error: string | null = null;
    let dispatcher: DispatcherConfig | null = null;
    const rawDispatcher = config.dispatcher;
    if (rawDispatcher !== undefined) {
      if (!object(rawDispatcher) || ["pane_id", "workspace_id", "cwd"].some((key) => rawDispatcher[key] !== undefined && typeof rawDispatcher[key] !== "string")) config_error = "Invalid dispatcher configuration";
      else dispatcher = {
        ...(typeof rawDispatcher.pane_id === "string" ? { pane_id: rawDispatcher.pane_id } : {}),
        ...(typeof rawDispatcher.workspace_id === "string" ? { workspace_id: rawDispatcher.workspace_id } : {}),
        ...(typeof rawDispatcher.cwd === "string" ? { cwd: projectKey(expand(rawDispatcher.cwd)) } : {}),
      };
    }
    if (typeof config.dispatch_config === "string") {
      try {
        const dispatch: unknown = JSON.parse(readFileSync(expand(config.dispatch_config), "utf8"));
        if (!object(dispatch) || !object(dispatch.projects)) throw new Error();
        for (const [name, value] of Object.entries(dispatch.projects)) {
          if (object(value) && typeof value.path === "string") projects[name] = { path: expand(value.path), testflight: value.testflight === true };
        }
      } catch { config_error = [config_error, "Could not read dispatch_config"].filter(Boolean).join("; "); }
    }
    for (const [name, value] of Object.entries(config.projects ?? {})) {
      if (!object(value) || (value.path !== undefined && typeof value.path !== "string")
        || (value.summary !== undefined && typeof value.summary !== "string")
        || (value.base_branch !== undefined && typeof value.base_branch !== "string")
        || (value.testflight !== undefined && typeof value.testflight !== "boolean")
        || (value.services !== undefined && !Array.isArray(value.services))) throw new Error("Invalid project configuration");
      const previous = projects[name];
      const path = typeof value.path === "string" ? expand(value.path) : previous?.path;
      if (!path) throw new Error("Missing project path");
      const services: ServiceConfig[] | undefined = Array.isArray(value.services) ? value.services.flatMap((item: unknown) => {
        if (!object(item) || typeof item.name !== "string" || !item.name.trim()) return [];
        const errors: string[] = [];
        const url = (key: string) => { if (item[key] === undefined) return null; const parsed = httpUrl(item[key]); if (!parsed) errors.push(`Invalid ${key}`); return parsed; };
        const port = typeof item.port === "number" && Number.isInteger(item.port) && item.port >= 1 && item.port <= 65535 ? item.port : null;
        if (item.port !== undefined && port === null) errors.push("Invalid port");
        const health_url = url("health_url"), ui_url = url("ui_url"), public_url = url("public_url");
        return [{ name: item.name, command: typeof item.command === "string" ? item.command : null, description: typeof item.description === "string" ? item.description : null,
          port, health_url, ui_url, public_url, error: errors.join("; ") || null }];
      }) : previous?.services;
      projects[name] = { ...previous, path, ...(typeof value.summary === "string" ? { summary: normalizeSummary(value.summary) } : {}), ...(typeof value.testflight === "boolean" ? { testflight: value.testflight } : {}), ...(typeof value.base_branch === "string" ? { base_branch: value.base_branch } : {}), services };
    }
    return { projects, config_error, dispatcher, projectsRoot: dispatcherProjectsRoot(stateDir, typeof config.dispatch_config === "string" ? config.dispatch_config : undefined) };
  } catch { return { ...empty, config_error: "Could not parse projects.json" }; }
}

export async function projectGit(root: string, base: string | undefined, deps: Pick<KanbanDeps, "git">): Promise<KanbanProjectGit> {
  const read = async (args: string[]) => { try { const result = await deps.git(root, args); return result.code === 0 ? result.stdout.trim() : null; } catch { return null; } };
  const branch = await read(["rev-parse", "--abbrev-ref", "HEAD"]);
  const dirty = Boolean(await read(["status", "--porcelain"]));
  const upstream = await read(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]) || null;
  const count = upstream ? await read(["rev-list", "--count", "@{u}..HEAD"]) : null;
  const base_branch = base ?? (await read(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]))?.replace(/^origin\//, "")
    ?? ((await read(["show-ref", "--verify", "refs/heads/main"])) !== null ? "main" : (await read(["show-ref", "--verify", "refs/heads/master"])) !== null ? "master" : branch);
  const log = base_branch ? await read(["log", "-1", "--format=%ct%x1f%s", `refs/heads/${base_branch}`]) : null;
  const [at, ...subject] = log?.split("\x1f") ?? [];
  return { branch, dirty, upstream, ahead: count !== null && /^\d+$/.test(count) ? Number(count) : null, base_branch,
    last_merge_at: at && Number.isFinite(Number(at)) ? Number(at) * 1000 : null, last_merge_subject: at ? subject.join("\x1f") : null };
}

export async function projectDashboard(cards: KanbanCard[], entries: KanbanDashboardEntry[], workspaces: SessionSnapshot["workspaces"], deps: KanbanDeps, options: ProjectOptions, config = readProjectConfig(options.stateDir)) {
  const { projects, configs } = assignProjects(cards, workspaces, config);
  const projectStatuses = options.project_status ?? {};
  const attention = kanbanAttention(cards, projectStatuses, workspaces, config);
  const checks = kanbanChecks(cards, projectStatuses, workspaces, config, deps.now());
  const matchedStatuses = new Set<string>();
  const attachStatus = (project: KanbanDashboardProject, key: string | null) => {
    const count = attention.projects.find((item) => item.project === project.name)?.count ?? 0;
    const hygiene = (key === null ? checks.byProject.get(project.key) : checks.byStatus.get(key))!;
    if (key === null && count === 0 && hygiene.flags.length === 0) return;
    const status = key === null ? emptyProjectStatus() : projectStatuses[key]!;
    project.status = { ...status, ...hygiene,
      todos: [...status.todos.filter((task) => task.state === "open").sort((a, b) => a.created_at - b.created_at || a.id - b.id), ...status.todos.filter((task) => task.state !== "open").sort((a, b) => b.done_at! - a.done_at! || b.id - a.id).slice(0, 5)],
      followups: [...status.followups.filter((task) => task.state === "open").sort((a, b) => a.due_date.localeCompare(b.due_date) || a.id - b.id), ...status.followups.filter((task) => task.state !== "open").sort((a, b) => b.done_at! - a.done_at! || b.id - a.id).slice(0, 5)],
      asks: [...status.asks.filter((ask) => !isClosedAsk(ask)).sort((a, b) => a.created_at - b.created_at || a.id - b.id), ...status.asks.filter(isClosedAsk).sort((a, b) => b.resolved_at! - a.resolved_at! || b.id - a.id).slice(0, 5)],
      attention_count: count, answered_unhandled: status.asks.some((ask) => ask.state === "answered"),
    };
    if (key !== null) matchedStatuses.add(key);
  };
  const services = options.services ?? serviceDeps;
  const [listeners, served] = [...projects.values()].some((project) => !project.missing) ? await Promise.all([services.scan().catch(() => []), services.served().catch(() => [])]) : [[], []];
  const priority: Record<string, number> = { needs_input: 5, stuck: 4, review: 3, limit: 2, working: 1 };
  const pending: { project: KanbanDashboardProject; service: ServiceConfig; listener?: (typeof listeners)[number] }[] = [];
  await mapCards([...projects.values()], async (project) => {
    const owns = (card: KanbanCard) => projectOwns(card, project, workspaces);
    const own = entries.filter(({ card }) => owns(card));
    attachStatus(project, projectStatusKey(project, projectStatuses));
    project.request = options.requests?.[project.name] ?? options.requests?.[project.key] ?? null;
    // a parked idea is for later: filing or editing one is not work on the project
    const activity = cards.filter((card) => owns(card) && card.column !== "parking").flatMap((card) => [card.created_at, card.updated_at, card.started_at, card.closed_at]).filter((at): at is number => at != null);
    if (project.request) activity.push(project.request.updated_at);
    project.last_activity_at = activity.length ? Math.max(...activity) : null;
    project.recent_closed = own.flatMap(({ card }) => card.column === "closed" && card.closed_at !== null ? [{ id: card.id, title: card.title, closed_at: card.closed_at }] : [])
      .sort((a, b) => b.closed_at - a.closed_at).slice(0, 2);
    project.parked = cards.filter((card) => card.column === "parking" && owns(card))
      .map((card) => ({ id: card.id, title: card.title, short_title: parkingTitle(card.title), created_at: card.created_at, updated_at: card.updated_at }))
      .sort((a, b) => b.updated_at - a.updated_at);
    project.card_ids = own.map(({ card }) => card.id);
    for (const entry of own) {
      if (entry.state === "needs_input" || entry.state === "stuck") project.counts.attention++;
      else if (entry.state === "working" || entry.state === "review" || entry.state === "limit") project.counts[entry.state]++;
    }
    project.representative_card_id = own.filter((entry) => priority[entry.state]).sort((a, b) => priority[b.state]! - priority[a.state]! || b.updated_at - a.updated_at)[0]?.card.id ?? null;
    if (project.missing) return;
    const declared = configs.get(project.key)?.services ?? [];
    project.git = await projectGit(project.repo_root, configs.get(project.key)?.base_branch, deps);
    let roots = [project.repo_root];
    try { const result = await deps.git(project.repo_root, ["worktree", "list", "--porcelain"]); if (result.code === 0) roots = [...roots, ...result.stdout.split("\n").filter((line) => line.startsWith("worktree ")).map((line) => projectKey(line.slice(9)))]; } catch { /* main checkout remains usable */ }
    pending.push(...declared.map((service) => ({ project, service })));
    for (const listener of listeners) if (!declared.some((service) => service.port === listener.port) && roots.some((root) => below(projectKey(listener.cwd), root))) {
      pending.push({ project, listener, service: { name: listener.process, command: null, description: null, port: listener.port, health_url: null, ui_url: `http://127.0.0.1:${listener.port}/`, public_url: null, error: null } });
    }
  });
  const statuses = await checkServices(pending, options.local ?? false, served, services);
  statuses.forEach((status, index) => pending[index]!.project.services.push(status));
  // Status names are not paths: no filesystem, git or service probes for an unassigned record.
  const unassigned = Object.keys(projectStatuses).filter((key) => !matchedStatuses.has(key)).map((name) => {
    const project = dashboardProject(`status:${name}`, name, "", true, null);
    project.request = options.requests?.[name] ?? null;
    project.last_activity_at = project.request?.updated_at ?? null;
    attachStatus(project, name);
    return project;
  });
  return { projects: [...projects.values(), ...unassigned], attention, check: checks.check, client_local: options.local ?? false, config_error: config.config_error };
}

function dashboardProject(key: string, name: string, repoRoot: string, missing: boolean, workspace: string | null): KanbanDashboardProject {
  return { key, name, summary: null, request: null, last_activity_at: null, recent_closed: [], parked: [], repo_root: repoRoot, missing, testflight: false, workspace_id: workspace,
    counts: { working: 0, review: 0, limit: 0, attention: 0 }, representative_card_id: null, card_ids: [], git: null, services: [] };
}

/** Pure project assignment plus canonical path checks; no git or service scans. */
export function assignProjects(cards: KanbanCard[], workspaces: SessionSnapshot["workspaces"], config: ProjectsConfig) {
  const projects = new Map<string, KanbanDashboardProject>();
  const add = (path: string, name: string, workspace: string | null = null, override = false) => {
    const key = projectKey(path);
    let project = projects.get(key);
    if (!project) { project = dashboardProject(key, name, key, !existsSync(path), workspace); projects.set(key, project); }
    if (override) project.name = name;
    if (workspace) project.workspace_id = workspace;
    return project;
  };
  for (const card of cards) if (card.repo_root) add(card.repo_root, basename(card.repo_root));
  for (const workspace of workspaces) if (workspace.worktree && !workspace.worktree.is_linked_worktree) add(workspace.worktree.repo_root, workspace.label || workspace.worktree.repo_name, workspace.workspace_id, true);
  const configs = new Map<string, ProjectConfig>();
  for (const [name, value] of Object.entries(config.projects)) { const project = add(value.path, name, null, true); project.testflight = value.testflight ?? false; project.summary = value.summary ?? null; configs.set(project.key, value); }
  return { projects, configs };
}
export function projectOwns(card: KanbanCard, project: KanbanDashboardProject, workspaces: SessionSnapshot["workspaces"]): boolean {
  return Boolean((card.repo_root && projectKey(card.repo_root) === project.key) || workspaces.some((workspace) => workspace.workspace_id === card.source_workspace_id && workspace.worktree && !workspace.worktree.is_linked_worktree && projectKey(workspace.worktree.repo_root) === project.key));
}
