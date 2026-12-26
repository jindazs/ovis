/** Validation and retention for project todos and dated follow-ups. No herdr access. */
import type { KanbanFollowup, KanbanTodo } from "../shared/kanban.ts";
import { askInteger, askText, KanbanAskValidation, validAskProject } from "./kanban-asks.ts";
import { isJsonObject } from "./http.ts";

export type TaskKind = "todos" | "followups";
export type KanbanTask = KanbanTodo | KanbanFollowup;
export const taskName = (kind: TaskKind) => kind === "todos" ? "todo" : "followup";
export const taskLimit = (kind: TaskKind) => kind === "todos" ? 50 : 30;
export class KanbanTaskNotFound extends Error {
  readonly code: string;
  constructor(kind: TaskKind) { super(`no ${taskName(kind)} with that id`); this.code = `${taskName(kind)}_not_found`; }
}
export function taskInvalid(kind: TaskKind, message: string): never { throw new KanbanAskValidation(`invalid_${taskName(kind)}`, message); }
export function taskText(kind: TaskKind, value: unknown, label = "text", max = 500): string {
  try { return askText(value, label, max, false); } catch (error) { return taskInvalid(kind, (error as Error).message); }
}
export function taskCard(kind: TaskKind, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim()) return taskInvalid(kind, "card_id must be a non-empty string or null");
  return value.trim();
}
export function followupDate(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) return taskInvalid("followups", "date must be a real calendar date in YYYY-MM-DD format (year 0001..9999)");
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return taskInvalid("followups", "date must be a real calendar date in YYYY-MM-DD format");
  return value;
}
export function taskProject(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!validAskProject(value)) throw new KanbanAskValidation("invalid_project", "project must be a non-empty name without path separators");
  return value;
}
export function trimTasks<T extends KanbanTask>(tasks: T[], kind: TaskKind): T[] {
  return [...tasks.filter((task) => task.state === "open").slice(-taskLimit(kind)), ...tasks.filter((task) => task.state !== "open").sort((a, b) => b.done_at! - a.done_at! || b.id - a.id).slice(0, 20)];
}
const timestamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
export function taskOf(value: unknown, project: string, kind: TaskKind): KanbanTask | null {
  try {
    if (!isJsonObject(value) || !askInteger(value["id"]) || value["id"] === 0 || value["project"] !== project || !timestamp(value["created_at"]) || !["open", "done", "dropped"].includes(value["state"] as string)) return null;
    const state = value["state"] as KanbanTask["state"];
    if (state === "open" ? value["done_at"] !== null : !timestamp(value["done_at"])) return null;
    const drop_reason = value["drop_reason"] === null ? null : taskText(kind, value["drop_reason"], "reason", 300);
    if (state !== "dropped" && drop_reason !== null) return null;
    const base = { id: value["id"], project, text: taskText(kind, value["text"]), state, created_at: value["created_at"], done_at: value["done_at"] as number | null, drop_reason };
    if (kind === "followups") {
      if (value["card_id"] === undefined) return null;
      return { ...base, due_date: followupDate(value["due_date"]), card_id: taskCard(kind, value["card_id"]) };
    }
    const links = value["card_ids"];
    if (!Array.isArray(links) || links.length > 10) return null;
    const card_ids = links.map((link) => taskCard(kind, link));
    if (card_ids.some((link) => link === null) || new Set(card_ids).size !== card_ids.length) return null;
    return { ...base, card_ids: card_ids as string[] };
  } catch { return null; }
}
export function loadTasks(value: unknown, project: string, kind: TaskKind): KanbanTask[] {
  return trimTasks((Array.isArray(value) ? value : []).map((item) => taskOf(item, project, kind)).filter((item): item is KanbanTask => item !== null), kind);
}
