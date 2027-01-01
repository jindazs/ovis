/**
 * The work board's cards (shared/kanban.ts), kept in kanban.json in the state directory, and the
 * two steps that touch herdr and git: start (a worktree of the card's project with an agent in it,
 * the card as its first message) and close (commit the worktree, merge its branch into the branch it
 * started from, remove the checkout through herdr, delete the branch). Close stops at the first step
 * that cannot go on safely, and each step is skipped when it is already done, so a close that
 * stopped is retried as it is.
 */
import { followupDate, KanbanTaskNotFound, taskCard, taskInvalid, taskLimit, taskName, taskProject, taskText, trimTasks, type KanbanTask, type TaskKind } from "./kanban-tasks.ts";
import { kanbanChecks } from "./kanban-checks.ts";
import { askAnswer, askInput, askProject, KanbanAskNotFound, askInteger, askText, emptyProjectStatus, isClosedAsk, KanbanAskValidation, projectStatusOf, publicAsk, statusPatch, trimAsks, validAskProject, type CreateAskInput, type StatusPatch, type StoredAsk, type StoredProjectStatus } from "./kanban-asks.ts";
import { cardAnswerAction, pendingCardAnswers } from "./kanban-card-answers.ts";
import { kanbanAskAnswer, kanbanAskAttachment } from "./kanban-ask-answer.ts";
import { kanbanAttention } from "./kanban-attention.ts";
import { dashboardContext } from "./kanban-dashboard.ts";
import { kanbanApproval, type KanbanApprovalOptions } from "./kanban-approval.ts";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { firstMessageFault } from "../shared/launch-rules.ts";
import { KANBAN_COLUMNS, MAX_OPEN_PROJECT_ASKS, type KanbanTodo, type KanbanFollowup, type KanbanProjectStatus, type KanbanUserAsk, type KanbanUserAskAnswer, MAX_APPROVAL_PROMPT_CHARS, MAX_CARD_IMAGES, MAX_CARD_NOTE_CHARS, MAX_CARD_ORIGIN_CHARS, MAX_CARD_TITLE_CHARS, MAX_PROJECT_REQUESTS, MAX_REQUEST_SUMMARY_CHARS, type KanbanProjectRequest, type KanbanCard, type KanbanColumn, type KanbanContinued, type KanbanImage, type KanbanLimit, type KanbanStarted } from "../shared/kanban.ts";
import type { SplitPaneDirection } from "../shared/pane-layout.ts";
import type { PendingMessage, SessionSnapshot, UsageReport } from "../shared/protocol.ts";
import { MAX_LABEL_CHARS } from "../shared/labels.ts";
import { agentFault, agentLaunch, type AgentPayload } from "./agent-launch.ts";
import { imageType } from "./codex-images.ts";
import { agentPrompt, paneProcessInfo, paneRead, paneSendKeys, paneSplit, sessionSnapshot, worktreeCreate, worktreeList, worktreeRemove } from "./herdr/client.ts";
import { kanbanDashboard } from "./kanban-dashboard.ts";
import { leadInstructions } from "./kanban-continue.ts";
import { badRequest, conflictResponse, errorResponse, isJsonObject, jsonResponse, readJsonObject, setRequestRoute } from "./http.ts";
import { MAX_IMAGE_BYTES, PasteImageError, preparePasteDirectory, readImageBody } from "./paste.ts";
import type { ShellAgentLocator } from "./shell-agent.ts";
import { readStateDocument, writeStateDocument } from "./state-document.ts";

/** A step the board refused, in the API's words: a 409 with its code. */
export class KanbanConflict extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const isColumn = (value: unknown): value is KanbanColumn => typeof value === "string" && (KANBAN_COLUMNS as readonly string[]).includes(value);
const textOrNull = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;
const numberOrNull = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;

/** the names the board gives its images: nothing a path could be built from but the file itself */
const IMAGE_NAME = /^image-[a-f0-9-]{8,36}\.(?:png|jpg|gif|webp)$/;
const IMAGE_EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

function imageOf(value: unknown): KanbanImage | null {
  if (!isJsonObject(value) || typeof value["name"] !== "string" || !IMAGE_NAME.test(value["name"]) || typeof value["content_type"] !== "string") return null;
  return { name: value["name"], content_type: value["content_type"], size: numberOrNull(value["size"]) ?? 0 };
}

function limitOf(value: unknown): KanbanLimit | null {
  if (!isJsonObject(value) || typeof value["pane_id"] !== "string" || typeof value["agent"] !== "string") return null;
  return {
    pane_id: value["pane_id"], agent: value["agent"], role: value["role"] === "implementer" ? "implementer" : "lead",
    state: value["state"] === "waiting" ? "waiting" : "stuck", since: numberOrNull(value["since"]) ?? 0,
    resets_at: numberOrNull(value["resets_at"]), resume_at: numberOrNull(value["resume_at"]),
  };
}

function continuedOf(value: unknown): KanbanContinued | null {
  if (!isJsonObject(value) || typeof value["pane_id"] !== "string" || typeof value["agent"] !== "string") return null;
  return {
    at: numberOrNull(value["at"]) ?? 0, how: value["how"] === "handed_off" ? "handed_off" : "resumed", role: value["role"] === "implementer" ? "implementer" : "lead",
    agent: value["agent"], pane_id: value["pane_id"], from_agent: textOrNull(value["from_agent"]),
  };
}

function launchArgsOf(value: unknown): Record<string, string[]> {
  if (!isJsonObject(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string[]] => Array.isArray(entry[1]) && entry[1].every((arg) => typeof arg === "string")));
}

function approvalDecisionOf(value: unknown): KanbanCard["approval_decision"] {
  if (!isJsonObject(value) || (value["decision"] !== "approve" && value["decision"] !== "hold") || !Number.isSafeInteger(value["revision"]) || (value["revision"] as number) < 0 || typeof value["decided_at"] !== "number" || !Number.isFinite(value["decided_at"]) || value["decided_at"] < 0 || typeof value["request_id"] !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value["request_id"])) return null;
  return value as unknown as NonNullable<KanbanCard["approval_decision"]>;
}

/** A card as stored, or null when the entry is not one. */
function cardOf(value: unknown): KanbanCard | null {
  if (!isJsonObject(value) || typeof value["id"] !== "string" || typeof value["title"] !== "string" || !isColumn(value["column"])) return null;
  return {
    id: value["id"],
    title: value["title"],
    note: typeof value["note"] === "string" ? value["note"] : "",
    column: value["column"],
    origin: textOrNull(value["origin"]),
    awaiting_approval: value["awaiting_approval"] === true,
    approval_prompt: typeof value["approval_prompt"] === "string" ? Array.from(value["approval_prompt"].trim()).slice(0, MAX_APPROVAL_PROMPT_CHARS).join("") || null : null,
    approval_revision: Number.isSafeInteger(value["approval_revision"]) && (value["approval_revision"] as number) >= 0 ? value["approval_revision"] as number : 0,
    approval_decision: approvalDecisionOf(value["approval_decision"]),
    started_at: numberOrNull(value["started_at"]),
    created_at: numberOrNull(value["created_at"]) ?? 0,
    updated_at: numberOrNull(value["updated_at"]) ?? 0,
    source_workspace_id: textOrNull(value["source_workspace_id"]),
    repo_root: textOrNull(value["repo_root"]),
    base_branch: textOrNull(value["base_branch"]),
    branch: textOrNull(value["branch"]),
    worktree_path: textOrNull(value["worktree_path"]),
    workspace_id: textOrNull(value["workspace_id"]),
    pane_id: textOrNull(value["pane_id"]),
    agent: textOrNull(value["agent"]),
    closed_at: numberOrNull(value["closed_at"]),
    merge_commit: textOrNull(value["merge_commit"]),
    branch_head: textOrNull(value["branch_head"]),
    closed_outside: value["closed_outside"] === true,
    images: Array.isArray(value["images"]) ? value["images"].map(imageOf).filter((image): image is KanbanImage => image !== null) : [],
    implementer_agent: textOrNull(value["implementer_agent"]),
    implementer_pane_id: textOrNull(value["implementer_pane_id"]),
    fallback_agent: textOrNull(value["fallback_agent"]),
    auto_continue: value["auto_continue"] === true,
    launch_args: launchArgsOf(value["launch_args"]),
    limit: limitOf(value["limit"]),
    continued: continuedOf(value["continued"]),
  };
}

