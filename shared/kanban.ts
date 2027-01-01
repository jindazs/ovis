import { appendFileMentions, type FileAttachment } from "./attachments.ts";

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
 *  POST /api/kanban/projects/:project/asks { kind, text, options?, card_id?, blocking? } -> 201 { ask }
 *    Creates state open, revision 0. kind: question|approval|action; trimmed text: 1..1000 Unicode
 *    characters (newlines allowed). options defaults [], at most 6 unique trimmed single-line
 *    strings of 1..60 characters; card_id defaults null, blocking defaults false. Global numeric
 *    ids increase across projects and are never reused; at most 30 open+answered asks per project.
 *  POST /api/kanban/asks/resolve { id, answer_text? } -> 200 { ask }
 *    open|answered -> resolved, revision+1, resolved_at set. An open ask with answer_text records
 *    answer { text, option:null, at, request_id:null, source:"kd" }; an existing answer is preserved.
 *    Already resolved: idempotent 200. Cancelled: 409 ask_cancelled. No dispatcher send.
 *  POST /api/kanban/asks/cancel { id, reason? } -> 200 { ask }
 *    open|answered -> cancelled, revision+1, resolved_at set, cancel_reason = reason or null.
 *    Already cancelled: idempotent 200. Resolved: 409 ask_resolved. No dispatcher send.
 *    answer_text/reason, when supplied, must trim to 1..1000 characters. Per project retain the
 *    20 newest resolved/cancelled asks by resolved_at (id descending breaks ties).
 *  PUT /api/kanban/projects/:project/status { goal?, report?, next? } -> 200 { project, status }
 *    Texts trim to at most 500 characters; goal/next single-line, report allows newlines.
 *    null or blank clears; omitted unchanged. Sets reported_at (epoch ms).
 *  POST /api/kanban/projects/:project/todos { text, card_id? } -> 201 { todo }
 *  POST /api/kanban/projects/:project/followups { date, text, card_id? } -> 201 { followup }
 *    Both create state open. Trimmed text: 1..500 Unicode characters, single line (no CR/LF/
 *    U+2028/U+2029). card_id: nonblank string, trimmed, or null/omitted; links need not name an
 *    existing card. Todo card_ids initially [] or [card_id]. Follow-up card_id defaults null;
 *    date becomes due_date, a real Gregorian YYYY-MM-DD date, years 0001..9999.
 *    Todo: { id:number, project:string, text:string, card_ids:string[], state, created_at:number,
 *    done_at:number|null, drop_reason:string|null }; followup has the same fields except card_ids
 *    is replaced by card_id:string|null and due_date:string. state is open|done|dropped.
 *    created_at/done_at are epoch ms; done_at is null while open and set on either closure.
 *    drop_reason is null except optional dropped reason. Independent global persisted counters
 *    todo_seq/followup_seq never reuse ids, including after trimming/reload; display T#<id>/F#<id>.
 *  POST /api/kanban/todos/done { id, project?, card_id? } -> 200 { todo }
 *  POST /api/kanban/followups/done { id, project? } -> 200 { followup }
 *    open -> done. Already done: idempotent, preserving done_at. Todo card_id optionally appends
 *    a deduplicated link, including on replay; at most 10 links. Null/omitted adds nothing.
 *  POST /api/kanban/todos/drop { id, project?, reason? } -> 200 { todo }
 *  POST /api/kanban/followups/drop { id, project?, reason? } -> 200 { followup }
 *    open -> dropped; optional reason (null = none) trims to 1..300 single-line Unicode characters, otherwise
 *    null. Already dropped: idempotent, preserving done_at and reason. Closure does not send.
 *    All four closure routes require a positive safe integer id; optional project uses the same
 *    name rules as creation (a literal name in JSON, URL-decoded in the path). A mismatching
 *    project returns 409 project_mismatch, including on replays. done -> dropped returns 409
 *    todo_done/followup_done; dropped -> done returns 409 todo_dropped/followup_dropped.
 *    Validation: 400 invalid_todo/invalid_followup (including invalid dates/links/reasons/ids),
 *    invalid_project. Missing: 404 todo_not_found/followup_not_found. Limits: 409 too_many_todos
 *    (50 open per project), too_many_followups (30), too_many_card_links (10 todo links),
 *    todo_id_exhausted/followup_id_exhausted. Validation runs even on idempotent replays.
 *    Retain 20 newest done/dropped per project and kind by done_at descending, id descending
 *    for ties; open records stay. Malformed persisted entries are dropped; old missing arrays
 *    load as []. Persisted counters also recover from raw ids before validation/retention.
 *    Common method, JSON/body and authentication errors are the same as the asks routes below.
 *  GET /api/kanban/project-status -> 200 { project_status: Record<string, KanbanProjectStatus>, attention, check }
 *    Full records: { goal, report, next, reported_at, asks, todos, followups, flags }; texts/timestamp nullable.
 *    Includes all retained asks, including the 20 most recent closed, unlike the dashboard's 5.
 *  POST /api/kanban/asks/answer { id, revision, request_id, option?, text?, attachment_refs?, locale?, dispatcher_pane_id? }
 *    id positive integer; revision non-negative integer. request_id: 1..128 [A-Za-z0-9._:-].
 *    locale: en|ja|ko|zh (optional). dispatcher_pane_id: nonblank string; required to choose an
 *    ambiguous candidate. At least one of option/text/attachment_refs; option must match ask.options. text trims
 *    to 1..1000 characters, or may be omitted/empty with an option. Sends only from open at revision.
 *    Fresh send -> 200 { ask, send: PaneSendResponse (shared/protocol.ts), dispatcher_pane_id: string }.
 *    Only send.ok with state sent|queued|held records answer { text, option, at, request_id,
 *    source:"ui" } (option null for text only; text "" for option only), state answered, revision+1.
 *    Other send results return 200 with the unchanged open ask and the send receipt; no automatic
 *    retry. Answer means delivered, resolve means acted on.
 *    Settled same-request_id replay -> 200 { ask, duplicate:true, dispatcher_pane_id:string|null,
 *    send?:PaneSendResponse }, even after resolution/restart. Never resends; peeks receipt if possible.
 *    Concurrent same-request_id callers share the original response; different ids get 409 ask_in_flight.
 *    Revision/state mismatch or another recorded request_id -> 409
 *    { error:{ code:"stale_ask", message:string }, ask:<current ask> }, including races during send.
 *    Other failures -> { error:{ code, message } }. Validation: 400 invalid_project/invalid_ask/
 *    invalid_status/invalid_revision/invalid_request_id/invalid_locale/invalid_dispatcher_pane_id.
 *    All routes use 400 method_not_allowed for a wrong method, invalid_json for malformed JSON,
 *    invalid_body for non-object JSON; existing authentication gates apply.
 *    Missing ask: 404 ask_not_found. Limits: 409 too_many_asks/ask_id_exhausted.
 *    Dispatcher: 409 dispatcher_ambiguous/dispatcher_not_found/dispatcher_mismatch; native sends
 *    unavailable: 404 not_found; send request_id_conflict: 409, other pending send errors: 503.
 *    Delivery text: [<project>] Q#<id>: <option> — <text> [ask:<id>] (omit option and separator for
 *    text only, or separator and text for option only). Each attachment adds an @path line after the marker.
 *    Delivery is queue, agent_only true. See docs/file-attachments.md for uploads.
 *    Project names use the request route's URL decoding and nonblank/no-path-separators rules.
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
 * Dashboard additions (optional for compatibility): projects[].status is
 * { goal, report, next, reported_at, asks, attention_count:number, answered_unhandled:boolean }.
 * asks lists all open+answered in creation order, then at most 5 resolved/cancelled by resolved_at
 * descending (id descending breaks ties). answered_unhandled is true iff any ask is answered.
 * status is present for a stored record, nonzero attention or project flags; legacy fields stay intact.
 * Top-level attention is { count:number, projects:{ project:string, count:number }[] }; projects
 * contains positive counts only, and count is their sum. This server always emits attention.
 * attention_count counts open asks plus owned awaiting_approval
 * cards without an open approval ask whose card_id matches that card. Answered asks do not count
 * or dedupe a card; agent states do not count. Legacy counts.attention retains its old meaning.
 * Phase 2 additions are optional for older clients/servers. This server emits status.todos
 * (open in created_at/id ascending order, then 5 most recent done/dropped), status.followups
 * (open by due_date/id ascending, then 5 most recent done/dropped), open_todo_count and
 * due_followup_count. Closed order is done_at descending, id descending for ties. project-status
 * returns all retained records (20 closed per kind), with per-record flags computed, never stored.
 * Both GET routes emit check: { count:number, projects:{ project:string,
 * flags:KanbanProjectFlag[], due_followups:number }[] }; only projects with >=1 flag appear;
 * count counts projects, not flags. flags order: stale_report, todo_without_next,
 * answered_unhandled, followup_due. stale_report: an open todo or owned in-progress card
 * (active, or done and awaiting approval, matching Home marks) exists, and reported_at is null
 * or strictly older than 24h. todo_without_next: open todos and next null/blank. answered_unhandled: an answered ask exists (same as the existing boolean).
 * followup_due: an open follow-up has due_date <= today's date in the server's local time zone;
 * due_followups/due_followup_count count these records. check never changes attention or
 * attention_count. A working-card-only project may receive status for its flags without storage.
 * Status names match displayed project names before canonical repository keys. Unmatched records
 * still appear: key="status:<name>", repo_root="", missing=true, null metadata, empty arrays and
 * zero legacy counts (request/activity may reflect an existing project request). Both GET routes
 * use the same attention calculation; stored records are never discarded for lack of config.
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
export const MAX_ASK_DETAIL_CHARS = 20000;
export const MAX_ASK_OPTION_DETAIL_CHARS = 1000;
export const MAX_ASK_TEXT_CHARS = 1000;
export const MAX_ASK_OPTIONS = 6;
export const MAX_ASK_OPTION_CHARS = 60;
export const MAX_OPEN_PROJECT_ASKS = 30;
export const MAX_CLOSED_PROJECT_ASKS = 20;
export const MAX_PROJECT_STATUS_CHARS = 500;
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

