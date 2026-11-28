import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KanbanCard } from "../shared/kanban.ts";
import type { UsageReport } from "../shared/protocol.ts";
import { closeCard, handleKanbanRequest, KanbanConflict, KanbanStore, runGit, startCard, sweepCards, type KanbanDeps } from "./kanban.ts";
import { continueCards, resumePrompt, saysLimit } from "./kanban-continue.ts";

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
});

describe("start and close", () => {
  it("starts a worktree from the checked-out branch, then commits, merges, removes and deletes on close", async () => {
    const { repo, store, deps, workspaces, panes, calls } = await fixture();
    const card = store.add("Add a greeting", "Write hello.txt", "w-main");
    const started = await startCard(store, deps, card.id, { sourceWorkspaceId: "w-main", branch: "kanban/test", agent: { kind: "claude" }, firstMessage: "Add a greeting", requester: null });
    expect(started.card.column).toBe("active");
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

    const closed = await closeCard(store, deps, card.id);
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
    expect(await sweepCards(store, deps)).toBe(true);
    const card = store.get(id)!;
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
