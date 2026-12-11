import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PROGRESS_BYTES, type KanbanDashboard, type KanbanCard } from "../shared/kanban.ts";
import type { UsageReport } from "../shared/protocol.ts";
import { closeCard, handleKanbanRequest as handleRequest, KanbanConflict, KanbanStore, runGit, startCard, sweepCards, type KanbanDeps } from "./kanban.ts";
import { kanbanDashboard as readDashboard } from "./kanban-dashboard.ts";
import { continueCards, resumePrompt, saysLimit } from "./kanban-continue.ts";

const dashboardServices = { scan: async () => [], served: async () => [], tcp: async () => false, fetch, now: Date.now };
const handleKanbanRequest: typeof handleRequest = (...args) => handleRequest(args[0], args[1], args[2], args[3], args[4], { services: dashboardServices, ...args[5] });
const kanbanDashboard: typeof readDashboard = (cards, deps, options) => readDashboard(cards, deps, { services: dashboardServices, ...options });

// Real git in a temporary repository; herdr's worktree calls are stood in for by git itself, so the
// user's herdr session is never touched.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runGit(cwd, args);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** the smallest PNG: a 1x1 transparent pixel */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ovis-kanban-"));
  roots.push(root);
  const repo = join(root, "repo");
  const state = join(root, "state");
  await runGit(root, ["init", "-q", "-b", "main", repo]);
  for (const [key, value] of [["user.name", "Test"], ["user.email", "test@example.invalid"], ["commit.gpgsign", "false"]] as const) await git(repo, "config", key, value);
  writeFileSync(join(repo, "README.md"), "hello\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-q", "-m", "first");
  const workspaces: { workspace_id: string; agent_status: string }[] = [{ workspace_id: "w-main", agent_status: "idle" }];
  const panes: { pane_id: string; agent_status: string; background_wait?: true }[] = [];
  const calls: string[] = [];
  const tails = new Map<string, string>();
  const usage: { report: UsageReport } = { report: { providers: [] } };
  const clock = { now: 1_000_000 };
  const deps: KanbanDeps = {
    git: runGit,
    worktreeList: async () => ({ source: { repo_key: "k", repo_name: "repo", repo_root: repo, source_checkout_path: repo, source_workspace_id: "w-main" }, worktrees: [] }),
    worktreeCreate: async ({ branch, base }) => {
      const path = join(root, "wt", branch.replace(/\//g, "-"));
      await git(repo, "worktree", "add", "-q", "-b", branch, path, base ?? "HEAD");
      workspaces.push({ workspace_id: "w-card", agent_status: "working" });
      return { type: "worktree_created", workspace: { workspace_id: "w-card" }, tab: {}, root_pane: { pane_id: "p-card" }, worktree: { path, branch } } as never;
    },
    worktreeRemove: async (workspaceId) => {
      const path = join(root, "wt", "kanban-test");
      await git(repo, "worktree", "remove", path);
      workspaces.splice(workspaces.findIndex((item) => item.workspace_id === workspaceId), 1);
      calls.push(`remove ${workspaceId}`);
      return { type: "worktree_removed", workspace_id: workspaceId, path, forced: false };
    },
    sessionSnapshot: async () => ({ workspaces, panes }) as never,
    agentLaunch: async (paneId, agent) => { calls.push(`launch ${paneId} ${agent.kind as string}`); return { agent_started: true }; },
    queueFirstMessage: async (paneId, text) => { calls.push(`message ${paneId} ${text}`); return { id: "m1" } as never; },
    sessionChanged: () => calls.push("changed"),
    paneSplit: async (paneId, direction) => { calls.push(`split ${paneId} ${direction}`); return { pane_id: `${paneId}-${direction}` }; },
    agentPrompt: async (paneId, text) => { calls.push(`prompt ${paneId} ${text}`); },
    paneSendKeys: async (paneId, keys) => { calls.push(`keys ${paneId} ${keys.join(" ")}`); },
    paneTail: async (paneId) => tails.get(paneId) ?? "",
    usageReport: async () => usage.report,
    now: () => clock.now,
    sleep: async () => undefined,
  };
  return { root, repo, state, store: new KanbanStore(state), deps, workspaces, panes, calls, tails, usage, clock };
}

describe("kanban store", () => {
  it("keeps cards in kanban.json across a restart", async () => {
    const { state, store } = await fixture();
    const card = store.add("Idea", "details", null);
    store.change(card.id, { note: "more" });
    const again = new KanbanStore(state);
    expect(again.list().map((item) => [item.title, item.note, item.column])).toEqual([["Idea", "more", "parking"]]);
  });

  it("keeps a damaged board aside instead of writing over it", async () => {
    const { state } = await fixture();
    rmSync(state, { recursive: true, force: true });
    const { mkdirSync } = await import("node:fs");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "kanban.json"), "not json");
    const store = new KanbanStore(state);
    expect(store.list()).toEqual([]);
    store.add("New", "", null);
    expect(readFileSync(join(state, "kanban.json.bad"), "utf8")).toBe("not json");
  });

  it("saves a card and tells the next listener even when a change listener throws", async () => {
    const { state, store } = await fixture();
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const told: string[] = [];
    store.onChange(() => { throw new Error("listener fault"); });
    const stop = store.onChange(() => told.push("changed"));
    try {
      const card = store.add("Kept", "", null);
      store.change(card.id, { note: "saved" });
      expect(new KanbanStore(state).get(card.id)).toMatchObject({ title: "Kept", note: "saved" });
      expect(told).toEqual(["changed", "changed"]);
      expect(errors).toHaveBeenCalledTimes(2);
      stop();
      store.remove(card.id);
      expect(told).toHaveLength(2);
    } finally { errors.mockRestore(); }
  });
});

