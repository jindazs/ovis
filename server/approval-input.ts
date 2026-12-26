import type { ApprovalDecision, ApprovalLocale } from "../shared/approval-messages.ts";
import { badRequest } from "./http.ts";
import { deliveryIdentity } from "./kanban-delivery.ts";
export { kanbanDeliveryError as approvalError } from "./kanban-delivery.ts";

export function approvalInput(payload: Record<string, unknown>): { decision: ApprovalDecision; locale: ApprovalLocale; request_id: string } | Response {
  const identity = deliveryIdentity(payload);
  if (identity instanceof Response) return identity;
  if (payload["decision"] !== "approve" && payload["decision"] !== "hold") return badRequest("invalid_decision", "decision must be approve or hold");
  return { ...identity, decision: payload["decision"] };
}
