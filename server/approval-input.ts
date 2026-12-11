import type { ApprovalDecision, ApprovalLocale } from "../shared/approval-messages.ts";
import { badRequest, errorResponse, jsonResponse } from "./http.ts";
import { PendingInputError } from "./pending-input.ts";

export function approvalInput(payload: Record<string, unknown>): { decision: ApprovalDecision; locale: ApprovalLocale; request_id: string } | Response {
  if (typeof payload["request_id"] !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(payload["request_id"])) return badRequest("invalid_request_id", "request_id must be 1 to 128 letters, digits, dots, underscores, colons or hyphens");
  if (payload["decision"] !== "approve" && payload["decision"] !== "hold") return badRequest("invalid_decision", "decision must be approve or hold");
  if (payload["locale"] !== undefined && (typeof payload["locale"] !== "string" || !["en", "ja", "ko", "zh"].includes(payload["locale"]))) return badRequest("invalid_locale", "locale must be en, ja, ko or zh");
  return { request_id: payload["request_id"], decision: payload["decision"], locale: (payload["locale"] ?? "en") as ApprovalLocale };
}
export function approvalError(error: unknown): Response {
  return error instanceof PendingInputError ? jsonResponse({ error: { code: error.code, message: error.message } }, error.code === "request_id_conflict" ? 409 : 503) : errorResponse(error);
}