describe("start and close", () => {
  it("starts a worktree from the checked-out branch, then commits, merges, removes and deletes on close", async () => {
    const { repo, store, deps, workspaces, panes, calls } = await fixture();
    const card = store.add("Add a greeting", "Write hello.txt", "w-main");
    const started = await startCard(store, deps, card.id, { sourceWorkspaceId: "w-main", branch: "kanban/test", agent: { kind: "claude" }, firstMessage: "Add a greeting", requester: null });
    expect(started.card.column).toBe("active");
    expect(started.card.started_at).toBe(1_000_000);
    expect(started.card.base_branch).toBe("main");
    expect(started.first_message).toEqual({ id: "m1" });
    expect(calls).toContain("launch p-card claude");

    // the agent leaves its work uncommitted
    writeFileSync(join(started.card.worktree_path!, "hello.txt"), "hi\n");
    await expect(closeCard(store, deps, card.id)).rejects.toThrow(new KanbanConflict("agent_working", "the agent is still working in this worktree"));
    workspaces[1]!.agent_status = "done";
    // at rest, but its subagents still run
    panes.push({ pane_id: "p-card", agent_status: "done", background_wait: true });
    await expect(closeCard(store, deps, card.id)).rejects.toThrow(new KanbanConflict("agent_working", "the agent is still working in this worktree"));
    panes.length = 0;

    store.change(card.id, { awaiting_approval: true, approval_prompt: "Close?" });
    const closed = await closeCard(store, deps, card.id);
    expect(closed).toMatchObject({ awaiting_approval: false, approval_prompt: null });
    expect(closed.column).toBe("closed");
    expect(readFileSync(join(repo, "hello.txt"), "utf8")).toBe("hi\n");
    expect(await git(repo, "log", "-1", "--format=%s")).toBe("Add a greeting");
    expect((await runGit(repo, ["rev-parse", "--verify", "--quiet", "refs/heads/kanban/test"])).code).not.toBe(0);
    expect(existsSync(started.card.worktree_path!)).toBe(false);
    expect(closed.merge_commit).toBe(await git(repo, "rev-parse", "main"));
    expect(calls).toContain("remove w-card");
  });

  it("refuses to merge into a checkout with uncommitted changes and keeps the branch", async () => {
    const { repo, store, deps, workspaces } = await fixture();
    const card = store.add("Change", "", "w-main");
    const started = await startCard(store, deps, card.id, { sourceWorkspaceId: "w-main", branch: "kanban/test", requester: null });
    workspaces[1]!.agent_status = "idle";
    writeFileSync(join(started.card.worktree_path!, "new.txt"), "x\n");
    writeFileSync(join(repo, "README.md"), "edited\n");
    await expect(closeCard(store, deps, card.id)).rejects.toMatchObject({ code: "checkout_dirty" });
    expect(await git(repo, "rev-parse", "--verify", "refs/heads/kanban/test")).not.toBe("");
    expect(store.get(card.id)?.column).toBe("active");
    // once the checkout is clean, the same close goes on from where it stopped
    await git(repo, "checkout", "--", "README.md");
    expect((await closeCard(store, deps, card.id)).column).toBe("closed");
  });

  it("undoes a merge that conflicts", async () => {
    const { repo, store, deps, workspaces } = await fixture();
    const card = store.add("Conflict", "", "w-main");
    const started = await startCard(store, deps, card.id, { sourceWorkspaceId: "w-main", branch: "kanban/test", requester: null });
    workspaces[1]!.agent_status = "idle";
    writeFileSync(join(started.card.worktree_path!, "README.md"), "branch\n");
    writeFileSync(join(repo, "README.md"), "main\n");
    await git(repo, "commit", "-q", "-am", "main change");
    await expect(closeCard(store, deps, card.id)).rejects.toMatchObject({ code: "merge_failed" });
    expect(await git(repo, "status", "--porcelain")).toBe("");
    expect(existsSync(started.card.worktree_path!)).toBe(true);
  });

  it("closes a card whose workspace is gone though its worktree has a checked-out submodule, once nothing would be lost", async () => {
    const { root, repo, store, deps, workspaces } = await fixture();
    const lib = join(root, "lib");
    await runGit(root, ["init", "-q", "-b", "main", lib]);
    await git(lib, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "lib");
    await git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
    await git(repo, "commit", "-q", "-m", "add lib");
    const card = store.add("With a submodule", "", "w-main");
    const started = await startCard(store, deps, card.id, { sourceWorkspaceId: "w-main", branch: "kanban/test", requester: null });
    const wt = started.card.worktree_path!;
    await git(wt, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");
    // the card's workspace was closed in herdr, its worktree left behind
    workspaces.splice(1, 1);

    // a file the submodule does not track would go with the worktree
    writeFileSync(join(wt, "lib", "scratch.txt"), "x\n");
    await expect(closeCard(store, deps, card.id)).rejects.toMatchObject({ code: "commit_failed" });
    expect(existsSync(join(wt, "lib", "scratch.txt"))).toBe(true);
    expect(store.get(card.id)?.column).toBe("active");

    rmSync(join(wt, "lib", "scratch.txt"));
    const closed = await closeCard(store, deps, card.id);
    expect(closed.column).toBe("closed");
    expect(existsSync(wt)).toBe(false);
    expect((await runGit(repo, ["rev-parse", "--verify", "--quiet", "refs/heads/kanban/test"])).code).not.toBe(0);
  });

  it("copies a card's images into the worktree's ignored .ovis folder and mentions them after the card's text", async () => {
    const { store, deps, calls, workspaces } = await fixture();
    const card = store.add("Fix the header", "", null);
    const [image] = store.addImage(card.id, PNG.toString("base64")).images;
    const started = await startCard(store, deps, card.id, { sourceWorkspaceId: "w-main", branch: "kanban/test", agent: { kind: "claude" }, firstMessage: "Fix the header", requester: null });
    const copied = join(started.card.worktree_path!, ".ovis", `kanban-${image!.name}`);
    expect(readFileSync(copied)).toEqual(PNG);
    expect(calls).toContain(`message p-card Fix the header\n\n@${copied}`);
    expect(await git(started.card.worktree_path!, "status", "--porcelain")).toBe("");

    // an agent that takes its prompt as an argument gets the mentions there
    const other = store.add("Codex card", "", null);
    store.addImage(other.id, PNG.toString("base64"));
    const launched: unknown[] = [];
    await startCard(store, { ...deps, agentLaunch: async (_pane, agent) => { launched.push(agent.args); return { agent_started: true }; } }, other.id,
      { sourceWorkspaceId: "w-main", branch: "kanban/codex", agent: { kind: "codex", args: ["--", "Codex card"] }, requester: null });
    expect(launched[0]).toEqual(["--", expect.stringMatching(/^Codex card\n\n@.*\/\.ovis\/kanban-image-.*\.png$/)]);

    // the worktree goes on close with the copies in it
    workspaces[1]!.agent_status = "idle";
    expect((await closeCard(store, deps, card.id)).column).toBe("closed");
  });

  it("refuses a branch that already exists", async () => {
    const { repo, store, deps } = await fixture();
    await git(repo, "branch", "kanban/test");
    const card = store.add("Twice", "", "w-main");
    await expect(startCard(store, deps, card.id, { sourceWorkspaceId: "w-main", branch: "kanban/test", requester: null })).rejects.toMatchObject({ code: "branch_exists" });
    expect(store.get(card.id)?.column).toBe("parking");
  });
});

describe("closing what was merged outside the board", () => {
  async function startedCard() {
    const f = await fixture();
    const card = f.store.add("Outside", "", "w-main");
    const started = await startCard(f.store, f.deps, card.id, { sourceWorkspaceId: "w-main", branch: "kanban/test", requester: null });
    f.workspaces[1]!.agent_status = "done";
    const wt = started.card.worktree_path!;
    writeFileSync(join(wt, "work.txt"), "done\n");
    await git(wt, "add", "-A");
    await git(wt, "commit", "-q", "-m", "work");
    return { ...f, id: card.id, wt };
  }

  it("closes a card whose branch the agent merged and deleted from its worktree, and removes the worktree", async () => {
    const { repo, store, deps, calls, id, wt } = await startedCard();
    await git(repo, "merge", "-q", "--no-edit", "kanban/test");
    await git(wt, "checkout", "-q", "--detach");
    await git(repo, "branch", "-d", "kanban/test");
    store.change(id, { awaiting_approval: true, approval_prompt: "Close?" });
    expect(await sweepCards(store, deps)).toBe(true);
    const card = store.get(id)!;
    expect(card).toMatchObject({ awaiting_approval: false, approval_prompt: null });
    expect(card.column).toBe("closed");
    expect(card.closed_outside).toBe(true);
    expect(card.merge_commit).toBe(await git(repo, "rev-parse", "main"));
    expect(calls).toContain("remove w-card");
    expect(existsSync(wt)).toBe(false);
  });

  it("closes a card whose worktree and branch were both removed, from the branch tip it last saw", async () => {
    const { repo, store, deps, workspaces, calls, id, wt } = await startedCard();
    await sweepCards(store, deps);
    expect(store.get(id)?.branch_head).toBe(await git(repo, "rev-parse", "kanban/test"));
    await git(repo, "merge", "-q", "--no-edit", "kanban/test");
    await git(repo, "worktree", "remove", wt);
    await git(repo, "branch", "-d", "kanban/test");
    workspaces.splice(1, 1);
    await sweepCards(store, deps);
    expect(store.get(id)?.column).toBe("closed");
    expect(calls).not.toContain("remove w-card");
  });

  it("leaves a card whose branch is still there, deleted unmerged, or whose worktree has changes", async () => {
    const { repo, store, deps, id, wt } = await startedCard();
    expect(await sweepCards(store, deps)).toBe(true);
    expect(store.get(id)?.column).toBe("active");
    await git(wt, "checkout", "-q", "--detach");
    await git(repo, "branch", "-D", "kanban/test");
    await sweepCards(store, deps);
    expect(store.get(id)?.column).toBe("active");
    await git(repo, "merge", "-q", "--no-edit", await git(wt, "rev-parse", "HEAD"));
    writeFileSync(join(wt, "left.txt"), "x\n");
    await sweepCards(store, deps);
    expect(store.get(id)?.column).toBe("active");
    rmSync(join(wt, "left.txt"));
    await sweepCards(store, deps);
    expect(store.get(id)?.column).toBe("closed");
  });

  it("waits while the agent works", async () => {
    const { repo, store, deps, workspaces, id, wt } = await startedCard();
    await git(repo, "merge", "-q", "--no-edit", "kanban/test");
    await git(wt, "checkout", "-q", "--detach");
    await git(repo, "branch", "-d", "kanban/test");
    workspaces[1]!.agent_status = "working";
    await sweepCards(store, deps);
    expect(store.get(id)?.column).toBe("active");
  });

  it("waits while the agent's subagents run, though herdr reads it done", async () => {
    const { repo, store, deps, workspaces, panes, id, wt } = await startedCard();
    await git(repo, "merge", "-q", "--no-edit", "kanban/test");
    await git(wt, "checkout", "-q", "--detach");
    await git(repo, "branch", "-d", "kanban/test");
    workspaces[1]!.agent_status = "done";
    panes.push({ pane_id: "p-card", agent_status: "done", background_wait: true });
    await sweepCards(store, deps);
    expect(store.get(id)?.column).toBe("active");
    panes.length = 0;
    await sweepCards(store, deps);
    expect(store.get(id)?.column).toBe("closed");
  });
});

describe("routes", () => {
  const timeout = { timeout: () => undefined };
  const post = (path: string, body: unknown) => new Request(`http://localhost${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

  it("creates, edits and deletes a parked card, and moves a card only between active and done", async () => {
    const { store, deps } = await fixture();
    const created = await handleKanbanRequest(post("/api/kanban/cards", { title: " Idea ", note: "n" }), "/api/kanban/cards", store, deps, timeout);
    expect(created?.status).toBe(201);
    const { card } = await created!.json() as { card: { id: string; title: string } };
    expect(card.title).toBe("Idea");
    const moved = await handleKanbanRequest(post("/api/kanban/update", { id: card.id, column: "done" }), "/api/kanban/update", store, deps, timeout);
    expect(moved?.status).toBe(409);
    const blank = await handleKanbanRequest(post("/api/kanban/cards", { title: "  " }), "/api/kanban/cards", store, deps, timeout);
    expect(blank?.status).toBe(400);
    const listed = await handleKanbanRequest(new Request("http://localhost/api/kanban"), "/api/kanban", store, deps, timeout);
    expect(((await listed!.json()) as { cards: unknown[] }).cards).toHaveLength(1);
    const deleted = await handleKanbanRequest(post("/api/kanban/delete", { id: card.id }), "/api/kanban/delete", store, deps, timeout);
    expect(deleted?.status).toBe(200);
    expect(store.list()).toEqual([]);
  });

  it("keeps a parked card's images, serves them, and lets them go with the card", async () => {
    const { state, store, deps } = await fixture();
    const { card } = await (await handleKanbanRequest(post("/api/kanban/cards", { title: "Idea" }), "/api/kanban/cards", store, deps, timeout))!.json() as { card: KanbanCard };
    const added = await handleKanbanRequest(post("/api/kanban/image", { id: card.id, data_base64: PNG.toString("base64") }), "/api/kanban/image", store, deps, timeout);
    expect(added?.status).toBe(201);
    const [image] = ((await added!.json()) as { card: KanbanCard }).card.images;
    expect(image).toMatchObject({ content_type: "image/png", size: PNG.byteLength });
    expect(new KanbanStore(state).get(card.id)?.images).toEqual([image!]);

    const served = await handleKanbanRequest(new Request(`http://localhost/api/kanban/image?id=${card.id}&name=${image!.name}`), "/api/kanban/image", store, deps, timeout);
    expect(served?.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await served!.arrayBuffer())).toEqual(PNG);
    const outside = await handleKanbanRequest(new Request(`http://localhost/api/kanban/image?id=${card.id}&name=../../kanban.json`), "/api/kanban/image", store, deps, timeout);
    expect(outside?.status).toBe(404);

    const text = await handleKanbanRequest(post("/api/kanban/image", { id: card.id, data_base64: Buffer.from("not an image").toString("base64") }), "/api/kanban/image", store, deps, timeout);
    expect(text?.status).toBe(400);

    const removed = await handleKanbanRequest(post("/api/kanban/image/delete", { id: card.id, name: image!.name }), "/api/kanban/image/delete", store, deps, timeout);
    expect(((await removed!.json()) as { card: KanbanCard }).card.images).toEqual([]);
    expect(existsSync(join(state, "kanban-images", card.id, image!.name))).toBe(false);

    store.addImage(card.id, PNG.toString("base64"));
    store.remove(card.id);
    expect(existsSync(join(state, "kanban-images", card.id))).toBe(false);
  });

  it("refuses an implementer or a fallback that carries a prompt, or one without an agent to lead", async () => {
    const { store, deps } = await fixture();
    const card = store.add("Idea", "", "w-main");
    const start = async (body: Record<string, unknown>) => {
      const response = await handleKanbanRequest(new Request("http://localhost/api/kanban/start", { method: "POST", body: JSON.stringify({ id: card.id, source_workspace_id: "w-main", branch: "kanban/test", ...body }) }), "/api/kanban/start", store, deps, timeout);
      return [response!.status, ((await response!.json()) as { error?: { code: string } }).error?.code];
    };
    expect(await start({ agent: { kind: "claude" }, implementer: { kind: "codex", args: ["--", "do it"] } })).toEqual([400, "invalid_implementer"]);
    expect(await start({ agent: { kind: "claude" }, fallback: { kind: "" } })).toEqual([400, "invalid_fallback"]);
    expect(await start({ implementer: { kind: "codex" } })).toEqual([400, "invalid_agent"]);
    expect(await start({ agent: { kind: "claude" }, auto_continue: "yes" })).toEqual([400, "invalid_auto_continue"]);
    expect(store.get(card.id)?.column).toBe("parking");
  });

  it("answers no other path", async () => {
    const { store, deps } = await fixture();
    expect(await handleKanbanRequest(new Request("http://localhost/api/session"), "/api/session", store, deps, timeout)).toBeNull();
  });
});

