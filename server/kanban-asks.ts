import { isAbsolute } from "node:path";
import { MAX_FILES_PER_MESSAGE, type FileAttachment } from "../shared/attachments.ts";
import { MAX_ASK_DETAIL_CHARS, MAX_ASK_OPTION_DETAIL_CHARS, MAX_ASK_OPTION_CHARS, MAX_ASK_OPTIONS, MAX_ASK_TEXT_CHARS, MAX_CLOSED_PROJECT_ASKS, MAX_OPEN_PROJECT_ASKS, MAX_PROJECT_STATUS_CHARS, type AskRouting, type KanbanProjectStatus, type KanbanUserAsk, type KanbanUserAskAnswer } from "../shared/kanban.ts";
import { loadTasks } from "./kanban-tasks.ts";
import { isJsonObject } from "./http.ts";

export class KanbanAskValidation extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
export class KanbanAskNotFound extends Error {
  readonly code = "ask_not_found";
  constructor() { super("no ask with that id"); }
}
export function askProject(encoded: string): string {
  let project: string;
  try { project = decodeURIComponent(encoded); } catch { throw new KanbanAskValidation("invalid_project", "project must be URL encoded correctly"); }
  if (!validAskProject(project)) throw new KanbanAskValidation("invalid_project", "project must be a non-empty name without path separators");
  return project;
}
const invalid = (message: string): never => { throw new KanbanAskValidation("invalid_ask", message); };
export const validAskProject = (project: unknown): project is string => typeof project === "string" && !!project.trim() && !/[/\\]/.test(project);
export const askInteger = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const singleLine = (value: string): boolean => !/[\r\n\u2028\u2029]/.test(value);

export function askText(value: unknown, label = "text", max = MAX_ASK_TEXT_CHARS, multiline = true): string {
  if (typeof value !== "string") return invalid(`${label} must be a string`);
  const text = value.trim();
  if (!text || Array.from(text).length > max || (!multiline && !singleLine(text))) return invalid(`${label} must contain 1..${max} characters${multiline ? "" : " on one line"}`);
  return text;
}

type AskDetails = Pick<KanbanUserAsk, "detail" | "option_details" | "recommended">;
export interface CreateAskInput extends AskDetails {
  route?: "card"; fallback_ms?: number;
  kind: KanbanUserAsk["kind"]; text: string; options?: string[]; card_id?: string | null; blocking?: boolean;
}

function askDetails(value: Record<string, unknown>, options: string[]): AskDetails {
  const result: AskDetails = {};
  const detail = value["detail"];
  if (detail !== undefined) {
    if (typeof detail !== "string" || Array.from(detail).length > MAX_ASK_DETAIL_CHARS) return invalid("invalid detail");
    if (detail.trim()) result.detail = detail;
  }
  const descriptions = value["option_details"];
  if (descriptions !== undefined) {
    if (!Array.isArray(descriptions) || descriptions.length !== options.length) return invalid("option_details must match options in length");
    result.option_details = descriptions.map((description) => {
      if (description === null) return null;
      if (typeof description !== "string" || Array.from(description).length > MAX_ASK_OPTION_DETAIL_CHARS) return invalid("invalid option detail");
      return description.trim() || null;
    });
  }
  const recommended = value["recommended"];
  if (recommended !== undefined) {
    if (typeof recommended !== "string" || !options.includes(recommended)) return invalid("recommended must match an option");
    result.recommended = recommended;
  }
  return result;
}

export function askInput(value: unknown, defaultCardRoute = false): Required<Omit<CreateAskInput, keyof AskDetails | "route" | "fallback_ms">> & AskDetails & Pick<CreateAskInput, "route" | "fallback_ms"> {
  if (!isJsonObject(value) || !["question", "approval", "action"].includes(value["kind"] as string)) return invalid("kind must be question, approval or action");
  const options = value["options"] === undefined ? [] : value["options"];
  if (!Array.isArray(options) || options.length > MAX_ASK_OPTIONS) return invalid(`options must contain at most ${MAX_ASK_OPTIONS} entries`);
  const normalized = options.map((option) => askText(option, "option", MAX_ASK_OPTION_CHARS, false));
  if (new Set(normalized).size !== normalized.length) return invalid("options must be unique");
  const card = value["card_id"];
  if (card !== undefined && card !== null && (typeof card !== "string" || !card.trim())) return invalid("card_id must be a non-empty string or null");
  if (value["blocking"] !== undefined && typeof value["blocking"] !== "boolean") return invalid("blocking must be a boolean");
  const route = value["route"] === undefined && defaultCardRoute && card ? "card" : value["route"];
  const fallback = value["fallback_ms"];
  if (route !== undefined && (route !== "card" || !card)) return invalid("route must be card with a card_id");
  if (fallback !== undefined && (route !== "card" || !askInteger(fallback) || fallback > 86_400_000)) return invalid("fallback_ms must be 0 to 86400000 for a card route");
  return { ...(route === "card" ? { route, fallback_ms: typeof fallback === "number" ? fallback : 120_000 } : {}), kind: value["kind"] as KanbanUserAsk["kind"], text: askText(value["text"]), options: normalized, ...askDetails(value, normalized), card_id: typeof card === "string" ? card.trim() : null, blocking: value["blocking"] === true };
}