export class KanbanStore {
  private cards: KanbanCard[] = [];
  private requests: Record<string, KanbanProjectRequest> = Object.create(null);
  private statuses: Record<string, StoredProjectStatus> = Object.create(null);
  private askSeq = 0;
  private taskSeq = { todos: 0, followups: 0 };
  private readonly path: string;
  /** a folder per card under it, holding the card's images */
  private readonly imageRoot: string;
  /** a kanban.json that would not parse is kept as kanban.json.bad by the first write, never written over */
  private damaged = false;

  constructor(stateDir: string, private readonly now: () => number = Date.now) {
    this.path = join(stateDir, "kanban.json");
    this.imageRoot = join(stateDir, "kanban-images");
    let read;
    try { read = readStateDocument(this.path); } catch (error) {
      // an unreadable board is not an empty one: it is kept aside by the first write, never written over
      this.damaged = true;
      console.error(`Cannot read ${this.path} (${(error as NodeJS.ErrnoException).code ?? "error"}); the board starts empty`);
      return;
    }
    if (read.kind === "missing") return;
    const list = read.kind === "json" && isJsonObject(read.value) && Array.isArray(read.value["cards"]) ? read.value["cards"] : null;
    if (list === null) {
      this.damaged = true;
      console.error(`${this.path} is not a board; it starts empty and the next change keeps it as ${this.path}.bad`);
      return;
    }
    if (read.kind === "json" && isJsonObject(read.value) && isJsonObject(read.value["requests"])) {
      for (const [project, request] of Object.entries(read.value["requests"])) {
        if (!isJsonObject(request) || typeof request["summary"] !== "string" || numberOrNull(request["updated_at"]) === null) continue;
        const summary = request["summary"].trim().replace(/[\r\n\u2028\u2029]+/g, " ");
        if (summary && Array.from(summary).length <= MAX_REQUEST_SUMMARY_CHARS) this.requests[project] = { summary, updated_at: request["updated_at"] as number };
      }
      this.trimRequests();
    }
    if (read.kind === "json" && isJsonObject(read.value)) {
      if (askInteger(read.value["ask_seq"])) this.askSeq = read.value["ask_seq"];
      for (const kind of ["todos", "followups"] as const) {
        const seq = read.value[`${taskName(kind)}_seq`];
        if (askInteger(seq)) this.taskSeq[kind] = seq;
      }
      if (isJsonObject(read.value["project_status"])) {
        const seen = new Set<number>();
        const taskSeen = { todos: new Set<number>(), followups: new Set<number>() };
        for (const [project, value] of Object.entries(read.value["project_status"])) {
          // Recover the high-water mark before validation and trimming, including discarded entries.
          if (isJsonObject(value) && Array.isArray(value["asks"])) for (const ask of value["asks"]) {
            if (isJsonObject(ask) && askInteger(ask["id"])) this.askSeq = Math.max(this.askSeq, ask["id"]);
          }
          for (const kind of ["todos", "followups"] as const) {
            if (isJsonObject(value) && Array.isArray(value[kind])) for (const task of value[kind]) {
              if (isJsonObject(task) && askInteger(task["id"])) this.taskSeq[kind] = Math.max(this.taskSeq[kind], task["id"]);
            }
          }
          const status = projectStatusOf(value, project);
          if (!status) continue;
          status.asks = status.asks.filter((ask) => {
            if (seen.has(ask.id)) return false;
            seen.add(ask.id);
            return true;
          });
          status.todos = status.todos.filter((task) => { if (taskSeen.todos.has(task.id)) return false; taskSeen.todos.add(task.id); return true; });
          status.followups = status.followups.filter((task) => { if (taskSeen.followups.has(task.id)) return false; taskSeen.followups.add(task.id); return true; });
          this.statuses[project] = status;
        }
      }
    }
    this.cards = list.map(cardOf).filter((card): card is KanbanCard => card !== null);
  }

  list(): KanbanCard[] { return this.cards; }

  projectRequests(): Record<string, KanbanProjectRequest> { return this.requests; }

  private trimRequests(): void {
    const oldest = Object.keys(this.requests).sort((a, b) => this.requests[a]!.updated_at - this.requests[b]!.updated_at);
    for (const project of oldest.slice(0, Math.max(0, oldest.length - MAX_PROJECT_REQUESTS))) delete this.requests[project];
  }

  setRequest(project: string, summary: string): KanbanProjectRequest | null {
    const request = summary ? { summary, updated_at: this.now() } : null;
    if (request) {
      delete this.requests[project];
      this.requests[project] = request;
    } else delete this.requests[project];
    this.trimRequests();
    this.save();
    return request;
  }

  projectStatus(): Record<string, KanbanProjectStatus> {
    return structuredClone(Object.fromEntries(Object.entries(this.statuses).map(([project, status]) =>
      [project, { ...status, asks: status.asks.map(publicAsk) }])));
  }

  createTodo(project: string, input: { text: unknown; card_id?: unknown }): KanbanTodo {
    return this.createTask(project, "todos", input) as KanbanTodo;
  }
  createFollowup(project: string, input: { text: unknown; date: unknown; card_id?: unknown }): KanbanFollowup {
    return this.createTask(project, "followups", input) as KanbanFollowup;
  }
  private createTask(project: string, kind: TaskKind, input: { text: unknown; date?: unknown; card_id?: unknown }): KanbanTask {
    this.checkAskProject(project);
    const text = taskText(kind, input.text);
    const card = taskCard(kind, input.card_id);
    const due = kind === "followups" ? followupDate(input.date) : null;
    const status = this.statuses[project] ?? { ...emptyProjectStatus(), asks: [] };
    if (status[kind].filter((task) => task.state === "open").length >= taskLimit(kind)) throw new KanbanConflict(`too_many_${kind}`, `A project may have at most ${taskLimit(kind)} open ${kind}`);
    if (this.taskSeq[kind] === Number.MAX_SAFE_INTEGER) throw new KanbanConflict(`${taskName(kind)}_id_exhausted`, `No further ${taskName(kind)} ids are available`);
    const base = { id: ++this.taskSeq[kind], project, text, state: "open" as const, created_at: this.now(), done_at: null, drop_reason: null };
    const task: KanbanTask = kind === "todos" ? { ...base, card_ids: card ? [card] : [] } : { ...base, due_date: due!, card_id: card };
    this.statuses[project] = kind === "todos" ? { ...status, todos: [...status.todos, task as KanbanTodo] } : { ...status, followups: [...status.followups, task as KanbanFollowup] };
    this.save();
    return structuredClone(task);
  }
  finishTask(kind: TaskKind, state: "done" | "dropped", input: { id: unknown; project?: unknown; card_id?: unknown; reason?: unknown }): KanbanTask {
    if (!askInteger(input.id) || input.id === 0) return taskInvalid(kind, "id must be a positive integer");
    const project = taskProject(input.project);
    const card = kind === "todos" && state === "done" ? taskCard(kind, input.card_id) : null;
    const reason = state === "dropped" && input.reason !== undefined && input.reason !== null ? taskText(kind, input.reason, "reason", 300) : null;
    const found = Object.values(this.statuses).flatMap<KanbanTask>((status) => status[kind]).find((task) => task.id === input.id);
    if (!found) throw new KanbanTaskNotFound(kind);
    if (project !== undefined && project !== found.project) throw new KanbanConflict("project_mismatch", "project does not match the record's project");
    if (found.state !== "open" && found.state !== state) throw new KanbanConflict(`${taskName(kind)}_${found.state}`, `The ${taskName(kind)} is already ${found.state}`);
    const task = structuredClone(found);
    let changed = false;
    if (kind === "todos" && card) {
      const todo = task as KanbanTodo;
      if (!todo.card_ids.includes(card)) {
        if (todo.card_ids.length >= 10) throw new KanbanConflict("too_many_card_links", "A todo may link at most 10 cards");
        todo.card_ids.push(card);
        changed = true;
      }
    }
    if (task.state === "open") { task.state = state; task.done_at = this.now(); task.drop_reason = reason; changed = true; }
    if (!changed) return task;
    const status = this.statuses[task.project]!;
    if (kind === "todos") status.todos = trimTasks(status.todos.map((item) => item.id === task.id ? task as KanbanTodo : item), kind);
    else status.followups = trimTasks(status.followups.map((item) => item.id === task.id ? task as KanbanFollowup : item), kind);
    this.save();
    return structuredClone(task);
  }