describe("an implementer beside the lead", () => {
  it("starts the implementer in a pane beside the lead's and tells the lead which pane it is", async () => {
    const { store, deps, workspaces, panes, calls } = await fixture();
    const card = store.add("Add a greeting", "", "w-main");
    const started = await startCard(store, deps, card.id, {
      sourceWorkspaceId: "w-main", branch: "kanban/test", requester: null,
      agent: { kind: "claude", args: ["--permission-mode", "acceptEdits"] }, firstMessage: "Add a greeting",
      implementer: { kind: "codex", args: ["--full-auto"] }, fallback: { kind: "codex", args: ["--full-auto"] }, autoContinue: true,
    });
    expect(calls.filter((call) => call.startsWith("split") || call.startsWith("launch"))).toEqual(["split p-card right", "launch p-card-right codex", "launch p-card claude"]);
    expect(started.card).toMatchObject({ agent: "claude", implementer_agent: "codex", implementer_pane_id: "p-card-right", fallback_agent: "codex", auto_continue: true });
    expect(started.card.launch_args).toEqual({ claude: ["--permission-mode", "acceptEdits"], codex: ["--full-auto"] });
    const message = calls.find((call) => call.startsWith("message p-card "))!;
    expect(message).toContain("Add a greeting\n\n--- From the work board ---");
    expect(message).toContain("herdr agent prompt p-card-right");
    expect(message).toContain(".ovis/progress.md");

    // the implementer still at work keeps the card from closing
    workspaces[1]!.agent_status = "idle";
    panes.push({ pane_id: "p-card", agent_status: "idle" }, { pane_id: "p-card-right", agent_status: "working" });
    await expect(closeCard(store, deps, card.id)).rejects.toMatchObject({ code: "agent_working" });
  });

  it("puts the instructions after a prompt that rides in the lead's arguments, and keeps the launch arguments without it", async () => {
    const { store, deps } = await fixture();
    const launched: unknown[] = [];
    deps.agentLaunch = async (_paneId, agent) => { launched.push(agent); return { agent_started: true }; };
    const card = store.add("Fix", "", "w-main");
    const started = await startCard(store, deps, card.id, { sourceWorkspaceId: "w-main", branch: "kanban/test", requester: null, agent: { kind: "codex", args: ["--full-auto", "--", "Fix"] }, autoContinue: true });
    expect((launched[0] as { args: string[] }).args.slice(0, 2)).toEqual(["--full-auto", "--"]);
    expect((launched[0] as { args: string[] }).args[2]).toStartWith("Fix\n\n--- From the work board ---");
    expect(started.card.launch_args).toEqual({ codex: ["--full-auto"] });
  });

  it("starts the lead without instructions when nothing was asked of the board", async () => {
    const { store, deps, calls } = await fixture();
    const card = store.add("Fix", "", "w-main");
    await startCard(store, deps, card.id, { sourceWorkspaceId: "w-main", branch: "kanban/test", requester: null, agent: { kind: "claude" }, firstMessage: "Fix" });
    expect(calls).toContain("message p-card Fix");
    expect(calls.some((call) => call.startsWith("split"))).toBe(false);
  });
});