function storedAttachments(value: unknown): FileAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_FILES_PER_MESSAGE) return invalid("invalid answer attachments");
  return value.map((file) => {
    if (!isJsonObject(file)) return invalid("invalid attachment");
    const { name, size, path } = file;
    if (typeof name !== "string" || !name || !singleLine(name) || !askInteger(size)
      || typeof path !== "string" || !isAbsolute(path) || !singleLine(path)) return invalid("invalid attachment");
    return { name, size, path };
  });
}

export function askAnswer(value: unknown, options: string[]): KanbanUserAskAnswer {
  if (!isJsonObject(value) || !timestamp(value["at"]) || !["ui", "kd"].includes(value["source"] as string)) return invalid("invalid answer");
  const option = value["option"];
  if (option !== null && (typeof option !== "string" || !options.includes(option))) return invalid("answer option must match an ask option");
  const text = value["text"] === "" ? "" : askText(value["text"], "answer text");
  const request = value["request_id"];
  if (request !== null && (typeof request !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(request))) return invalid("invalid answer request_id");
  const attachments = storedAttachments(value["attachments"]);
  if ((value["source"] === "ui" && (!request || (!option && !text && !attachments.length))) || (value["source"] === "kd" && request !== null)) return invalid("invalid answer source or content");
  return { text, option: option as string | null, ...(attachments.length ? { attachments } : {}), at: value["at"], request_id: request as string | null, source: value["source"] as "ui" | "kd" };
}

type LeasedRouting = Extract<AskRouting, { phase: "claimed" | "started" | "delivered" }>;
type DispatcherRouting = Extract<AskRouting, { attempt_id: string }>;
type StoredAskRouting = Exclude<AskRouting, LeasedRouting | DispatcherRouting> | (LeasedRouting & { lease_hash: string })
  | (DispatcherRouting & { lead_lease_hash?: string });
export type StoredAsk = Omit<KanbanUserAsk, "routing"> & { routing?: StoredAskRouting };
export type StoredProjectStatus = Omit<KanbanProjectStatus, "asks"> & { asks: StoredAsk[] };

export function publicAsk(ask: StoredAsk): KanbanUserAsk {
  const route = ask.routing;
  if (route?.phase === "claimed") {
    return { ...ask, routing: { phase: route.phase, fallback_at: route.fallback_at, expires_at: route.expires_at } };
  }
  if (route?.phase === "started" || route?.phase === "delivered") {
    return { ...ask, routing: { phase: route.phase, fallback_at: route.fallback_at, pane_id: route.pane_id } };
  }
  if (route?.phase === "fallback_started" || route?.phase === "fallback_accepted") {
    const { lead_lease_hash: _internal, ...routing } = route;
    return { ...ask, routing };
  }
  return ask;
}

function routingOf(value: unknown): StoredAskRouting {
  if (!isJsonObject(value) || !timestamp(value["fallback_at"])) return invalid("invalid routing");
  const fallback_at = value["fallback_at"];
  const phase = value["phase"];
  if (phase === "pending") return { phase, fallback_at };
  const lease_hash = value["lease_hash"];
  const pane_id = value["pane_id"];
  if (typeof lease_hash === "string" && /^[a-f0-9]{64}$/.test(lease_hash)) {
    if (phase === "claimed" && timestamp(value["expires_at"])) return { phase, fallback_at, lease_hash, expires_at: value["expires_at"] };
    if ((phase === "started" || phase === "delivered") && typeof pane_id === "string" && pane_id.trim()) return { phase, fallback_at, lease_hash, pane_id };
  }
  if ((phase === "fallback_started" || phase === "fallback_accepted") && typeof pane_id === "string" && pane_id.trim() && typeof value["attempt_id"] === "string") {
    return { phase, fallback_at, pane_id, attempt_id: value["attempt_id"],
      ...(typeof value["write_started"] === "boolean" ? { write_started: value["write_started"] } : {}),
      ...(value["sent"] === true ? { sent: true } : {}),
      ...(typeof value["lead_pane_id"] === "string" && typeof value["lead_lease_hash"] === "string"
        ? { lead_pane_id: value["lead_pane_id"], lead_lease_hash: value["lead_lease_hash"] } : {}),
    };
  }
  return invalid("invalid routing");
}

