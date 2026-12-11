import { HerdrError } from "./herdr/client.ts";
import { withoutTrailingBreaks } from "../shared/launch-rules.ts";

export const pendingText = (text: string): string => {
  const written = withoutTrailingBreaks(text);
  const normalized = written.length > 2 * 20_000 ? written : written.replace(/\r\n?/g, "\n");
  if (normalized.length > 20_000 || !normalized.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(normalized)) {
    throw new HerdrError("invalid_submit_text", "A pending chat message must be nonempty text, at most 20000 characters, without terminal control characters");
  }
  return normalized;
};

const MAX_CHAT_SUBMIT_CHARS = 20_000;
const MAX_TYPED_SUBMIT_CHARS = 32_768;

/**
 * `text` is the message as written: trailing newlines dropped, CRLF and a lone CR read as LF, and no terminal
 * control character but tab and newline, so it holds no paste marker. `payload` must be that text with each LF a CR, bare or inside exactly one bracketed-paste pair:
 * a payload that ends its own paste early, or carries bytes its text does not, would run what follows as
 * commands.
 */
export function submitFraming(text: string, payload: string, typed: boolean): { text: string; payload: string } {
  const written = withoutTrailingBreaks(text);
  const limit = typed ? MAX_TYPED_SUBMIT_CHARS : MAX_CHAT_SUBMIT_CHARS;
  const refusal = (): HerdrError => new HerdrError("invalid_submit_text", `A message must be at most ${limit} characters, without terminal control characters or paste markers, and sent as the composer shapes it; nothing was typed`);
  if (written.length > 2 * limit) throw refusal();
  const message = written.replace(/\r\n?/g, "\n");
  const body = message.replace(/\n/g, "\r");
  if (message.length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(message)
    || (payload !== body && payload !== `\u001b[200~${body}\u001b[201~`)) throw refusal();
  return { text: message, payload };
}

export type Delivery = "immediate" | "queue" | "hold";
export const submitDelivery = (value: unknown): value is Delivery | undefined => value === undefined || value === "immediate" || value === "queue" || value === "hold";

/** Native sends derive the same payload the chat composer supplies; queued text is never terminal input. */
export function chatSubmit(text: string, delivery: Delivery): { text: string; payload: string } {
  const normalized = pendingText(text);
  return delivery === "immediate" ? submitFraming(normalized, normalized.replace(/\n/g, "\r"), false)
    : { text: normalized, payload: normalized.replace(/\n/g, "\r") };
}

export function queueCanSendNow(working: boolean, held: boolean, delivery: Delivery, waiting: boolean, typedWhileStarting: boolean, identityReady: boolean): boolean {
  return !working && !held && delivery !== "hold" && !waiting && !typedWhileStarting && identityReady;
}

/** Both transports enter the very same pane lane; neither creates a lane of its own. */
export function inSubmitLane<T>(serialize: <R>(paneId: string, task: () => R | Promise<R>) => Promise<R>, paneId: string, task: () => T | Promise<T>): Promise<T> {
  return serialize(paneId, task);
}

export function validatePaneSend(value: { pane_id?: unknown; request_id?: unknown; text?: unknown; delivery?: unknown; agent_only?: unknown }): { pane_id: string; request_id: string; text: string; delivery: Delivery; agent_only: true } {
  if (typeof value.pane_id !== "string" || !value.pane_id.trim()) throw new HerdrError("missing_pane_id", "pane_id is required");
  if (typeof value.request_id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value.request_id)) throw new HerdrError("invalid_request_id", "request_id must be 1 to 128 letters, digits, dots, underscores, colons or hyphens");
  if (typeof value.text !== "string") throw new HerdrError("missing_text", "text is required");
  if (!submitDelivery(value.delivery) || (value.agent_only !== undefined && value.agent_only !== true)) throw new HerdrError("invalid_delivery", "Use immediate, queue or hold delivery to an agent");
  const delivery = value.delivery ?? "immediate";
  return { pane_id: value.pane_id, request_id: value.request_id, text: chatSubmit(value.text, delivery).text, delivery, agent_only: true };
}