describe("keeping the work going past a usage limit", () => {
  const LIMIT = "Done some work\n\n  ⎿  You've hit your limit · resets 3pm (Europe/Berlin)\n";
  const spent = (resetsAt: number) => ({ providers: [{ id: "claude", key: "claude:a", account: null, plan: "max", problem: null, checked_at: null,
    windows: [{ kind: "session", scope: null, used_percent: 100, resets_at: new Date(resetsAt).toISOString(), starts_at: null }] }] }) as UsageReport;

  async function startedCard(options: { implementer?: boolean; fallback?: string | null } = {}) {
    const setup = await fixture();
    const { store, deps, workspaces, panes } = setup;
    const card = store.add("Add a greeting", "Write hello.txt", "w-main");
    const fallback = options.fallback === undefined ? "codex" : options.fallback;
    await startCard(store, deps, card.id, {
      sourceWorkspaceId: "w-main", branch: "kanban/test", requester: null, agent: { kind: "claude" }, firstMessage: "Add a greeting", autoContinue: true,
      ...(options.implementer ? { implementer: { kind: "codex" } } : {}), ...(fallback ? { fallback: { kind: fallback, args: ["--full-auto"] } } : {}),
    });
    workspaces[1]!.agent_status = "done";
    panes.push({ pane_id: "p-card", agent_status: "done" });
    if (options.implementer) panes.push({ pane_id: "p-card-right", agent_status: "done" });
    setup.calls.length = 0;
    return { ...setup, id: card.id };
  }

  it("waits for a reset that is soon, then prompts the same agent to go on", async () => {
    const { store, deps, calls, tails, usage, clock, id } = await startedCard();
    tails.set("p-card", LIMIT);
    usage.report = spent(clock.now + 30 * 60_000);
    await continueCards(store, deps);
    expect(store.get(id)?.limit).toMatchObject({ pane_id: "p-card", role: "lead", state: "waiting", resume_at: clock.now + 32 * 60_000 });
    expect(calls).toEqual([]);

    clock.now += 31 * 60_000;
    await continueCards(store, deps);
    expect(calls).toEqual([]);
    clock.now += 60_000;
    await continueCards(store, deps);
    expect(calls).toEqual([`prompt p-card ${resumePrompt()}`]);
    expect(store.get(id)).toMatchObject({ limit: null, continued: { how: "resumed", pane_id: "p-card", agent: "claude" } });
  });

  it("leaves an agent alone whose provider's limits show room left, whatever its terminal says", async () => {
    const { store, deps, calls, tails, usage, clock, id } = await startedCard();
    tails.set("p-card", LIMIT);
    usage.report = { providers: [{ ...spent(clock.now).providers[0]!, windows: [{ kind: "session", scope: null, used_percent: 40, resets_at: null, starts_at: null }] }] };
    await continueCards(store, deps);
    expect(store.get(id)?.limit).toBeNull();
    expect(calls).toEqual([]);
  });

  it("hands the work to the fallback agent in a new pane when the reset is far", async () => {
    const { store, deps, calls, tails, usage, clock, id } = await startedCard();
    tails.set("p-card", LIMIT);
    usage.report = spent(clock.now + 4 * 60 * 60_000);
    const { deliveries } = await continueCards(store, deps);
    await Promise.all(deliveries);
    expect(calls.filter((call) => call.startsWith("split") || call.startsWith("launch"))).toEqual(["split p-card down", "launch p-card-down codex"]);
    expect(store.get(id)).toMatchObject({ pane_id: "p-card-down", agent: "codex", limit: null, continued: { how: "handed_off", role: "lead", agent: "codex", from_agent: "claude" } });
    const prompt = calls.find((call) => call.startsWith("prompt p-card-down "))!;
    expect(prompt).toContain("stopped at its usage limit");
    expect(prompt).toContain("Write hello.txt");
    expect(prompt).toContain("git log --oneline main..HEAD");
  });

  it("hands a stopped implementer's work over and tells the lead", async () => {
    const { store, deps, calls, tails, usage, clock, id } = await startedCard({ implementer: true, fallback: null });
    tails.set("p-card-right", LIMIT);
    // Codex's limits are spent; the other role's agent, Claude, has room
    usage.report = { providers: [{ ...spent(clock.now + 5 * 60 * 60_000).providers[0]!, id: "codex", key: "codex:a" }] };
    const { deliveries } = await continueCards(store, deps);
    await Promise.all(deliveries);
    expect(store.get(id)).toMatchObject({ implementer_pane_id: "p-card-right-down", implementer_agent: "claude", pane_id: "p-card" });
    expect(calls.find((call) => call.startsWith("prompt p-card-right-down "))).toContain("take over as the implementer");
    expect(calls.find((call) => call.startsWith("prompt p-card "))).toContain("herdr agent wait p-card-right-down");
  });

  it("waits out a far reset when no agent can take over, and is stuck without one", async () => {
    const { store, deps, tails, usage, clock, id } = await startedCard({ fallback: null });
    tails.set("p-card", LIMIT);
    usage.report = spent(clock.now + 4 * 60 * 60_000);
    await continueCards(store, deps);
    expect(store.get(id)?.limit).toMatchObject({ state: "waiting", resume_at: clock.now + 4 * 60 * 60_000 + 2 * 60_000 });

    store.change(id, { limit: null });
    usage.report = { providers: [] };
    await continueCards(store, deps);
    expect(store.get(id)?.limit).toMatchObject({ state: "stuck", resume_at: null, resets_at: null });
  });

  it("hands over instead of waiting again when the limit is back right after a resume", async () => {
    const { store, deps, calls, tails, usage, clock, id } = await startedCard();
    store.change(id, { continued: { at: clock.now - 60_000, how: "resumed", role: "lead", agent: "claude", pane_id: "p-card", from_agent: null } });
    tails.set("p-card", LIMIT);
    usage.report = spent(clock.now + 10 * 60_000);
    await Promise.all((await continueCards(store, deps)).deliveries);
    expect(calls[0]).toBe("split p-card down");
    expect(store.get(id)?.agent).toBe("codex");
  });

  it("leaves a usage-limit menu with one Escape before the resume prompt, and forgets a limit once the agent works again", async () => {
    const { store, deps, calls, panes, tails, usage, clock, id } = await startedCard();
    panes[0]!.agent_status = "blocked";
    tails.set("p-card", "What do you want to do?\n❯ 1. Stop and wait for limit to reset\n  2. Upgrade your plan\n");
    usage.report = spent(clock.now + 5 * 60_000);
    await continueCards(store, deps);
    clock.now += 8 * 60_000;
    await continueCards(store, deps);
    expect(calls).toEqual(["keys p-card esc", `prompt p-card ${resumePrompt()}`]);

    // a second limit, then the user prompts the agent themselves before the reset
    tails.set("p-card", LIMIT);
    clock.now += 20 * 60_000;
    usage.report = spent(clock.now + 5 * 60_000);
    await continueCards(store, deps);
    expect(store.get(id)?.limit?.state).toBe("waiting");
    panes[0]!.agent_status = "working";
    await continueCards(store, deps);
    expect(store.get(id)?.limit).toBeNull();
  });

  it("does nothing for a card started without it", async () => {
    const { store, deps, calls, tails, usage, clock, id } = await startedCard();
    store.change(id, { auto_continue: false });
    tails.set("p-card", LIMIT);
    usage.report = spent(clock.now + 5 * 60_000);
    await continueCards(store, deps);
    expect(store.get(id)?.limit).toBeNull();
    expect(calls).toEqual([]);
  });

  it("reads a limit only from the last lines of a terminal", () => {
    expect(saysLimit(LIMIT)).toBe(true);
    expect(saysLimit("Codex\n■ You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.\n")).toBe(true);
    expect(saysLimit(`${LIMIT}${"more output\n".repeat(30)}`)).toBe(false);
    expect(saysLimit("All tests pass.\n")).toBe(false);
  });
});


