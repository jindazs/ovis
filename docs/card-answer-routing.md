# Card answer routing

Create an ask with `POST /api/kanban/projects/{project}/asks`. Open asks with a non-empty `card_id` use the card route. Callers may also specify `"route": "card"` explicitly. An optional integer `fallback_ms` sets the delay from answering. It defaults to 120000 ms and accepts 0 through 86400000. Asks without a card go to the dispatcher. Previously recorded answers retain their original route.

`POST /api/kanban/asks/answer` accepts its usual `id`, `revision`, `request_id`, and answer fields. For a card route it returns `{ ask, dispatcher_pane_id: null }` after durably recording an `answered` ask with `routing.phase: "pending"`. A retry with the same request ID returns the current ask and `duplicate: true`.

## kd watcher protocol

These routes use the existing Kanban account permissions. Reads require board access and writes require drive permission. The watcher supplies the ask's numeric ID. Times in responses are Unix milliseconds.

| Method and path | Request body | Result |
| --- | --- | --- |
| `GET /api/kanban/asks/pending` | — | `{ asks }` with claimable answers, oldest first. Each ask includes its project, card ID, answer and fallback deadline. |
| `POST /api/kanban/asks/claim` | `{ id, accepts_delivery_text? }` | `{ ask, token, expires_at }`. A single watcher receives a 30-second lease. An expired lease can be claimed again before the fallback deadline. |
| `POST /api/kanban/asks/start` | `{ id, token, pane_id }` | `{ ask }`, recording `started` and the target pane before the watcher submits any text. For an attached answer, also returns `delivery_text`. The same token and pane return `duplicate: true` while the ask is started. |
| `POST /api/kanban/asks/delivered` | `{ id, token, pane_id }` | `{ ask }`, recording `delivered` and resolving the ask. Call after the lead delivery succeeds. The token and pane must match the start. Identical completion retries return `duplicate: true`. |
| `POST /api/kanban/asks/release` | `{ id, token }` | `{ ask }`, returning the answer to `pending` with its existing fallback deadline. |
| `POST /api/kanban/asks/no-lead` | `{ id, token }` for a held lease, or `{ id }` for an unclaimed or expired lease | `{ ask }`, making the answer eligible for dispatcher delivery on the next sweep. |

Watchers that use the canonical `delivery_text` from start send `"accepts_delivery_text": true` when claiming. An older watcher gets `409 routing_conflict` for an attached answer, leaving it available for a capable watcher or dispatcher fallback. The raw token is returned only by claim. The durable verifier stays internal. Project status and dashboard expose the routing phase, deadlines and recorded pane. An expired or replaced claim token returns `stale_lease` on start or release. Using the correct token with a different pane after start returns `routing_conflict`. Use the delivered endpoint to replay a completion after the ask resolves.

The watcher must durably retain the token, target pane and one stable send ID before submitting. If the start response was lost, replay start with the same token and pane. When start or its replay returns `delivery_text`, send that string verbatim. It includes the ask marker and one `@path` line per [attachment](file-attachments.md). When the field is absent, use the usual answer format. A successful start authorizes one logical send and remains fenced beyond the claim expiry. After a lost send response or watcher restart, use receipts for that same send identity or evidence from the target pane to reconcile the outcome. Queue acceptance alone does not establish delivery. Do not book a fresh send ID, or use a write as a receipt lookup after the sender may have lost its deduplication state. After start, release and no-lead require the same token and `not_sent: true`. Use the assertion only with affirmative evidence that no text was typed and no copy can still be sent by the earlier attempt.

## Dispatcher fallback

Ovis checks eligibility every 30 seconds. Once the deadline passes, it waits out any still-active claim and sends when a dispatcher is available. The response is routed through normal guarded native queue delivery with the original `[ask:<id>]` marker. The dispatcher can resolve it through the existing `POST /api/kanban/asks/resolve` with `{ id }`.

Dispatcher delivery, including an answer with no card, saves the answer and `fallback_started` before submitting to the native queue. An immediate, definite refusal makes it eligible for another attempt. The answer endpoint can return a queued receipt for this durable Kanban queue while the native queue is unavailable. An accepted native send becomes `fallback_accepted`. Both fallback phases retain the answer, dispatcher pane and `attempt_id` in project status.

Ovis marks each attempt before the native queue writes any input and checks native receipts on each sweep. A missing receipt with `write_started: false` identifies an unwritten attempt that can be retried after restart. A positive native send receipt is saved as `sent: true`. An attempt with a possible write and an inconclusive receipt remains visible under Home’s answered items and is logged after five minutes. These logs include the ask ID, pane, attempt ID when available, and failure code.

If a lead remains in `started` at both the fallback deadline and five minutes after the answer, Ovis forwards the answer and its attachments to the dispatcher with a note that delivery to the lead could not be confirmed. The lead is never sent a second copy by this sweep. The original lead may still report a late confirmed delivery using its existing token and pane.

Reconcile a fallback as follows.

- If the dispatcher received the marker, or the native receipt confirms the send, resolve through `POST /api/kanban/asks/resolve` with `{ id }`. This works from either fallback phase, including if the dispatcher sees the marker before the sweep records acceptance.
- To retry an attempt that the sweep could not reconcile, use `POST /api/kanban/asks/fallback-retry` with `{ id, attempt_id }`. This route looks up the original send ID `kanban-ask:<id>:<attempt_id>` on the recorded pane. A definitive refusal or withdrawal allows retry. A live queue row, including a held or uncertain row, or an active send returns `fallback_busy`. A confirmed send returns `fallback_sent` and can be resolved as above. The attempt ID must still match. A successful call returns `{ ask }` in `pending` with a deadline at or before the current time. The next 30-second sweep can book a new dispatcher attempt when available.
- A missing or inconclusive receipt returns `fallback_unconfirmed`. If an operator can independently establish that the earlier attempt neither wrote input nor has any remaining queued or in-flight copy, include `not_sent: true` on the same retry request. A restart, a missing transcript entry or dismissal of uncertain input alone does not establish that. When the evidence is inconclusive, leave the durable fence in place.

## Queue batching

A queued answer can only extend the last row for its pane, and only while that row is an untouched native answer for the same agent and pinned session. An intervening ordinary input keeps its position, so answers on either side of it occupy separate rows. A claimed row keeps its original payload even if it returns to the queue. The existing per-row limit of 20,000 characters includes the joining newlines. Longer runs spill into another row subject to the normal queue limits. The row carries `answer_count` for Home and the pane queue. Each original `[ask:<id>]` marker and each request receipt is retained, including when a shared row is withdrawn or sent.