export interface KanbanUserAskAnswer {
  attachments?: FileAttachment[];
  text: string; option: string | null; at: number; request_id: string | null; source: "ui" | "kd";
}

export type AskRouting = { fallback_at: number } & (
  | { phase: "pending" }
  | { phase: "claimed"; expires_at: number }
  | { phase: "started" | "delivered"; pane_id: string }
  | { phase: "fallback_started" | "fallback_accepted"; pane_id: string; attempt_id: string; write_started?: boolean; sent?: true; lead_pane_id?: string }
);

export interface KanbanUserAsk {
  route?: "card";
  fallback_ms?: number;
  routing?: AskRouting;
  id: number; project: string; revision: number; kind: "question" | "approval" | "action";
  text: string; options: string[]; card_id: string | null; blocking: boolean;
  detail?: string;
  option_details?: (string | null)[];
  recommended?: string;
  state: "open" | "answered" | "resolved" | "cancelled";
  answer: KanbanUserAskAnswer | null; created_at: number; resolved_at: number | null; cancel_reason: string | null;
}

export interface KanbanTodo {
  id: number; project: string; text: string; card_ids: string[];
  state: "open" | "done" | "dropped"; created_at: number; done_at: number | null; drop_reason: string | null;
}
export interface KanbanFollowup {
  id: number; project: string; text: string; due_date: string; card_id: string | null;
  state: "open" | "done" | "dropped"; created_at: number; done_at: number | null; drop_reason: string | null;
}
export type KanbanProjectFlag = "stale_report" | "todo_without_next" | "answered_unhandled" | "followup_due";
export interface KanbanCheck { count: number; projects: { project: string; flags: KanbanProjectFlag[]; due_followups: number }[] }