describe("kanban dashboard", () => {
  it("stores and returns an optional validated origin, with null for old cards", async () => {
    const { state, store, deps } = await fixture();
    const create = (origin: unknown) => handleKanbanRequest(new Request("http://localhost/api/kanban/cards", { method: "POST", body: JSON.stringify({ title: "Task", origin }) }), "/api/kanban/cards", store, deps, { timeout: () => {} });
    for (const origin of [undefined, null, ""]) {
      const response = (await create(origin))!;
      expect(response.status).toBe(201);
      expect((await response.json() as { card: KanbanCard }).card.origin).toBeNull();
    }
    const response = (await create(" dispatcher "))!;
    const card = (await response.json() as { card: KanbanCard }).card;
    expect(card.origin).toBe("dispatcher");
    expect(new KanbanStore(state).get(card.id)?.origin).toBe("dispatcher");
    expect((await create("A.z_1:-"))!.status).toBe(201);
    expect((await create("a".repeat(64)))!.status).toBe(201);
    for (const origin of [" ", "a b", "a/b", "日本語", "a".repeat(65), 1, {}, []]) {
      const invalid = (await create(origin))!;
      expect(invalid.status).toBe(400);
      expect((await invalid.json() as { error: { code: string } }).error.code).toBe("invalid_origin");
    }
    const old = { ...card } as Partial<KanbanCard>;
    delete old.origin;
    delete old.started_at;
    writeFileSync(join(state, "kanban.json"), JSON.stringify({ cards: [old] }));
    expect(new KanbanStore(state).get(card.id)).toMatchObject({ origin: null, started_at: null });
  });

  it("derives every state with precedence, roles and background waiting from one snapshot", async () => {
    const { store, deps, panes, workspaces, clock } = await fixture();
    const card = store.add("Task", "", null);
    store.change(card.id, { column: "active", workspace_id: "w-main", pane_id: "lead", agent: "claude", implementer_pane_id: "impl", implementer_agent: "codex", started_at: clock.now - 100 });
    panes.push({ pane_id: "lead", agent_status: "idle" }, { pane_id: "impl", agent_status: "idle" });
    let snapshots = 0;
    const snapshot = deps.sessionSnapshot;
    deps.sessionSnapshot = async () => { snapshots++; return snapshot(); };
    const read = async () => (await kanbanDashboard(store.list(), deps)).entries[0]!;
    expect(await read()).toMatchObject({ state: "review", started_at: clock.now - 100, elapsed_ms: 100, lead: { agent: "claude", pane_id: "lead", status: "idle" }, implementer: { agent: "codex", pane_id: "impl", status: "idle" } });
    expect(snapshots).toBe(1);
    panes[1]!.agent_status = "working";
    expect((await read()).state).toBe("working");
    panes[0]!.agent_status = "blocked";
    expect((await read()).state).toBe("needs_input");
    panes[0]!.agent_status = "idle";
    panes[1]!.agent_status = "blocked";
    expect((await read()).state).toBe("needs_input");
    panes[1]!.agent_status = "done";
    panes[1]!.background_wait = true;
    expect(await read()).toMatchObject({ state: "working", implementer: { status: "waiting" } });
    const limit = { pane_id: "lead", agent: "claude", role: "lead", since: 0, resets_at: null, resume_at: null } as const;
    store.change(card.id, { limit: { ...limit, state: "waiting" } });
    expect((await read()).state).toBe("limit");
    store.change(card.id, { limit: { ...limit, state: "stuck" } });
    expect((await read()).state).toBe("stuck");
    store.change(card.id, { column: "done" });
    expect((await read()).state).toBe("done");
    store.change(card.id, { column: "closed", closed_at: clock.now - 50 });
    expect(await read()).toMatchObject({ state: "closed", elapsed_ms: 50 });
    store.change(card.id, { column: "active", limit: null, closed_at: null });
    panes.splice(0);
    workspaces.splice(0);
    expect(await read()).toMatchObject({ state: "stuck", lead: { status: null }, implementer: { status: null } });
    panes.push({ pane_id: "impl", agent_status: "idle" });
    expect((await read()).state).toBe("review");
    panes.splice(0);
    workspaces.push({ workspace_id: "w-main", agent_status: "working" });
    expect((await read()).state).toBe("working");
    store.change(card.id, { agent: null, implementer_agent: null, started_at: null });
    expect(await read()).toMatchObject({ lead: null, implementer: null, started_at: card.created_at });
  });

  it("includes parking and omits old closed cards, reads without sweeping or locking and handles GET only", async () => {
    const { store, deps, clock } = await fixture();
    const parking = store.add("Parking", "", null);
    const recent = store.add("Closed", "", null);
    const old = store.add("Old", "", null);
    store.change(recent.id, { column: "closed", closed_at: clock.now });
    store.change(old.id, { column: "closed", closed_at: clock.now - 30 * 86_400_000 - 1 });
    store.exclusive = () => { throw new Error("must not lock"); };
    const path = "/api/kanban/dashboard";
    const request = (method: string) => handleKanbanRequest(new Request(`http://localhost${path}`, { method }), path, store, deps, { timeout: () => {} });
    const response = (await request("GET"))!;
    expect(response.status).toBe(200);
    const body = await response.json() as KanbanDashboard;
    expect(body.generated_at).toBe(clock.now);
    expect(body.entries.map((entry) => entry.card.id)).toEqual([parking.id, recent.id]);
    expect((await request("POST"))!.status).toBe(400);
    deps.sessionSnapshot = async () => { throw new Error("snapshot unavailable"); };
    expect((await request("GET"))!.status).toBe(500);
  });

  it("includes parking without progress or card git probes and uses its creation time", async () => {
    const { store, repo, deps, clock } = await fixture();
    const card = store.add("Parking", "", null);
    mkdirSync(join(repo, ".ovis"));
    writeFileSync(join(repo, ".ovis", "progress.md"), "Must not be read");
    store.change(card.id, { worktree_path: repo, branch: "parking", base_branch: "main" });
    let gitCalls = 0;
    deps.git = async () => { gitCalls++; throw new Error("must not probe parking"); };
    const dashboard = await kanbanDashboard(store.list(), deps);
    expect(dashboard.entries).toHaveLength(1);
    expect(dashboard.entries[0]).toMatchObject({ state: "parking", progress: null, git: null, started_at: card.created_at, elapsed_ms: clock.now - card.created_at });
    expect(gitCalls).toBe(0);
  });

  it("reads bounded progress tails and refuses files or .ovis links outside the worktree", async () => {
    const { store, repo, root, deps } = await fixture();
    const card = store.add("Task", "", null);
    store.change(card.id, { column: "active", worktree_path: repo });
    const read = async () => (await kanbanDashboard(store.list(), deps)).entries[0]!;
    expect((await read()).progress).toBeNull();
    mkdirSync(join(repo, ".ovis"));
    const path = join(repo, ".ovis", "progress.md");
    writeFileSync(path, "# Progress\nReady\n");
    expect((await read()).progress).toMatchObject({ text: "# Progress\nReady\n", truncated: false, size: 17 });
    const long = "進捗の行です\n".repeat(2000);
    writeFileSync(path, long);
    const entry = await read();
    expect(entry.progress?.truncated).toBeTrue();
    expect(entry.progress!.size).toBeGreaterThan(MAX_PROGRESS_BYTES);
    expect(Buffer.byteLength(entry.progress!.text)).toBeLessThanOrEqual(MAX_PROGRESS_BYTES);
    expect(entry.progress!.text.startsWith("進捗の行です\n")).toBeTrue();
    expect(entry.progress!.text).not.toContain("�");
    expect(entry.updated_at).toBeGreaterThanOrEqual(entry.progress!.modified_at);
    writeFileSync(path, "x".repeat(MAX_PROGRESS_BYTES + 1));
    expect((await read()).progress?.text).toBe("");
    rmSync(path);
    const outside = join(root, "outside.md");
    writeFileSync(outside, "outside");
    symlinkSync(outside, path);
    expect((await read()).progress).toBeNull();
    rmSync(join(repo, ".ovis"), { recursive: true });
    const outsideDir = join(root, "outside");
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, "progress.md"), "outside");
    symlinkSync(outsideDir, join(repo, ".ovis"), "dir");
    expect((await read()).progress).toBeNull();
    rmSync(join(repo, ".ovis"));
    mkdirSync(path, { recursive: true });
    expect((await read()).progress).toBeNull();
    store.change(card.id, { column: "closed", closed_at: deps.now() });
    expect((await read()).progress).toBeNull();
  });

  it.skipIf(process.platform === "win32")("answers with no progress for a FIFO with no writer", async () => {
    const { store, deps, repo } = await fixture();
    const card = store.add("Task", "", null);
    store.change(card.id, { column: "active", worktree_path: repo });
    mkdirSync(join(repo, ".ovis"));
    const fifo = Bun.spawn(["mkfifo", join(repo, ".ovis", "progress.md")], { stdout: "ignore", stderr: "pipe" });
    expect(await fifo.exited).toBe(0);
    const path = "/api/kanban/dashboard";
    const response = (await handleKanbanRequest(new Request(`http://localhost${path}`), path, store, deps, { timeout: () => {} }))!;
    expect(response.status).toBe(200);
    const dashboard = await response.json() as KanbanDashboard;
    expect(dashboard.entries).toHaveLength(1);
    expect(dashboard.entries[0]!.progress).toBeNull();
  });

  it("reads at most four cards concurrently, preserving order and isolating a failed card", async () => {
    const { store, deps, repo } = await fixture();
    const cards = Array.from({ length: 9 }, (_, index) => {
      const card = store.add(`Task ${index}`, "", null);
      return store.change(card.id, { column: "active", worktree_path: repo, branch: `task-${index}`, base_branch: index === 0 ? "broken" : "main" });
    });
    let active = 0;
    let maximum = 0;
    deps.git = async (_cwd, args) => {
      active++;
      maximum = Math.max(maximum, active);
      await Promise.resolve();
      active--;
      if (args.some((arg) => arg.includes("broken"))) throw new Error("one card failed");
      return { code: 0, stdout: args[0] === "rev-list" ? "0" : "", stderr: "" };
    };
    const dashboard = await kanbanDashboard(store.list(), deps);
    expect(maximum).toBe(4);
    expect(dashboard.entries.map((entry) => entry.card.id)).toEqual(cards.map((card) => card.id));
    expect(dashboard.entries[0]!.git).toBeNull();
    expect(dashboard.entries.slice(1).every((entry) => entry.git?.commits === 0)).toBeTrue();
  });

  it("counts branch commits, last commit and dirty work, tolerating git failures per card", async () => {
    const { store, deps, repo } = await fixture();
    const card = store.add("Task", "", "w-main");
    const started = await startCard(store, deps, card.id, { sourceWorkspaceId: "w-main", branch: "kanban/test", requester: null });
    const worktree = started.card.worktree_path!;
    const read = async () => (await kanbanDashboard(store.list(), deps)).entries[0]!;
    expect((await read()).git).toEqual({ commits: 0, last_commit_at: null, last_commit_subject: null, dirty: false });
    writeFileSync(join(worktree, "new.txt"), "new");
    expect((await read()).git?.dirty).toBeTrue();
    await git(worktree, "add", "-A");
    await git(worktree, "commit", "-q", "-m", "Add new file");
    const at = Number(await git(repo, "log", "-1", "--format=%ct", "kanban/test")) * 1000;
    const entry = await read();
    expect(entry.git).toEqual({ commits: 1, last_commit_at: at, last_commit_subject: "Add new file", dirty: false });
    expect(entry.updated_at).toBeGreaterThanOrEqual(at);
    const another = store.add("Another", "", null);
    store.change(another.id, { column: "active" });
    for (const gitFailure of [async () => ({ code: 128, stdout: "", stderr: "failed" }), async () => { throw new Error("git unavailable"); }]) {
      deps.git = gitFailure;
      const path = "/api/kanban/dashboard";
      const response = (await handleKanbanRequest(new Request(`http://localhost${path}`), path, store, deps, { timeout: () => {} }))!;
      expect(response.status).toBe(200);
      const body = await response.json() as KanbanDashboard;
      expect(body.entries).toHaveLength(2);
      expect(body.entries[0]).toMatchObject({ git: null, state: "working" });
    }
  });
});