  getAsk(id: number): KanbanUserAsk | undefined {
    const ask = this.getStoredAsk(id);
    return ask && publicAsk(ask);
  }

  getStoredAsk(id: number): StoredAsk | undefined {
    for (const status of Object.values(this.statuses)) {
      const ask = status.asks.find((ask) => ask.id === id);
      if (ask) return structuredClone(ask);
    }
    return undefined;
  }

  projectAnswers(): KanbanUserAsk[] {
    return structuredClone(Object.values(this.statuses).flatMap(({ asks }) => asks.filter(({ state }) => state === "answered").map(publicAsk)));
  }

  private checkAskProject(project: string): void {
    if (!validAskProject(project)) throw new KanbanAskValidation("invalid_project", "project must be a non-empty name without path separators");
  }

  setStatus(project: string, patch: StatusPatch): KanbanProjectStatus {
    this.checkAskProject(project);
    const normalized = statusPatch(patch);
    const status: StoredProjectStatus = { ...(this.statuses[project] ?? { ...emptyProjectStatus(), asks: [] }), ...normalized, reported_at: this.now() };
    this.statuses[project] = status;
    this.save();
    return structuredClone({ ...status, asks: status.asks.map(publicAsk) });
  }

  createAsk(project: string, input: CreateAskInput): KanbanUserAsk {
    this.checkAskProject(project);
    const normalized = askInput(input, true);
    const status = this.statuses[project] ?? { ...emptyProjectStatus(), asks: [] };
    if (status.asks.filter((ask) => !isClosedAsk(ask)).length >= MAX_OPEN_PROJECT_ASKS) throw new KanbanConflict("too_many_asks", `A project may have at most ${MAX_OPEN_PROJECT_ASKS} open or answered asks`);
    if (this.askSeq === Number.MAX_SAFE_INTEGER) throw new KanbanConflict("ask_id_exhausted", "No further ask ids are available");
    const ask: StoredAsk = { ...normalized, id: ++this.askSeq, project, revision: 0, state: "open", answer: null, created_at: this.now(), resolved_at: null, cancel_reason: null };
    this.statuses[project] = { ...status, asks: trimAsks([...status.asks, ask]) };
    this.save();
    return structuredClone(ask);
  }

  private requireAsk(id: number): StoredAsk {
    if (!askInteger(id) || id === 0) throw new KanbanAskValidation("invalid_ask", "id must be a positive integer");
    const ask = this.getStoredAsk(id);
    if (!ask) throw new KanbanAskNotFound();
    return ask;
  }

  private recordAsk(ask: StoredAsk): KanbanUserAsk {
    const status = this.statuses[ask.project]!;
    this.statuses[ask.project] = { ...status, asks: trimAsks(status.asks.map((item) => item.id === ask.id ? ask : item)) };
    try { this.save(); } catch (error) {
      this.statuses[ask.project] = status;
      throw error;
    }
    return structuredClone(publicAsk(ask));
  }

  /** No await between the revision check and the durable transition. */
  changeRouting(current: KanbanUserAsk, routing: NonNullable<StoredAsk["routing"]>): KanbanUserAsk {
    const ask = this.requireAsk(current.id);
    const resolved = routing.phase === "delivered";
    const canChange = ask.state === "answered" || ask.state === "resolved" && resolved;
    if (!canChange || ask.revision !== current.revision || !ask.routing) throw new KanbanConflict("stale_ask", "The ask has changed");
    return this.recordAsk({ ...ask, routing, revision: ask.revision + 1, ...(resolved ? { state: "resolved", resolved_at: ask.resolved_at ?? this.now() } : {}) });
  }

  resolveAsk(id: number, answerText?: string): KanbanUserAsk {
    const ask = this.requireAsk(id);
    const text = answerText === undefined ? undefined : askText(answerText, "answer text");
    if (ask.state === "resolved") return publicAsk(ask);
    if (ask.state === "cancelled") throw new KanbanConflict("ask_cancelled", "The ask has been cancelled");
    if (ask.route === "card" && ask.routing && ask.routing.phase !== "fallback_accepted" && ask.routing.phase !== "fallback_started") throw new KanbanConflict("routing_active", "Use the card delivery route");
    const at = this.now();
    return this.recordAsk({ ...ask, state: "resolved", revision: ask.revision + 1, resolved_at: at,
      answer: ask.state === "open" && text !== undefined ? { text, option: null, at, request_id: null, source: "kd" } : ask.answer });
  }

  cancelAsk(id: number, reason?: string): KanbanUserAsk {
    const ask = this.requireAsk(id);
    const normalized = reason === undefined ? null : askText(reason, "cancel reason");
    if (ask.state === "cancelled") return publicAsk(ask);
    if (ask.routing && ask.routing.phase !== "pending") throw new KanbanConflict("routing_active", "The answer is already being routed");
    if (ask.state === "resolved") throw new KanbanConflict("ask_resolved", "The ask has been resolved");
    return this.recordAsk({ ...ask, state: "cancelled", revision: ask.revision + 1, resolved_at: this.now(), cancel_reason: normalized });
  }

  /** Records the answer before native delivery. */
  answerAsk(id: number, revision: number, answer: KanbanUserAskAnswer, routing?: NonNullable<StoredAsk["routing"]>): KanbanUserAsk {
    const ask = this.requireAsk(id);
    if (!askInteger(revision)) throw new KanbanAskValidation("invalid_ask", "revision must be a non-negative integer");
    const normalized = askAnswer(answer, ask.options);
    if (normalized.source !== "ui") throw new KanbanAskValidation("invalid_ask", "UI answers must have source ui");
    if (ask.answer?.request_id === normalized.request_id) return publicAsk(ask);
    if (ask.state !== "open" || ask.revision !== revision) throw new KanbanConflict("stale_ask", "The ask has changed");
    return this.recordAsk({ ...ask, state: "answered", revision: ask.revision + 1, answer: normalized,
      ...(ask.route === "card" ? { routing: { phase: "pending", fallback_at: normalized.at + ask.fallback_ms! } } : routing ? { routing } : {}) });
  }

  private queue: Promise<unknown> = Promise.resolve();

  /** one start, close or sweep at a time: two of them on the same worktree would race on git and herdr */
  exclusive<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  get(id: string): KanbanCard | undefined { return this.cards.find((card) => card.id === id); }

  private readonly listeners = new Set<() => void>();

  /** told after each saved change: a card, its column or approval, its images, a project request (GET /api/events) */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private save(): void {
    writeStateDocument(this.path, `${JSON.stringify({ cards: this.cards, requests: this.requests, project_status: this.statuses, ask_seq: this.askSeq, todo_seq: this.taskSeq.todos, followup_seq: this.taskSeq.followups }, null, 2)}\n`, this.damaged);
    this.damaged = false;
    // an observer's fault never fails a saved change
    for (const listener of this.listeners) try { listener(); } catch (error) { console.error("kanban change listener:", error); }
  }

