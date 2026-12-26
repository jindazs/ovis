import { afterEach, expect, it, spyOn, mock } from "bun:test";
import { answerKanbanAsk, KanbanAskAnswerError, type KanbanAskAnswerResult } from "./api.ts";
const input = { id: 1, revision: 2, request_id: "fixture-action", option: "Yes", text: "Comment", locale: "ja", dispatcher_pane_id: "fake:p1" };
afterEach(() => mock.restore());
it("posts the explicit ask action and preserves its delivery receipt", async () => {
  const output: KanbanAskAnswerResult = {
    ask: { id: 1, revision: 3, state: "answered", project: "Alpha", kind: "question", text: "Which?", options: ["Yes"], blocking: false, card_id: null, answer: { text: "Comment", option: "Yes", at: 1, request_id: input.request_id, source: "ui" }, created_at: 0, resolved_at: null, cancel_reason: null },
    send: { ok: true, state: "held", pane_id: "fake:p1", request_id: input.request_id, duplicate: false }, dispatcher_pane_id: "fake:p1",
  };
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(Response.json(output));
  expect(await answerKanbanAsk(input)).toEqual(output);
  expect(fetch.mock.calls[0]![0]).toBe("/api/kanban/asks/answer");
  const request = fetch.mock.calls[0]![1]!;
  expect(request.method).toBe("POST"); expect(JSON.parse(String(request.body))).toEqual(input);
});
it("retains the current ask on a stale HTTP response", async () => {
  const ask = { id: 1, revision: 4, text: "Updated" };
  spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ error: { code: "stale_ask", message: "Updated" }, ask }, { status: 409 }));
  try { await answerKanbanAsk(input); throw new Error("must reject"); }
  catch (error) { expect(error).toBeInstanceOf(KanbanAskAnswerError); expect(error).toMatchObject({ status: 409, code: "stale_ask", ask }); }
});
