/**
 * The work board (server/kanban.ts, src/components/KanbanBoard.tsx): ideas parked as cards, each
 * started as a git worktree of a project's repository with an agent in it, and closed by
 * committing that worktree, merging its branch into the branch it started from, removing the
 * checkout and deleting the branch. The project's own workspace stays open throughout.
 *
 *  GET  /api/kanban                                                         -> KanbanBoard
 *  GET  /api/kanban/dashboard                                               -> KanbanDashboard
 *  POST /api/kanban/cards  { title, note?, source_workspace_id?, origin? }  -> { card }
 *  POST /api/kanban/update { id, title?, note?, source_workspace_id?, column?, awaiting_approval?, approval_prompt? } -> { card }
 *  PUT  /api/kanban/projects/:project/request { summary }                     -> { project, request }
 *  POST /api/kanban/delete { id }                                           -> { ok }
 *  POST /api/kanban/start  { id, source_workspace_id, branch, agent?, first_message?, first_message_connection?, implementer?, fallback?, auto_continue? } -> KanbanStarted
 *  POST /api/kanban/close  { id }                                           -> { card }
 *  POST /api/kanban/image  { id, data_base64 }                              -> { card }  (a parked card only)
 *  POST /api/kanban/image/delete { id, name }                               -> { card }  (a parked card only)
 *  GET  /api/kanban/image?id=&name=                                         -> the image's bytes
 *
 * The dashboard has its own route: the header polls GET /api/kanban even while the board is
 * closed; git and file reads run only while the dashboard is open. Its projects include main-checkout
 * git and service status; client_local controls Open URLs and config_error reports invalid config.
 *
 * A card's images are kept with the board and copied into the worktree's `.ovis/` when it starts, their
 * paths given to the agent as `@path` mentions after the card's text, as a pasted image is.
 *
 * A card can split the work between two agents (server/kanban-continue.ts): the one started in the
 * worktree's root pane leads (plans, reviews, commits), and an implementer started in a pane beside
 * it writes the code on the lead's instructions. With `auto_continue`, an agent that stops at its
 * plan's usage limit is prompted again once the limit resets, when that is soon, and its work is
 * otherwise handed to the fallback agent in a new pane of the same worktree.
 */

/** parking: an idea; active: a worktree with an agent at work; done: waiting to be closed; closed: merged and cleaned up */
export type KanbanColumn = "parking" | "active" | "done" | "closed";

export const KANBAN_COLUMNS: readonly KanbanColumn[] = ["parking", "active", "done", "closed"];

export const MAX_CARD_TITLE_CHARS = 200;
export const MAX_CARD_NOTE_CHARS = 10_000;
export const MAX_CARD_IMAGES = 10;
export const MAX_CARD_ORIGIN_CHARS = 64;
export const MAX_APPROVAL_PROMPT_CHARS = 200;
export const MAX_REQUEST_SUMMARY_CHARS = 300;
export const MAX_PROJECT_REQUESTS = 100;
export const MAX_PROGRESS_BYTES = 16 * 1024;

/** One image of a card: its file name in the board's image folder, which is also its id in the routes. */
export interface KanbanImage {
  name: string;
  content_type: string;
  size: number;
}

/**
 * An agent of a started card stopped at its plan's usage limit. `waiting`: it is prompted again at
 * `resume_at`; `stuck`: nothing more is done on its own (no reset time and no agent to hand over to,
 * or the limit came back right after a resume) and the user decides.
 */
export interface KanbanLimit {
  pane_id: string;
  agent: string;
  role: "lead" | "implementer";
  state: "waiting" | "stuck";
  /** when it was seen stopped; epoch ms */
  since: number;
  /** when the provider says the limit starts over; null when it does not say */
  resets_at: number | null;
  /** when it is prompted again; null while stuck */
  resume_at: number | null;
}

/** What the board last did on its own to keep a card's work going. */
export interface KanbanContinued {
  at: number;
  how: "resumed" | "handed_off";
  role: "lead" | "implementer";
  /** the agent working on after it: the same one resumed, or the one handed the work */
  agent: string;
  pane_id: string;
  /** after a hand-over: the agent that stopped */
  from_agent: string | null;
}

export interface KanbanCard {
  id: string;
  title: string;
  note: string;
  column: KanbanColumn;
  /** who requested the card; null for page-created cards and old cards */
  origin: string | null;
  /** Defaults to false/null when loading cards written before approval tracking. */
  awaiting_approval: boolean;
  approval_prompt: string | null;
  approval_revision: number;
  approval_decision: { decision: "approve" | "hold"; revision: number; decided_at: number; request_id: string } | null;
  /** when its worktree was started; null for old cards and parked ideas */
  started_at: number | null;
  created_at: number;
  updated_at: number;
  /** the project's workspace on its repository's main checkout: where the worktree starts from */
  source_workspace_id: string | null;
  /** set once started: the main checkout, the branch it started from, and the card's own branch and checkout */
  repo_root: string | null;
  base_branch: string | null;
  branch: string | null;
  worktree_path: string | null;
  /** the worktree's workspace and its root pane, where the agent runs */
  workspace_id: string | null;
  pane_id: string | null;
  agent: string | null;
  closed_at: number | null;
  /** the base branch's commit after the merge */
  merge_commit: string | null;
  /** the card's branch tip as last seen: tells, once the branch was deleted outside the board, whether the base holds it */
  branch_head: string | null;
  /** closed by the board on finding its branch merged and deleted outside it, not by the close action */
  closed_outside: boolean;
  images: KanbanImage[];
  /** set once started with an implementer: its kind and the pane beside the lead's it runs in */
  implementer_agent: string | null;
  implementer_pane_id: string | null;
  /** the agent a stopped agent's work goes to when its limit is not soon to reset; null: wait for the reset */
  fallback_agent: string | null;
  /** whether the board resumes or hands over an agent that stopped at its usage limit */
  auto_continue: boolean;
  /** the launch arguments (permission mode, ...) of each agent kind the board may start later, as the page chose them */
  launch_args: Record<string, string[]>;
  limit: KanbanLimit | null;
  continued: KanbanContinued | null;
}