  add(title: string, note: string, sourceWorkspaceId: string | null, origin: string | null = null): KanbanCard {
    const at = this.now();
    const card: KanbanCard = {
      id: randomUUID(), title, note, origin, awaiting_approval: false, approval_prompt: null, approval_revision: 0, approval_decision: null, started_at: null, column: "parking", created_at: at, updated_at: at, source_workspace_id: sourceWorkspaceId,
      repo_root: null, base_branch: null, branch: null, worktree_path: null, workspace_id: null, pane_id: null, agent: null, closed_at: null, merge_commit: null,
      branch_head: null, closed_outside: false, images: [],
      implementer_agent: null, implementer_pane_id: null, fallback_agent: null, auto_continue: false, launch_args: {}, limit: null, continued: null,
    };
    this.cards = [...this.cards, card];
    this.save();
    return card;
  }

  change(id: string, patch: Partial<Omit<KanbanCard, "id" | "created_at">>): KanbanCard {
    const card = this.get(id);
    if (!card) throw new KanbanConflict("card_not_found", "no card with that id");
    const changed = (patch.awaiting_approval !== undefined && patch.awaiting_approval !== card.awaiting_approval)
      || (patch.approval_prompt !== undefined && patch.approval_prompt !== card.approval_prompt);
    const next = { ...card, ...patch, approval_revision: card.approval_revision + (changed ? 1 : 0), updated_at: this.now() };
    this.cards = this.cards.map((item) => (item.id === id ? next : item));
    this.save();
    return next;
  }

  remove(id: string): void {
    this.cards = this.cards.filter((card) => card.id !== id);
    this.save();
    rmSync(this.imageFolder(id), { recursive: true, force: true });
  }

  private imageFolder(id: string): string { return join(this.imageRoot, id); }

  /** Where a card's image is, or null when the card has no image of that name. */
  imagePath(id: string, name: string): string | null {
    return this.get(id)?.images.some((image) => image.name === name) ? join(this.imageFolder(id), name) : null;
  }

  /** Stores one image for a card, named after the type its bytes show; a PasteImageError when they show none. */
  addImage(id: string, dataBase64: string): KanbanCard {
    const card = this.get(id);
    if (!card) throw new KanbanConflict("card_not_found", "no card with that id");
    if (card.images.length >= MAX_CARD_IMAGES) throw new KanbanConflict("too_many_images", `a card holds at most ${MAX_CARD_IMAGES} images`);
    // the encoded length first, so an oversized body is never decoded
    if (dataBase64.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) throw new PasteImageError("image_too_large", `file exceeds ${MAX_IMAGE_BYTES} bytes`, 413);
    const data = Buffer.from(dataBase64, "base64");
    if (data.byteLength === 0) throw new PasteImageError("empty_image", "file is empty", 400);
    if (data.byteLength > MAX_IMAGE_BYTES) throw new PasteImageError("image_too_large", `file exceeds ${MAX_IMAGE_BYTES} bytes`, 413);
    const type = imageType(data);
    const extension = type === null ? undefined : IMAGE_EXTENSIONS[type];
    if (type === null || extension === undefined) throw new PasteImageError("invalid_image", "file is not a PNG, JPEG, GIF or WebP image", 400);
    const name = `image-${randomUUID()}.${extension}`;
    mkdirSync(this.imageFolder(id), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.imageFolder(id), name), data, { mode: 0o600 });
    return this.change(id, { images: [...card.images, { name, content_type: type, size: data.byteLength }] });
  }

  removeImage(id: string, name: string): KanbanCard {
    const card = this.get(id);
    if (!card) throw new KanbanConflict("card_not_found", "no card with that id");
    if (!card.images.some((image) => image.name === name)) throw new KanbanConflict("image_not_found", "the card has no image of that name");
    rmSync(join(this.imageFolder(id), name), { force: true });
    return this.change(id, { images: card.images.filter((image) => image.name !== name) });
  }

  /**
   * Copies a card's images into the `.ovis/` folder of its worktree, the one a pasted image goes to (it
   * ignores itself in git, so close's `git add -A` leaves them out), and returns their paths there.
   */
  copyImagesTo(id: string, worktreePath: string): string[] {
    const card = this.get(id);
    if (!card || card.images.length === 0) return [];
    const directory = preparePasteDirectory(worktreePath);
    return card.images.flatMap((image) => {
      const target = join(directory, `kanban-${image.name}`);
      try {
        copyFileSync(join(this.imageFolder(id), image.name), target);
        return [target];
      } catch (error) {
        console.error(`kanban: cannot copy ${image.name} into the worktree (${(error as NodeJS.ErrnoException).code ?? "error"})`);
        return [];
      }
    });
  }
}

/** What git answered: its exit code (null when it was killed at the deadline) and both outputs. */
export interface GitResult { code: number | null; stdout: string; stderr: string }

const GIT_DEADLINE_MS = 60_000;

function gitEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    // a repository the server itself was started inside is not the one asked about
    if (value === undefined || name === "GIT_DIR" || name === "GIT_WORK_TREE" || name === "GIT_INDEX_FILE" || name === "GIT_COMMON_DIR") continue;
    env[name] = value;
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", LC_ALL: "C" };
}