export function askOf(value: unknown, project: string): StoredAsk | null {
  try {
    if (!isJsonObject(value) || !askInteger(value["id"]) || value["id"] === 0 || !askInteger(value["revision"]) || value["project"] !== project || !timestamp(value["created_at"]) || !["open", "answered", "resolved", "cancelled"].includes(value["state"] as string)) return null;
    if (!Array.isArray(value["options"]) || typeof value["blocking"] !== "boolean" || !(value["card_id"] === null || typeof value["card_id"] === "string")) return null;
    const input = askInput(value, value["state"] === "open");
    const answer = value["answer"] === null ? null : askAnswer(value["answer"], input.options);
    const state = value["state"] as KanbanUserAsk["state"];
    const closed = state === "resolved" || state === "cancelled";
    if (closed ? !timestamp(value["resolved_at"]) : value["resolved_at"] !== null) return null;
    if ((state === "open" && answer !== null) || (state === "answered" && answer === null)) return null;
    const reason = value["cancel_reason"] === null ? null : askText(value["cancel_reason"], "cancel reason");
    if (state !== "cancelled" && reason !== null) return null;
    const routing = value["routing"] === undefined ? undefined : routingOf(value["routing"]);
    if (routing && (answer?.source !== "ui" || (input.route !== "card" &&
      routing.phase !== "pending" && routing.phase !== "fallback_started" && routing.phase !== "fallback_accepted"))) return null;
    if (input.route === "card" && answer?.source === "ui" && !routing) return null;
    return { ...input, ...(routing ? { routing } : {}), id: value["id"], project, revision: value["revision"], state, answer, created_at: value["created_at"], resolved_at: value["resolved_at"] as number | null, cancel_reason: reason };
  } catch { return null; }
}

export type StatusPatch = Partial<Pick<KanbanProjectStatus, "goal" | "report" | "next">>;
export function statusPatch(value: unknown): StatusPatch {
  if (!isJsonObject(value)) throw new KanbanAskValidation("invalid_status", "status must be an object");
  const patch: StatusPatch = {};
  for (const key of ["goal", "report", "next"] as const) {
    if (value[key] === undefined) continue;
    if (value[key] === null || (typeof value[key] === "string" && !value[key].trim())) { patch[key] = null; continue; }
    try { patch[key] = askText(value[key], key, MAX_PROJECT_STATUS_CHARS, key === "report"); }
    catch (error) { throw new KanbanAskValidation("invalid_status", (error as Error).message); }
  }
  return patch;
}
export const emptyProjectStatus = (): KanbanProjectStatus => ({ goal: null, report: null, next: null, reported_at: null, asks: [], todos: [], followups: [] });
export const isClosedAsk = (ask: KanbanUserAsk): boolean => ask.state === "resolved" || ask.state === "cancelled";
export function trimAsks<T extends KanbanUserAsk>(asks: T[]): T[] {
  const closed = asks.filter(isClosedAsk).sort((a, b) => b.resolved_at! - a.resolved_at! || b.id - a.id).slice(0, MAX_CLOSED_PROJECT_ASKS);
  return [...asks.filter((ask) => !isClosedAsk(ask)).slice(-MAX_OPEN_PROJECT_ASKS), ...closed];
}
export function projectStatusOf(value: unknown, project: string): StoredProjectStatus | null {
  if (!validAskProject(project) || !isJsonObject(value) || !Array.isArray(value["asks"]) || !(value["reported_at"] === null || timestamp(value["reported_at"]))) return null;
  const texts = emptyProjectStatus();
  for (const key of ["goal", "report", "next"] as const) {
    try { texts[key] = statusPatch({ [key]: value[key] })[key] ?? null; } catch { texts[key] = null; }
  }
  return { ...texts, todos: loadTasks(value["todos"], project, "todos") as KanbanProjectStatus["todos"], followups: loadTasks(value["followups"], project, "followups") as KanbanProjectStatus["followups"], reported_at: value["reported_at"] as number | null, asks: trimAsks(value["asks"].map((ask) => askOf(ask, project)).filter((ask): ask is StoredAsk => ask !== null)) };
}