export interface KanbanBoard {
  cards: KanbanCard[];
}

export interface KanbanStarted {
  card: KanbanCard;
  agent_started: boolean;
  error?: { code: string; message: string };
  first_message?: { id: string } | { error: { code: string; message: string } };
  /** the implementer's start, when one was asked for and did not start */
  implementer_error?: { code: string; message: string };
}

export type KanbanDashboardState = "parking" | "working" | "review" | "needs_input" | "limit" | "stuck" | "done" | "closed";

export interface KanbanAgentState {
  agent: string;
  pane_id: string | null;
  /** herdr's agent_status, waiting while its turn's background work runs, null when the pane is gone */
  status: string | null;
}

export interface KanbanProgressFile {
  text: string;
  /** the file was longer than MAX_PROGRESS_BYTES: text is its tail */
  truncated: boolean;
  size: number;
  modified_at: number;
}

export interface KanbanGitState {
  commits: number;
  last_commit_at: number | null;
  last_commit_subject: string | null;
  dirty: boolean;
}

export interface KanbanDashboardEntry {
  card: KanbanCard;
  state: KanbanDashboardState;
  lead: KanbanAgentState | null;
  implementer: KanbanAgentState | null;
  progress: KanbanProgressFile | null;
  git: KanbanGitState | null;
  /** card.started_at, or created_at for old cards */
  started_at: number;
  elapsed_ms: number;
  /** latest of the card, progress file and last commit */
  updated_at: number;
}

export interface KanbanProjectGit {
  branch: string | null; dirty: boolean; upstream: string | null; ahead: number | null;
  base_branch: string | null; last_merge_at: number | null; last_merge_subject: string | null;
}

export interface KanbanServiceStatus {
  name: string; source: "declared" | "detected"; command: string | null; description: string | null;
  port: number | null; health_url: string | null; state: "running" | "stopped" | "unknown"; checked_at: number;
  pid: number | null; process: string | null;
  open: { href: string; via: "public" | "configured" | "tailscale" | "local" } | { href: null; reason: "this_pc_only" | "no_url" };
  error: string | null;
}

/** The dispatcher’s current request for a project; updated_at is epoch ms. */
export interface KanbanProjectRequest { summary: string; updated_at: number }

export interface DispatcherInfo {
  state: "configured" | "detected" | "none" | "ambiguous" | "missing";
  pane_id: string | null;
  workspace_id: string | null;
  root: string | null;
  candidates: { pane_id: string; workspace_id: string; label: string | null; agent_status: string | null }[];
  source: "config" | "auto";
}

/** A card left in the parking column for later; short_title is parkingTitle(title). Times are epoch ms. */
export interface KanbanParkedCard { id: string; title: string; short_title: string; created_at: number; updated_at: number }

const LEADING_BRACKETS = /^\s*(?:\[[^\]]*\]|［[^］]*］|【[^】]*】)\s*/;
/** A title without its leading bracketed prefixes ([Knolba][パーキング] …); the trimmed title when nothing else is left. */
export function parkingTitle(title: string): string {
  let rest = title;
  for (let next = rest.replace(LEADING_BRACKETS, ""); next !== rest; next = rest.replace(LEADING_BRACKETS, "")) rest = next;
  return rest.trim() || title.trim();
}

export interface KanbanProjectStatus {
  /** Latest owned card creation, update, start or close, or request update, in epoch ms; null when absent. Parked cards do not count. */
  last_activity_at: number | null;
  request: KanbanProjectRequest | null;
  recent_closed: { id: string; title: string; closed_at: number }[];
  /** Every owned card in the parking column, newest update first. Older servers leave it out. */
  parked: KanbanParkedCard[];
  key: string; name: string; summary: string | null; repo_root: string; missing: boolean; testflight: boolean;
  workspace_id: string | null; counts: { working: number; review: number; limit: number; attention: number };
  representative_card_id: string | null;
  /** Server-side realpath/workspace membership, shared by both dashboard views. */
  card_ids: string[]; git: KanbanProjectGit | null; services: KanbanServiceStatus[];
}

export interface KanbanDashboard {
  dispatcher: DispatcherInfo;
  entries: KanbanDashboardEntry[]; generated_at: number; projects: KanbanProjectStatus[];
  client_local: boolean; config_error: string | null;
}