/** One git process in `cwd`, its arguments passed as they are (no shell). */
export async function runGit(cwd: string, args: string[]): Promise<GitResult> {
  const proc = Bun.spawn(["git", "--no-pager", "-C", cwd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: gitEnvironment() });
  let killed = false;
  const timer = setTimeout(() => { killed = true; proc.kill("SIGKILL"); }, GIT_DEADLINE_MS);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code: killed ? null : code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/** git's last line of complaint, for a refusal's message */
const said = (result: GitResult): string => (result.stderr.trim() || result.stdout.trim()).split("\n").slice(-3).join(" ") || `git exited with ${result.code ?? "a timeout"}`;

export interface KanbanDeps {
  git: (cwd: string, args: string[]) => Promise<GitResult>;
  worktreeCreate: typeof worktreeCreate;
  worktreeList: typeof worktreeList;
  worktreeRemove: typeof worktreeRemove;
  paneProcessInfo?: typeof paneProcessInfo;
  /** the session as pages see it: a pane at rest while its turn's subagents run says `background_wait` */
  sessionSnapshot: () => Promise<Pick<SessionSnapshot, "workspaces"> & Partial<Pick<SessionSnapshot, "panes">>>;
  agentLaunch: (paneId: string, agent: AgentPayload, launched: (pid: number) => void) => ReturnType<typeof agentLaunch>;
  queueFirstMessage: (paneId: string, text: string, kind: string, requester: string | null, launchedPid: number | null) => Promise<PendingMessage>;
  /** tell every page that workspaces changed (a worktree went) */
  sessionChanged: () => void;
  paneSplit: (paneId: string, direction: SplitPaneDirection) => Promise<{ pane_id: string }>;
  /** herdr's agent.prompt: refused while the agent asks something or is not up */
  agentPrompt: (paneId: string, text: string) => Promise<void>;
  paneSendKeys: (paneId: string, keys: string[]) => Promise<void>;
  /** the last lines of a pane's terminal, as text */
  paneTail: (paneId: string) => Promise<string>;
  /** the plan limits of the CLIs this PC is signed in to (server/usage.ts) */
  usageReport: (refresh: boolean) => Promise<UsageReport>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export interface StartRequest {
  sourceWorkspaceId: string;
  branch: string;
  agent?: AgentPayload;
  firstMessage?: string;
  requester: string | null;
  /** an agent started beside the lead to implement on its instructions (no prompt of its own) */
  implementer?: AgentPayload;
  /** the agent a stopped agent's work goes to (its launch only: no prompt) */
  fallback?: AgentPayload;
  autoContinue?: boolean;
}

/** The card's branch must be one git takes as a new branch name. */
async function checkBranch(deps: KanbanDeps, cwd: string, branch: string): Promise<void> {
  const checked = await deps.git(cwd, ["check-ref-format", "--branch", branch]);
  if (checked.code !== 0) throw new KanbanConflict("invalid_branch", `${branch} is not a branch name git takes`);
  const exists = await deps.git(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (exists.code === 0) throw new KanbanConflict("branch_exists", `the branch ${branch} already exists`);
}

/** An agent whose prompt rides in its arguments (`-- <prompt>`, last) with `text` (the images' mentions, the lead's instructions) after that prompt. */
function withMentions(agent: AgentPayload, text: string): AgentPayload {
  const args = Array.isArray(agent.args) ? agent.args as string[] : [];
  if (text === "" || args.length < 2 || args[args.length - 2] !== "--") return agent;
  return { ...agent, args: [...args.slice(0, -1), `${args[args.length - 1]}\n\n${text}`] };
}

/** An agent's launch arguments without the prompt riding in them: what the board starts that kind with later. */
function launchArgsWithoutPrompt(agent: AgentPayload): string[] {
  const args = Array.isArray(agent.args) ? agent.args as string[] : [];
  const end = args.indexOf("--");
  return end === -1 ? [...args] : args.slice(0, end);
}

/** The launch arguments of each kind the card starts or may start later, the lead's first. */
function launchArgsByKind(request: StartRequest): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const agent of [request.fallback, request.implementer, request.agent]) {
    if (agent && typeof agent.kind === "string") out[agent.kind] = launchArgsWithoutPrompt(agent);
  }
  return out;
}

/** A parked card becomes a worktree of its project on a new branch, with the agent started there and the card as its first message. */
export async function startCard(store: KanbanStore, deps: KanbanDeps, id: string, request: StartRequest): Promise<KanbanStarted> {
  const card = store.get(id);
  if (!card) throw new KanbanConflict("card_not_found", "no card with that id");
  if (card.column !== "parking") throw new KanbanConflict("card_started", "this card has already been started");
  // herdr starts a worktree only from the workspace on the repository's main checkout
  const listing = await deps.worktreeList(request.sourceWorkspaceId);
  const sourceWorkspace = listing.source.source_workspace_id ?? request.sourceWorkspaceId;
  const repoRoot = listing.source.source_checkout_path || listing.source.repo_root;
  const head = await deps.git(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const base = head.stdout.trim();
  if (head.code !== 0 || base === "") throw new KanbanConflict("detached_head", "the project's checkout is on no branch: check one out before starting");
  await checkBranch(deps, repoRoot, request.branch);
  const opened = await deps.worktreeCreate({ workspaceId: sourceWorkspace, branch: request.branch, base, label: card.title.slice(0, MAX_LABEL_CHARS) });
  const startHead = await deps.git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${opened.worktree.branch ?? request.branch}`]);
  // kept before the agent starts: the worktree is there whatever the agent does
  let started = store.change(id, {
    started_at: deps.now(),
    branch_head: startHead.code === 0 ? startHead.stdout.trim() : null,
    column: "active", source_workspace_id: sourceWorkspace, repo_root: repoRoot, base_branch: base, branch: opened.worktree.branch ?? request.branch,
    worktree_path: opened.worktree.path, workspace_id: opened.workspace.workspace_id, pane_id: opened.root_pane.pane_id, agent: null,
  });
  deps.sessionChanged();
  const mentions = store.copyImagesTo(id, opened.worktree.path).map((path) => `@${path}`).join(" ");
  if (!request.agent) return { card: started, agent_started: false };
  const autoContinue = request.autoContinue === true;
  started = store.change(id, {
    auto_continue: autoContinue, launch_args: launchArgsByKind(request),
    fallback_agent: typeof request.fallback?.kind === "string" ? request.fallback.kind : null,
  });
  // the implementer first, beside the lead's pane: the lead is told which pane it is in
  let implementerError: { code: string; message: string } | undefined;
  let implementer: { agent: string; pane_id: string } | null = null;
  if (request.implementer) {
    try {
      const split = await deps.paneSplit(opened.root_pane.pane_id, "right");
      deps.sessionChanged();
      const launchedImplementer = await deps.agentLaunch(split.pane_id, request.implementer, () => undefined);
      if (launchedImplementer.agent_started) {
        implementer = { agent: request.implementer.kind as string, pane_id: split.pane_id };
        started = store.change(id, { implementer_agent: implementer.agent, implementer_pane_id: implementer.pane_id });
      } else implementerError = launchedImplementer.error;
    } catch (error) {
      implementerError = { code: "implementer_not_started", message: error instanceof Error ? error.message : String(error) };
    }
  }
  const extra = implementerError ? { implementer_error: implementerError } : {};
  const instructions = leadInstructions({ implementer, autoContinue });
  const after = [mentions, instructions].filter((part) => part !== "").join("\n\n");
  const agent = withMentions(request.agent, after);
  let launchedPid: number | null = null;
  const launched = await deps.agentLaunch(opened.root_pane.pane_id, agent, (pid) => { launchedPid = pid; });
  if (!launched.agent_started) return { card: started, agent_started: false, error: launched.error, ...extra };
  started = store.change(id, { agent: request.agent.kind as string });
  if (request.firstMessage === undefined) return { card: started, agent_started: true, ...extra };
  const text = after === "" ? request.firstMessage : `${request.firstMessage}\n\n${after}`;
  const firstMessage = await deps.queueFirstMessage(opened.root_pane.pane_id, text, request.agent.kind as string, request.requester, launchedPid)
    .then((message) => ({ id: message.id }), (error: unknown) => ({ error: {
      code: typeof (error as { code?: unknown } | null)?.code === "string" ? (error as { code: string }).code : "first_message_not_queued",
      message: error instanceof Error ? error.message : String(error),
    } }));
  return { card: started, agent_started: true, first_message: firstMessage, ...extra };
}

/**
 * Whether the card's agents are still at it: its workspace or a pane of the lead or the implementer
 * working, or at rest while subagents or background commands its turn started still run
 * (server/background-wait.ts), which herdr reads as done.
 */
export function agentBusy(card: KanbanCard, snapshot: Awaited<ReturnType<KanbanDeps["sessionSnapshot"]>>): boolean {
  const workspace = card.workspace_id ? snapshot.workspaces.find((item) => item.workspace_id === card.workspace_id) : undefined;
  const panes = [card.pane_id, card.implementer_pane_id].map((id) => id ? snapshot.panes?.find((item) => item.pane_id === id) : undefined);
  return workspace?.agent_status === "working" || panes.some((pane) => pane?.agent_status === "working" || pane?.background_wait === true);
}

/**
 * Removes a card's worktree with git, for when its workspace is gone. git refuses any worktree whose
 * submodules were checked out, clean or not, so that one alone is forced, and only once its status,
 * submodules' changes and untracked files included, shows nothing to lose.
 */
async function removeWorktree(deps: KanbanDeps, repoRoot: string, worktreePath: string): Promise<GitResult> {
  const removed = await deps.git(repoRoot, ["worktree", "remove", worktreePath]);
  if (removed.code === 0 || !/containing submodules/.test(removed.stderr)) return removed;
  const status = await deps.git(worktreePath, ["status", "--porcelain", "--ignore-submodules=none"]);
  if (status.code !== 0) return status;
  if (status.stdout.trim() !== "") return { ...removed, stderr: `the worktree has changes git would lose: ${status.stdout.trim().split("\n").slice(0, 3).join(", ")}` };
  return deps.git(repoRoot, ["worktree", "remove", "--force", worktreePath]);
}

/** The commit message for a card's leftover changes: its title on one line. */
const commitMessage = (card: KanbanCard): string => card.title.replace(/\s+/g, " ").trim() || card.branch || "kanban card";

/**
 * Closes a started card: its worktree's changes committed, its branch merged into the base branch in
 * the project's checkout, the worktree removed through herdr and the branch deleted (`-d`: only once
 * merged). Refused while the agent works, while the project's checkout is on another branch or has
 * uncommitted changes, and when the merge does not go cleanly (it is aborted).
 */
export async function closeCard(store: KanbanStore, deps: KanbanDeps, id: string): Promise<KanbanCard> {
  const card = store.get(id);
  if (!card) throw new KanbanConflict("card_not_found", "no card with that id");
  if (card.column !== "active" && card.column !== "done") throw new KanbanConflict("card_not_started", "only a started card can be closed");
  const { repo_root: repoRoot, base_branch: base, branch, worktree_path: worktreePath } = card;
  if (!repoRoot || !base || !branch || !worktreePath) throw new KanbanConflict("card_not_started", "this card has no worktree to close");

  const snapshot = await deps.sessionSnapshot();
  if (agentBusy(card, snapshot)) throw new KanbanConflict("agent_working", "the agent is still working in this worktree");
  const workspace = card.workspace_id ? snapshot.workspaces.find((item) => item.workspace_id === card.workspace_id) : undefined;

  const branchExists = (await deps.git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
  const checkoutThere = existsSync(worktreePath);

  // 1. what the agent left uncommitted in the worktree
  if (checkoutThere) {
    const status = await deps.git(worktreePath, ["status", "--porcelain"]);
    if (status.code !== 0) throw new KanbanConflict("git_failed", said(status));
    if (status.stdout.trim() !== "") {
      const added = await deps.git(worktreePath, ["add", "-A"]);
      if (added.code !== 0) throw new KanbanConflict("commit_failed", said(added));
      const committed = await deps.git(worktreePath, ["commit", "-m", commitMessage(card)]);
      if (committed.code !== 0) throw new KanbanConflict("commit_failed", said(committed));
    }
  }

  // 2. the branch into the base, in the project's own checkout
  if (branchExists) {
    const merged = await deps.git(repoRoot, ["merge-base", "--is-ancestor", `refs/heads/${branch}`, `refs/heads/${base}`]);
    if (merged.code !== 0) {
      const head = await deps.git(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
      if (head.stdout.trim() !== base) throw new KanbanConflict("base_not_checked_out", `the project's checkout is not on ${base}: check it out there, then close again`);
      const dirty = await deps.git(repoRoot, ["status", "--porcelain", "--untracked-files=no"]);
      if (dirty.code !== 0) throw new KanbanConflict("git_failed", said(dirty));
      if (dirty.stdout.trim() !== "") throw new KanbanConflict("checkout_dirty", `the project's checkout has uncommitted changes: commit or stash them, then close again`);
      const merge = await deps.git(repoRoot, ["merge", "--no-edit", branch]);
      if (merge.code !== 0) {
        await deps.git(repoRoot, ["merge", "--abort"]);
        throw new KanbanConflict("merge_failed", `${branch} did not merge cleanly into ${base}, so the merge was undone: ${said(merge)}`);
      }
    }
  }

  // 3. the checkout, through herdr when its workspace is open, so the workspace leaves with it
  if (workspace) {
    await deps.worktreeRemove(workspace.workspace_id, false);
    deps.sessionChanged();
  } else if (checkoutThere) {
    const removed = await removeWorktree(deps, repoRoot, worktreePath);
    if (removed.code !== 0) throw new KanbanConflict("worktree_remove_failed", said(removed));
  }

  // 4. the branch, now that the base holds it
  if (branchExists) {
    const deleted = await deps.git(repoRoot, ["branch", "-d", branch]);
    if (deleted.code !== 0) throw new KanbanConflict("branch_delete_failed", said(deleted));
  }

  const head = await deps.git(repoRoot, ["rev-parse", `refs/heads/${base}`]);
  return store.change(id, { column: "closed", awaiting_approval: false, approval_prompt: null, closed_at: Date.now(), merge_commit: head.code === 0 ? head.stdout.trim() : null, workspace_id: null, pane_id: null, implementer_pane_id: null, limit: null });
}