describe("Home dashboard contract", () => {
  it("loads old cards with approval defaults and persists approval updates in every open column", async () => {
    const { state, store, deps } = await fixture();
    const card = store.add("Approval", "", null);
    const old = { ...card } as Partial<KanbanCard>;
    delete old.awaiting_approval;
    delete old.approval_prompt;
    writeFileSync(join(state, "kanban.json"), JSON.stringify({ cards: [old] }));
    expect(new KanbanStore(state).get(card.id)).toMatchObject({ awaiting_approval: false, approval_prompt: null });
    const update = (patch: unknown) => handleKanbanRequest(new Request("http://localhost/api/kanban/update", { method: "POST", body: JSON.stringify({ id: card.id, ...patch as object }) }), "/api/kanban/update", store, deps, { timeout: () => {} });
    for (const column of ["parking", "active", "done"] as const) {
      store.change(card.id, { column });
      expect((await update({ awaiting_approval: true, approval_prompt: "  Ship it?  " }))!.status).toBe(200);
      expect(new KanbanStore(state).get(card.id)).toMatchObject({ awaiting_approval: true, approval_prompt: "Ship it?" });
      expect((await update({ approval_prompt: null }))!.status).toBe(200);
      expect(store.get(card.id)?.approval_prompt).toBeNull();
      await update({ approval_prompt: "Again?" });
      await update({ awaiting_approval: false, approval_prompt: "Ignore this" });
      expect(store.get(card.id)).toMatchObject({ awaiting_approval: false, approval_prompt: null });
    }
    for (const patch of [{ awaiting_approval: null }, { awaiting_approval: "true" }, { approval_prompt: 1 }, { approval_prompt: [] }, { approval_prompt: "😀".repeat(201) }]) expect((await update(patch))!.status).toBe(400);
    expect((await update({ awaiting_approval: true, approval_prompt: " 😀" + "😀".repeat(199) + " " }))!.status).toBe(200);
    expect(Array.from(store.get(card.id)!.approval_prompt!)).toHaveLength(200);
    await update({ approval_prompt: "  " });
    expect(store.get(card.id)?.approval_prompt).toBeNull();
    store.change(card.id, { column: "closed" });
    expect((await update({ awaiting_approval: true }))!.status).toBe(409);
    expect((await update({ approval_prompt: null }))!.status).toBe(409);
  });

  it("validates, normalizes, deletes and persists requests for URL-decoded unknown project names", async () => {
    const { store, state, deps } = await fixture();
    const path = `/api/kanban/projects/${encodeURIComponent("Unknown 日本語")}/request`;
    const put = (body: unknown, method = "PUT", route = path) => handleKanbanRequest(new Request(`http://localhost${route}`, { method, body: JSON.stringify(body) }), route, store, deps, { timeout: () => {} });
    expect((await put({ summary: "  First\r\nsecond\nthird  " }))!.status).toBe(200);
    expect(new KanbanStore(state).projectRequests()["Unknown 日本語"]).toMatchObject({ summary: "First second third" });
    expect((await put({ summary: " 😀" + "😀".repeat(299) + " " }))!.status).toBe(200);
    for (const summary of [undefined, null, 3, {}, [], "😀".repeat(301)]) expect((await put({ summary }))!.status).toBe(400);
    expect((await put({ summary: "x" }, "POST"))!.status).toBe(400);
    expect((await put({ summary: "x" }, "PUT", "/api/kanban/projects/%zz/request"))!.status).toBe(400);
    for (const project of ["P%2Fname", "P%5Cname"]) expect((await put({ summary: "x" }, "PUT", `/api/kanban/projects/${project}/request`))!.status).toBe(400);
    expect((await put({ summary: "x" }, "PUT", "/api/kanban/projects/%20/request"))!.status).toBe(400);
    expect(await (await put({ summary: " \n " }))!.json()).toEqual({ project: "Unknown 日本語", request: null });
    expect(new KanbanStore(state).projectRequests()).toEqual({});
    // Object prototype names are project names too.
    const prototype = "/api/kanban/projects/__proto__/request";
    expect((await put({ summary: "Safe" }, "PUT", prototype))!.status).toBe(200);
    expect(new KanbanStore(state).projectRequests()["__proto__"]?.summary).toBe("Safe");
  });

  it("bounds requests to the 100 most recently updated entries, including on load", async () => {
    const { state } = await fixture();
    let now = 0;
    const store = new KanbanStore(state, () => ++now);
    for (let i = 0; i < 100; i++) store.setRequest(`P${i}`, "Request");
    store.setRequest("P0", "Refreshed");
    store.setRequest("P100", "Newest");
    const requests = new KanbanStore(state).projectRequests();
    expect(Object.keys(requests)).toHaveLength(100);
    expect(requests["P0"]?.summary).toBe("Refreshed");
    expect(requests["P1"]).toBeUndefined();
    const oversized = Object.fromEntries(Array.from({ length: 102 }, (_, i) => [`P${i}`, { summary: "x", updated_at: i }]));
    writeFileSync(join(state, "kanban.json"), JSON.stringify({ cards: [], requests: { ...oversized, invalid: { summary: 1 }, long: { summary: "x".repeat(301), updated_at: 300 } } }));
    const loaded = new KanbanStore(state).projectRequests();
    expect(Object.keys(loaded)).toHaveLength(100);
    expect(loaded["P0"]).toBeUndefined();
    expect(loaded["P101"]?.updated_at).toBe(101);
  });

  it("matches requests by displayed name before project key and returns only the two newest recent closures", async () => {
    const { store, deps, repo, state, clock } = await fixture();
    for (const [index, age] of [5, 1, 3, 31].entries()) {
      const card = store.add(`Closed ${index}`, "", null);
      store.change(card.id, { repo_root: repo, column: "closed", closed_at: clock.now - age * 86_400_000 });
    }
    writeFileSync(join(state, "projects.json"), JSON.stringify({ projects: { Named: { path: repo } } }));
    store.setRequest(repo, "Path request");
    const read = async () => {
      const path = "/api/kanban/dashboard";
      return (await (await handleKanbanRequest(new Request(`http://localhost${path}`), path, store, deps, { timeout: () => {} }, { stateDir: state }))!.json()) as KanbanDashboard;
    };
    expect((await read()).projects[0]?.request?.summary).toBe("Path request");
    store.setRequest("Named", "Name request");
    const dashboard = await read();
    expect(dashboard.projects[0]?.request?.summary).toBe("Name request");
    expect(dashboard.projects[0]?.recent_closed.map((card) => card.title)).toEqual(["Closed 1", "Closed 2"]);
    expect(dashboard.projects[0]?.parked).toEqual([]);
    expect(dashboard.dispatcher).toMatchObject({ state: "none", pane_id: null, workspace_id: null, candidates: [], source: "auto" });
    store.setRequest("Named", "");
    store.setRequest(repo, "");
    expect((await read()).projects[0]?.request).toBeNull();
  });
});
