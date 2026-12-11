import { describe, expect, it } from "bun:test";
import type { KanbanCard } from "../../shared/kanban.ts";
import { cardAttention, cardProject, cardPrompt, needsUser, projectWorkspaces, suggestCardBranch } from "./kanban.ts";

const card = (patch: Partial<KanbanCard> = {}): KanbanCard => ({
  id: "0123456789abcdef", awaiting_approval: false, approval_prompt: null, approval_revision: 0, approval_decision: null, origin: null, started_at: null, title: "Add dark mode", note: "", column: "active", created_at: 0, updated_at: 0, source_workspace_id: "w1",
  repo_root: "/r", base_branch: "main", branch: "kanban/x", worktree_path: "/r-x", workspace_id: "w2", pane_id: "p2", agent: "claude", closed_at: null, merge_commit: null, branch_head: null, closed_outside: false, images: [],
  implementer_agent: null, implementer_pane_id: null, fallback_agent: null, auto_continue: false, launch_args: {}, limit: null, continued: null,
  ...patch,
});

const snapshot = (status: string | null) => ({
  panes: status === null ? [] : [{ pane_id: "p2", agent_status: status }],
  workspaces: status === null ? [] : [{ workspace_id: "w2", agent_status: status }],
}) as never;

describe("cardAttention", () => {
  it("reads the pane's agent status", () => {
    expect(cardAttention(card(), snapshot("working"))).toBe("working");
    expect(cardAttention(card(), snapshot("blocked"))).toBe("input");
    expect(cardAttention(card(), snapshot("done"))).toBe("review");
    expect(cardAttention(card(), snapshot("idle"))).toBe("idle");
    expect(cardAttention(card(), snapshot(null))).toBe("gone");
  });

  it("reads a pane at rest while its subagents run as waiting, not finished", () => {
    const waiting = (status: string) => ({ panes: [{ pane_id: "p2", agent_status: status, background_wait: true }], workspaces: [{ workspace_id: "w2", agent_status: status }] }) as never;
    expect(cardAttention(card(), waiting("done"))).toBe("waiting");
    expect(cardAttention(card(), waiting("idle"))).toBe("waiting");
    expect(cardAttention(card(), waiting("blocked"))).toBe("input");
    expect(cardAttention(card(), waiting("working"))).toBe("working");
  });

  it("reads an agent stopped at its usage limit as waiting for the board, or as needing the user once the board can do no more", () => {
    const limit = { pane_id: "p2", agent: "claude", role: "lead", since: 0, resets_at: null } as const;
    expect(cardAttention(card({ limit: { ...limit, state: "waiting", resume_at: 1 } }), snapshot("done"))).toBe("limit");
    expect(cardAttention(card({ limit: { ...limit, state: "stuck", resume_at: null } }), snapshot("blocked"))).toBe("stuck");
    expect(needsUser("limit")).toBe(false);
    expect(needsUser("stuck")).toBe(true);
  });

  it("says nothing for a parked or closed card, or before the session is read", () => {
    expect(cardAttention(card({ column: "parking" }), snapshot("done"))).toBeNull();
    expect(cardAttention(card({ column: "closed" }), snapshot("done"))).toBeNull();
    expect(cardAttention(card(), null)).toBeNull();
  });

  it("asks the user only for input and an unseen finish", () => {
    expect((["working", "waiting", "input", "review", "idle", "gone", null] as const).filter(needsUser)).toEqual(["input", "review"]);
  });
});

describe("suggestCardBranch", () => {
  it("names the branch after the title, or the card when the title has no ASCII words", () => {
    expect(suggestCardBranch({ id: "abc", title: "Add Dark mode!" })).toBe("kanban/add-dark-mode");
    expect(suggestCardBranch({ id: "0123456789", title: "ダークモード" })).toBe("kanban/card-01234567");
  });
});

describe("cardPrompt", () => {
  it("is the title, then the note", () => {
    expect(cardPrompt({ title: " T ", note: "" })).toBe("T");
    expect(cardPrompt({ title: "T", note: "n\n" })).toBe("T\n\nn");
  });
});

describe("projectWorkspaces", () => {
  it("leaves out linked worktrees only", () => {
    const workspaces = [
      { workspace_id: "a", worktree: { repo_root: "/r", is_linked_worktree: false } },
      { workspace_id: "b", worktree: { repo_root: "/r", is_linked_worktree: true } },
      { workspace_id: "c", worktree: null },
    ];
    expect(projectWorkspaces({ workspaces } as never).map((workspace) => workspace.workspace_id)).toEqual(["a", "c"]);
  });
});

describe("cardProject", () => {
  it("is the workspace's name, else the repository's folder, else none", () => {
    expect(cardProject(card(), [{ workspace_id: "w1", label: "herdr" }])).toBe("herdr");
    expect(cardProject(card({ repo_root: "/Users/me/ovis/" }), [])).toBe("ovis");
    expect(cardProject(card({ repo_root: null }), [])).toBeNull();
  });
});