/**
 * Started cards whose work was merged and whose branch was deleted outside the board (by the agent in
 * its worktree, say) are closed as the close action would leave them: the worktree removed (through
 * herdr while its workspace is open, never forced) and the card in closed. A card is closed only when
 * its branch is gone and the commit it last stood on is in the base branch: the worktree's HEAD while
 * the worktree is there, else the branch tip last seen here. A worktree with uncommitted changes or an
 * agent at work is left for the next sweep. Branches still there have their tip noted for that check.
 * Returns whether any card changed.
 */
export async function sweepCards(store: KanbanStore, deps: KanbanDeps): Promise<boolean> {
  const started = store.list().filter((card) => card.column === "active" || card.column === "done");
  if (started.length === 0) return false;
  let snapshot: Awaited<ReturnType<KanbanDeps["sessionSnapshot"]>> | null = null;
  let changed = false;
  for (const card of started) {
    const { repo_root: repoRoot, base_branch: base, branch, worktree_path: worktreePath } = card;
    if (!repoRoot || !base || !branch || !worktreePath || !existsSync(repoRoot)) continue;
    try {
      const tip = await deps.git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
      if (tip.code === 0) {
        const at = tip.stdout.trim();
        if (at !== "" && at !== card.branch_head) { store.change(card.id, { branch_head: at }); changed = true; }
        continue;
      }
      const checkoutThere = existsSync(worktreePath);
      let last = card.branch_head;
      if (checkoutThere) {
        const status = await deps.git(worktreePath, ["status", "--porcelain"]);
        if (status.code !== 0 || status.stdout.trim() !== "") continue;
        const head = await deps.git(worktreePath, ["rev-parse", "--verify", "--quiet", "HEAD"]);
        if (head.code !== 0) continue;
        last = head.stdout.trim();
      }
      if (!last) continue;
      if ((await deps.git(repoRoot, ["merge-base", "--is-ancestor", last, `refs/heads/${base}`])).code !== 0) continue;
      snapshot ??= await deps.sessionSnapshot();
      if (agentBusy(card, snapshot)) continue;
      const workspace = card.workspace_id ? snapshot.workspaces.find((item) => item.workspace_id === card.workspace_id) : undefined;
      if (workspace) {
        await deps.worktreeRemove(workspace.workspace_id, false);
        deps.sessionChanged();
      } else if (checkoutThere) {
        const removed = await removeWorktree(deps, repoRoot, worktreePath);
        if (removed.code !== 0) { console.error(`kanban: cannot remove the worktree of ${branch}: ${said(removed)}`); continue; }
      }
      const baseHead = await deps.git(repoRoot, ["rev-parse", `refs/heads/${base}`]);
      store.change(card.id, { column: "closed", awaiting_approval: false, approval_prompt: null, closed_at: Date.now(), closed_outside: true, merge_commit: baseHead.code === 0 ? baseHead.stdout.trim() : null, workspace_id: null, pane_id: null, implementer_pane_id: null, limit: null });
      changed = true;
    } catch (error) {
      console.error(`kanban: cannot check ${branch}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return changed;
}

/** A card's title and note from a request, checked; a Response when they are not right. */
function cardText(payload: Record<string, unknown>, required: boolean): { title?: string; note?: string } | Response {
  const out: { title?: string; note?: string } = {};
  if (payload["title"] !== undefined || required) {
    const title = typeof payload["title"] === "string" ? payload["title"].trim() : "";
    if (title === "" || title.length > MAX_CARD_TITLE_CHARS) return badRequest("invalid_title", `title must contain text and be at most ${MAX_CARD_TITLE_CHARS} characters`);
    out.title = title;
  }
  if (payload["note"] !== undefined) {
    if (typeof payload["note"] !== "string" || payload["note"].length > MAX_CARD_NOTE_CHARS) return badRequest("invalid_note", `note must be a string of at most ${MAX_CARD_NOTE_CHARS} characters`);
    out.note = payload["note"].trim();
  }
  return out;
}

const workspaceIdOf = (value: unknown): string | null | Response => {
  if (value === undefined || value === null || value === "") return null;
  return typeof value === "string" ? value : badRequest("invalid_workspace_id", "source_workspace_id must be a string");
};

/** How the board's errors answer: a refused step is a 409 with its code, herdr's and the rest as every route answers them. */
const kanbanError = (error: unknown): Response => {
  if (error instanceof KanbanAskValidation) return badRequest(error.code, error.message);
  if (error instanceof KanbanAskNotFound || error instanceof KanbanTaskNotFound) return jsonResponse({ error: { code: error.code, message: error.message } }, 404);
  return error instanceof KanbanConflict ? conflictResponse(error.code, error.message) : errorResponse(error);
};

/** The board's routes, or null when the path is not one. */
export async function handleKanbanRequest(request: Request, pathname: string, store: KanbanStore, deps: KanbanDeps, bunServer: { timeout: (request: Request, seconds: number) => void }, options: KanbanApprovalOptions = {}): Promise<Response | null> {
  if (pathname !== "/api/kanban" && !pathname.startsWith("/api/kanban/")) return null;
  setRequestRoute(pathname);
  if (pathname === "/api/kanban/asks/pending") {
    if (request.method !== "GET") return badRequest("method_not_allowed", "use GET");
    return jsonResponse({ asks: pendingCardAnswers(store, deps.now()) }, 200, { "cache-control": "no-store" });
  }
  if (pathname === "/api/kanban/dashboard") {
    if (request.method !== "GET") return badRequest("method_not_allowed", "use GET");
    try { return jsonResponse(await kanbanDashboard(store.list(), deps, { ...options, requests: store.projectRequests(), project_status: store.projectStatus() })); } catch (error) { return errorResponse(error); }
  }
  if (pathname === "/api/kanban/project-status") {
    if (request.method !== "GET") return badRequest("method_not_allowed", "use GET");
    try {
      const { snapshot, config } = await dashboardContext(deps, options);
      const statuses = store.projectStatus();
      const checks = kanbanChecks(store.list(), statuses, snapshot.workspaces, config, deps.now());
      const project_status = Object.fromEntries(Object.entries(statuses).map(([key, status]) => [key, { ...status, flags: checks.byStatus.get(key)?.flags ?? [] }]));
      return jsonResponse({ project_status, check: checks.check, attention: kanbanAttention(store.list(), statuses, snapshot.workspaces, config) });
    } catch (error) { return kanbanError(error); }
  }
  const projectRoute = /^\/api\/kanban\/projects\/([^/]+)\/(asks|status|todos|followups)$/.exec(pathname);
  if (projectRoute) {
    const method = projectRoute[2] === "status" ? "PUT" : "POST";
    if (request.method !== method) return badRequest("method_not_allowed", `use ${method}`);
    try {
      const project = askProject(projectRoute[1]!);
      const payload = await readJsonObject<Record<string, unknown>>(request);
      if (payload instanceof Response) return payload;
      if (projectRoute[2] === "todos") return jsonResponse({ todo: store.createTodo(project, { text: payload["text"], card_id: payload["card_id"] }) }, 201);
      if (projectRoute[2] === "followups") return jsonResponse({ followup: store.createFollowup(project, { text: payload["text"], date: payload["date"], card_id: payload["card_id"] }) }, 201);
      if (projectRoute[2] === "asks") return jsonResponse({ ask: store.createAsk(project, askInput(payload, true)) }, 201);
      return jsonResponse({ project, status: store.setStatus(project, statusPatch(payload)) });
    } catch (error) { return kanbanError(error); }
  }
  const requestRoute = /^\/api\/kanban\/projects\/([^/]+)\/request$/.exec(pathname);
  if (requestRoute) {
    if (request.method !== "PUT") return badRequest("method_not_allowed", "use PUT");
    let project: string;
    try { project = askProject(requestRoute[1]!); } catch (error) { return kanbanError(error); }
    const payload = await readJsonObject<Record<string, unknown>>(request);
    if (payload instanceof Response) return payload;
    if (typeof payload["summary"] !== "string") return badRequest("invalid_summary", "summary must be a string");
    const summary = payload["summary"].trim().replace(/[\r\n\u2028\u2029]+/g, " ");
    if (Array.from(summary).length > MAX_REQUEST_SUMMARY_CHARS) return badRequest("invalid_summary", `summary must be at most ${MAX_REQUEST_SUMMARY_CHARS} characters`);
    try { return jsonResponse({ project, request: store.setRequest(project, summary) }); } catch (error) { return kanbanError(error); }
  }
  if (pathname === "/api/kanban/image" && request.method === "GET") {
    const query = new URL(request.url).searchParams;
    const card = store.get(query.get("id") ?? "");
    const name = query.get("name") ?? "";
    const path = card ? store.imagePath(card.id, name) : null;
    const image = card?.images.find((item) => item.name === name);
    if (!path || !image) return jsonResponse({ error: { code: "image_not_found", message: "no such image" } }, 404);
    let data: Buffer;
    try { data = readFileSync(path); } catch { return jsonResponse({ error: { code: "image_not_found", message: "no such image" } }, 404); }
    // a name is never reused for other bytes
    return new Response(new Uint8Array(data), { headers: { "content-type": image.content_type, "x-content-type-options": "nosniff", "cache-control": "private, max-age=31536000, immutable" } });
  }
  if (pathname === "/api/kanban/image") {
    if (request.method !== "POST") return badRequest("method_not_allowed", "use POST");
    let payload: unknown;
    try { payload = JSON.parse(await readImageBody(request)); } catch (error) {
      if (error instanceof PasteImageError) return jsonResponse({ error: { code: error.code, message: error.message } }, error.status);
      return badRequest("invalid_json", "request body must be JSON");
    }
    if (!isJsonObject(payload) || typeof payload["id"] !== "string" || typeof payload["data_base64"] !== "string") return badRequest("invalid_image", "id and data_base64 are required strings");
    const card = store.get(payload["id"]);
    if (!card) return jsonResponse({ error: { code: "card_not_found", message: "no card with that id" } }, 404);
    if (card.column !== "parking") return conflictResponse("card_started", "images are added to a parked card only");
    try {
      return jsonResponse({ card: store.addImage(card.id, payload["data_base64"]) }, 201);
    } catch (error) {
      if (error instanceof PasteImageError) return jsonResponse({ error: { code: error.code, message: error.message } }, error.status);
      return kanbanError(error);
    }
  }
  if (pathname === "/api/kanban") {
    if (request.method !== "GET") return badRequest("method_not_allowed", "use GET");
    // what was merged and deleted outside the board shows closed on the next read
    await store.exclusive(() => sweepCards(store, deps));
    return jsonResponse({ cards: store.list() });
  }
  if (request.method !== "POST") return badRequest("method_not_allowed", "use POST");
  if (pathname === "/api/kanban/asks/attachment") {
    try { return await kanbanAskAttachment(request, store, options); } catch (error) { return kanbanError(error); }
  }
  const payload = await readJsonObject<Record<string, unknown>>(request);
  if (payload instanceof Response) return payload;

  const taskRoute = /^\/api\/kanban\/(todos|followups)\/(done|drop)$/.exec(pathname);
  if (taskRoute) {
    const kind = taskRoute[1] as TaskKind;
    try { return jsonResponse({ [taskName(kind)]: store.finishTask(kind, taskRoute[2] === "done" ? "done" : "dropped", { id: payload["id"], project: payload["project"], card_id: payload["card_id"], reason: payload["reason"] }) }); }
    catch (error) { return kanbanError(error); }
  }
  const action = /^\/api\/kanban\/asks\/(claim|release|start|delivered|no-lead|fallback-retry)$/.exec(pathname);
  if (action) {
    try { return await cardAnswerAction(store, deps.now(), action[1]!, payload, options); } catch (error) { return kanbanError(error); }
  }
  if (pathname === "/api/kanban/asks/answer") return kanbanAskAnswer(payload, store, deps, options);
  if (pathname === "/api/kanban/asks/resolve" || pathname === "/api/kanban/asks/cancel") {
    try {
      const id = payload["id"];
      if (!askInteger(id) || id === 0) throw new KanbanAskValidation("invalid_ask", "id must be a positive integer");
      const field = pathname.endsWith("/resolve") ? "answer_text" : "reason";
      const text = payload[field] === undefined ? undefined : askText(payload[field], field);
      return jsonResponse({ ask: field === "answer_text" ? store.resolveAsk(id, text) : store.cancelAsk(id, text) });
    } catch (error) { return kanbanError(error); }
  }

  if (pathname === "/api/kanban/approval") return kanbanApproval(payload, store, deps, options);

  if (pathname === "/api/kanban/cards") {
    const text = cardText(payload, true);
    if (text instanceof Response) return text;
    const source = workspaceIdOf(payload["source_workspace_id"]);
    if (source instanceof Response) return source;
    const rawOrigin = payload["origin"];
    if (rawOrigin !== undefined && rawOrigin !== null && typeof rawOrigin !== "string") return badRequest("invalid_origin", "origin must be a string");
    const origin = typeof rawOrigin === "string" ? rawOrigin.trim() : "";
    if ((rawOrigin !== undefined && rawOrigin !== null && rawOrigin !== "" && origin === "") || origin.length > MAX_CARD_ORIGIN_CHARS || (origin !== "" && !/^[A-Za-z0-9._:-]+$/.test(origin))) return badRequest("invalid_origin", "origin must contain at most 64 letters, digits, dots, underscores, colons or hyphens");
    return jsonResponse({ card: store.add(text.title as string, text.note ?? "", source, origin || null) }, 201);
  }

  const id = payload["id"];
  if (typeof id !== "string" || id === "") return badRequest("missing_id", "id is required");
  const card = store.get(id);
  if (!card) return jsonResponse({ error: { code: "card_not_found", message: "no card with that id" } }, 404);

  try {
    if (pathname === "/api/kanban/update") {
      const text = cardText(payload, false);
      if (text instanceof Response) return text;
      const patch: Partial<KanbanCard> = { ...text };
      if (payload["awaiting_approval"] !== undefined || payload["approval_prompt"] !== undefined) {
        if (card.column === "closed") return conflictResponse("card_closed", "a closed card cannot await approval");
        if (payload["awaiting_approval"] !== undefined && typeof payload["awaiting_approval"] !== "boolean") return badRequest("invalid_awaiting_approval", "awaiting_approval must be a boolean");
        const prompt = payload["approval_prompt"];
        if (prompt !== undefined && prompt !== null && typeof prompt !== "string") return badRequest("invalid_approval_prompt", "approval_prompt must be a string or null");
        const trimmed = typeof prompt === "string" ? prompt.trim() : null;
        if (trimmed && Array.from(trimmed).length > MAX_APPROVAL_PROMPT_CHARS) return badRequest("invalid_approval_prompt", `approval_prompt must be at most ${MAX_APPROVAL_PROMPT_CHARS} characters`);
        if (typeof payload["awaiting_approval"] === "boolean") patch.awaiting_approval = payload["awaiting_approval"];
        if (prompt !== undefined) patch.approval_prompt = trimmed || null;
        if (patch.awaiting_approval === false) patch.approval_prompt = null;
      }
      if (payload["source_workspace_id"] !== undefined) {
        if (card.column !== "parking") return conflictResponse("card_started", "a started card keeps its project");
        const source = workspaceIdOf(payload["source_workspace_id"]);
        if (source instanceof Response) return source;
        patch.source_workspace_id = source;
      }
      if (payload["column"] !== undefined) {
        const column = payload["column"];
        // only between work and its waiting place: starting and closing have their own routes
        const allowed = (card.column === "active" && column === "done") || (card.column === "done" && column === "active") || column === card.column;
        if (!isColumn(column) || !allowed) return conflictResponse("invalid_move", "a card moves only between active and done here; start and close it with their own actions");
        patch.column = column;
      }
      return jsonResponse({ card: store.change(id, patch) });
    }
    if (pathname === "/api/kanban/image/delete") {
      if (card.column !== "parking") return conflictResponse("card_started", "a started card keeps its images");
      if (typeof payload["name"] !== "string") return badRequest("missing_name", "name is required");
      return jsonResponse({ card: store.removeImage(id, payload["name"]) });
    }
    if (pathname === "/api/kanban/delete") {
      // a started card has a worktree and a branch: it leaves the board only by its close
      if (card.column !== "parking" && card.column !== "closed") return conflictResponse("card_started", "close a started card instead of deleting it");
      store.remove(id);
      return jsonResponse({ ok: true });
    }
    if (pathname === "/api/kanban/start") {
      const source = workspaceIdOf(payload["source_workspace_id"] ?? card.source_workspace_id);
      if (source instanceof Response) return source;
      if (source === null) return badRequest("missing_workspace_id", "source_workspace_id is required");
      const branch = typeof payload["branch"] === "string" ? payload["branch"].trim() : "";
      if (branch === "") return badRequest("missing_branch", "branch is required");
      const agent = payload["agent"] === null ? undefined : payload["agent"] as AgentPayload | undefined;
      const fault = agentFault(agent);
      if (fault !== null) return badRequest("invalid_agent", fault);
      const firstMessage = payload["first_message"] === null ? undefined : payload["first_message"];
      const messageFault = firstMessageFault(firstMessage, agent);
      if (messageFault !== null) return badRequest("invalid_first_message", messageFault);
      const launchOnly = (name: "implementer" | "fallback"): AgentPayload | undefined | Response => {
        const value = payload[name] === null ? undefined : payload[name] as AgentPayload | undefined;
        const fault = agentFault(value);
        if (fault !== null) return badRequest(`invalid_${name}`, fault);
        // started with no prompt of its own: the lead or the hand-over prompts it
        if (value && Array.isArray(value.args) && value.args.includes("--")) return badRequest(`invalid_${name}`, `${name}.args must not carry a prompt`);
        return value;
      };
      const implementer = launchOnly("implementer");
      if (implementer instanceof Response) return implementer;
      const fallback = launchOnly("fallback");
      if (fallback instanceof Response) return fallback;
      if ((implementer || fallback) && !agent) return badRequest("invalid_agent", "an implementer or a fallback needs an agent to lead");
      if (payload["auto_continue"] !== undefined && typeof payload["auto_continue"] !== "boolean") return badRequest("invalid_auto_continue", "auto_continue must be a boolean");
      const autoContinue = payload["auto_continue"] === true;
      const requester = payload["first_message_connection"] ?? null;
      if (requester !== null && (typeof requester !== "string" || requester.length === 0 || requester.length > 128)) {
        return badRequest("invalid_first_message", "first_message_connection must be the id of this page's connection");
      }
      // git's checkout, then agent.start: up to a minute each
      bunServer.timeout(request, 150);
      const started = await store.exclusive(() => startCard(store, deps, id, {
        sourceWorkspaceId: source, branch, ...(agent ? { agent } : {}), ...(typeof firstMessage === "string" ? { firstMessage } : {}), requester: requester as string | null,
        ...(implementer ? { implementer } : {}), ...(fallback ? { fallback } : {}), autoContinue,
      }));
      return jsonResponse(started);
    }
    if (pathname === "/api/kanban/close") {
      bunServer.timeout(request, 150);
      return jsonResponse({ card: await store.exclusive(() => closeCard(store, deps, id)) });
    }
  } catch (error) {
    return kanbanError(error);
  }
  return jsonResponse({ error: { code: "not_found", message: "not found" } }, 404);
}

/** The board's dependencies on this PC's herdr and git. */
export function kanbanDeps(options: { queueFirstMessage: KanbanDeps["queueFirstMessage"]; sessionChanged: () => void; shellAgents?: ShellAgentLocator; sessionSnapshot?: KanbanDeps["sessionSnapshot"]; usageReport: KanbanDeps["usageReport"] }): KanbanDeps {
  return {
    git: runGit,
    worktreeCreate,
    worktreeList,
    worktreeRemove,
    paneProcessInfo,
    sessionSnapshot: options.sessionSnapshot ?? (() => sessionSnapshot()),
    agentLaunch: (paneId, agent, launched) => agentLaunch(paneId, agent, launched, options.shellAgents),
    queueFirstMessage: options.queueFirstMessage,
    sessionChanged: options.sessionChanged,
    paneSplit: (paneId, direction) => paneSplit(paneId, direction, false),
    agentPrompt: (paneId, text) => agentPrompt(paneId, text),
    paneSendKeys: (paneId, keys) => paneSendKeys(paneId, keys),
    paneTail: async (paneId) => (await paneRead({ paneId, source: "recent", lines: 40 })).text,
    usageReport: options.usageReport,
    now: Date.now,
    // The delay between promptWhenReady retries, bounded by READY_DEADLINE_MS.
    sleep: Bun.sleep,
  };
}