/** Stored project report; unknown fields from later versions are ignored when loading. */
export interface KanbanProjectStatus {
  goal: string | null; report: string | null; next: string | null; reported_at: number | null;
  asks: KanbanUserAsk[];
  todos: KanbanTodo[]; followups: KanbanFollowup[];
  /** Computed on GET responses; never persisted. Absent on older servers. */
  flags?: KanbanProjectFlag[];
}

/** Open asks plus awaiting-approval cards without an open approval ask for that card. */
export interface KanbanAttention { count: number; projects: { project: string; count: number }[] }
export interface KanbanDashboardProjectStatus extends Omit<KanbanProjectStatus, "todos" | "followups"> {
  todos?: KanbanTodo[]; followups?: KanbanFollowup[];
  attention_count: number; answered_unhandled: boolean;
  open_todo_count?: number; due_followup_count?: number;
}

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

export interface KanbanDashboardProject {
  /** Open and answered asks, then at most the five most recent closed asks. */
  status?: KanbanDashboardProjectStatus;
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

export interface OrganizationDelegation {
  message_id: number; project: string; state: string; phase: string | null;
  assignee: string | null; stage: string | null; pane_id: string | null;
  run_state: string | null; started_at: string | number | null; finished_at: string | number | null;
  group: "working" | "waiting" | "needs_check";
  liveness: "confirmed" | "unconfirmed" | "pane_missing" | "herdr_unavailable" | "waiting" | "attention" | "blocked";
}

export type OrganizationStatus =
  | { status: "unconfigured" }
  | { status: "ok"; checked_at: number; rows: OrganizationDelegation[] }
  | { status: "unavailable"; reason: "missing_file" | "busy" | "schema_mismatch" | "read_error"; last_ok_at: number | null };

export interface KanbanDashboard {
  organization?: OrganizationStatus;
  attention?: KanbanAttention;
  check?: KanbanCheck;
  dispatcher: DispatcherInfo;
  entries: KanbanDashboardEntry[]; generated_at: number; projects: KanbanDashboardProject[];
  client_local: boolean; config_error: string | null;
}

export function askMessage(ask: KanbanUserAsk, option: string | null, text: string, attachments: readonly FileAttachment[] = []): string {
  const content = option ? option + (text ? ` — ${text}` : "") : text;
  return appendFileMentions(`[${ask.project}] Q#${ask.id}:${content ? ` ${content}` : ""} [ask:${ask.id}]`, attachments);
}
