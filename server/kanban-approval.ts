import { acceptedKanbanSend, dispatcherDelivery, dispatcherInput, kanbanFlight, type KanbanDeliveryOptions } from "./kanban-delivery.ts";
import { basename } from "node:path";
import { approvalMessage } from "../shared/approval-messages.ts";
import type { KanbanCard } from "../shared/kanban.ts";
import { approvalInput } from "./approval-input.ts";
import { dashboardContext } from "./kanban-dashboard.ts";
import { assignProjects, projectOwns } from "./kanban-projects.ts";
import { badRequest, conflictResponse, jsonResponse } from "./http.ts";
import type { KanbanDeps, KanbanStore } from "./kanban.ts";

export type KanbanApprovalOptions = KanbanDeliveryOptions;
// A decision remains the same object across store patches (including kd's clear). Its target can
// outlive dispatcher discovery without retaining obsolete decisions; a restart loses receipts too.
const decisionPanes = new WeakMap<NonNullable<KanbanCard["approval_decision"]>, string>();

export async function kanbanApproval(payload: Record<string, unknown>, store: KanbanStore, deps: KanbanDeps, options: KanbanApprovalOptions): Promise<Response> {
  const input = approvalInput(payload);
  if (input instanceof Response) return input;
  const id = payload["id"];
  if (typeof id !== "string" || !id.trim()) return badRequest("missing_id", "id is required");
  const revision = payload["revision"];
  if (!Number.isSafeInteger(revision) || (revision as number) < 0) return badRequest("invalid_revision", "revision must be a non-negative integer");
  const dispatcherFault = dispatcherInput(payload);
  if (dispatcherFault) return dispatcherFault;
  return kanbanFlight(store, `card:${id}`, input.request_id, { code: "approval_in_flight", message: "An approval for this card is in flight" }, async () => {
    const card = store.get(id);
    if (!card) return jsonResponse({ error: { code: "card_not_found", message: "no card with that id" } }, 404);
    const recorded = card.approval_decision?.revision === revision ? card.approval_decision : null;
    const requestId = `kanban-approval:${input.request_id}`;
    if (recorded?.request_id === input.request_id) {
      const paneId = decisionPanes.get(recorded) ?? (payload["dispatcher_pane_id"] as string | undefined) ?? null;
      const send = paneId ? await options.peekPaneSend?.(paneId, requestId) : undefined;
      // A durable accepted decision outlives the volatile delivery receipt. Never submit it again.
      return jsonResponse({ card, ...(send ? { send } : {}), dispatcher_pane_id: paneId, duplicate: true });
    }
    if (!card.awaiting_approval || revision !== card.approval_revision) return conflictResponse("stale_approval", "The approval request has changed");
    if (recorded && recorded.request_id !== input.request_id && (recorded.decision === "approve" || input.decision === "hold")) return conflictResponse("already_decided", "This approval has already been decided");
    const { snapshot, config, dispatcher } = await dashboardContext(deps, options);
    const delivery = dispatcherDelivery(dispatcher, payload["dispatcher_pane_id"], options);
    if (delivery instanceof Response) return delivery;
    const { paneId, sendPane } = delivery;
    const current = store.get(id);
    if (!current?.awaiting_approval || current.approval_revision !== revision) return conflictResponse("stale_approval", "The approval request has changed");
    const { projects } = assignProjects(store.list(), snapshot.workspaces, config);
    const project = [...projects.values()].find((project) => projectOwns(current, project, snapshot.workspaces))?.name
      ?? snapshot.workspaces.find((workspace) => workspace.workspace_id === (current.source_workspace_id ?? current.workspace_id))?.label
      ?? (current.repo_root ? basename(current.repo_root) : current.source_workspace_id ?? current.workspace_id ?? "");
    const text = approvalMessage("card", input.decision, input.locale, { project, title: current.title }) + ` [card:${card.id}]`;
    const send = await sendPane({ pane_id: paneId!, request_id: requestId, text, delivery: "queue", agent_only: true });
    let updated = store.get(id)!;
    if (acceptedKanbanSend(send) && updated.approval_revision === revision) {
      const decision = { decision: input.decision, revision: revision as number, decided_at: deps.now(), request_id: input.request_id };
      decisionPanes.set(decision, paneId!);
      updated = store.change(id, { approval_decision: decision });
    }
    return jsonResponse({ card: updated, send, dispatcher_pane_id: paneId });
  });
}
