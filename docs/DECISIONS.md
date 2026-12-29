# Fork decisions

This record is append-only. Add dated entries for later decisions; preserve earlier entries.

## 2026-12-07 — Rebuild on upstream v0.5.15

- Rebuild on upstream `v0.5.15` with a merge commit on the card branch
  `work/v0-5-15`, a child of `kanban`. This retains the fork's ancestry and the
  upstream tag's history, making later upstream merges and kanban review traceable.
  Do not force push or rewrite history. Never push upstream `v*` tags to `origin`.
- Drop fork commit `8479a47c1` in favour of upstream's implementations and tests.
  Keeping upstream's versions avoids carrying competing macOS fixes through the
  structural rebuild; report remaining platform failures separately.
- `scripts/plugin-launch.ts` always builds and runs this fork's sources. It never
  downloads or selects upstream's compiled Ovis server, even when a matching
  binary is already installed. An upstream server could silently remove kanban.
- Telemetry is blocked unless `OVIS_TELEMETRY` is explicitly an on value (`1`,
  `true`, `on` or `yes`, ignoring case and surrounding whitespace). This inverts
  the default of upstream's environment kill switch while retaining its send
  guards and other environment blocks. Use the environment path rather than a
  persisted `enabled=false` default: a pre-existing enabled setting or a UI change
  must not bypass the fork's default block. An explicit on value still respects
  upstream's notice, consent, `DO_NOT_TRACK` and test/CI guards.
- `OVIS_AUTO_UPDATE` stays off by default; only `OVIS_AUTO_UPDATE=1` enables
  automatic installation. Update checks remain separate from telemetry.
- A manual **Update** in the UI can still install an eligible `v*` release tag
  available to the checkout's updater, including tags fetched from its `origin`.
  The updater builds and runs that release separately, so a tag without the fork's
  changes can replace kanban despite the source-only plugin launch policy.
  As of this decision, `origin` (`jindazs/ovis`) has no `v*` tags. Keep it that way;
  never publish upstream release tags there. Previously fetched local `v*` tags
  also remain a manual-update risk.

## 2026-12-07 — Two-pane Home with the dispatcher chat

- A page opened without navigation parameters lands on Home (Dashboard | dispatcher chat). Any
  existing parameter keeps its landing, so notification and ovis-ios links are unchanged; Home is an
  in-memory screen with no new parameter, and the header and More menu reach the old screens.
- The dispatcher is the Claude Code session run from the projects root. `projects.json` may name it
  (`dispatcher.pane_id`, then `dispatcher.workspace_id`, or a `dispatcher.cwd` root); otherwise
  Ovis picks the Claude pane whose cwd is the grandparent of the real `projects.json` (it is a link
  into `~/projects/kanban-dispatch/`, so `~/projects`). None, several or a configured-but-missing
  pane is reported to the page; several are chosen from in the page and the choice is kept per
  browser only while it is still a candidate. Detection is read-only.
- Request summaries and approval waits are written by the dispatcher (kd), not guessed by Ovis:
  `PUT /api/kanban/projects/:project/request {summary}` stores one short line per project name in
  the board's state (empty clears it; at most 100 kept), and `POST /api/kanban/update` accepts
  `awaiting_approval` / `approval_prompt` on a card (closing a card clears them). Both are additive
  to the kanban contract. `:project` is a plain name: the path guard against encoded separators
  stays in force for this route too.
- Chat sends go only through the queued submit the composer uses, on a keep-size attachment, so the
  pending-input lease and turn gate apply; Home never types raw keys. Approval detection is a
  heuristic for showing buttons only: the dispatcher must be idle, done or blocked and its latest
  answer's last 400 characters must ask for approval (Japanese and English wordings). The buttons
  send fixed text that the user can see; nothing is sent without a press.

## 2026-12-07 — Chat approval buttons need an explicit marker

The word heuristic showed approval buttons for “承認待ちの要約も消しました”, which is a
summary update rather than an approval request. This decision supersedes the heuristic sentence
in the earlier “Two-pane Home with the dispatcher chat” entry.

Home chat now requires an explicit `【承認依頼】` marker at the start of a line, allowing only
spaces or tabs before it. The last marker line in the latest assistant answer supplies the
request, and the dispatcher must be idle, done or blocked. The request is trimmed, stripped of
trailing question marks, periods and exclamation marks, and limited to 200 characters plus an
ellipsis when cut. Empty requests show no buttons. Approve/Hold send localized text including
the request and disappear for that answer after a successful send; a new marked answer can
show them again. Dashboard card approval state and actions are unchanged.

## 2026-12-08 — Home lists parked cards; they are not activity

The dispatcher keeps work for later as cards it adds and does not start. Home now lists them
per project under Status. A parked card is any card in the `parking` column, which is the only
state the board itself guarantees: a card leaves it when it starts and never returns. Title and
note markers (`[パーキング]`, `【パーキングロット: …】`) are conventions the dispatcher writes in
free text; they can be missing or misspelled, so they are only stripped for display, never used
to decide. A parking card added from the board by hand is shown too, which is intended: it is
just as much an idea waiting for later.

Parked cards' creation and updates are no longer project activity. Counting them let a project
nobody works on stay unfolded, or move up, just because the dispatcher filed an idea for it;
the fold is meant to hide projects without real work. Starting a card makes it activity again.
Folded rows still say how many cards are parked, so nothing is hidden by this.

An explicit parked flag set by the dispatcher (`kd add --parked`) is not needed for this: the
column already says it. kanban-dispatch is unchanged.


## 2026-12-08 — Home groups projects as working, parked and other

Home now orders projects in three groups: projects with open cards, then projects whose only
cards are parked, then the rest. Parked cards are still not activity, but a project with parked
ideas is not something to hide either: it waits for a decision. So it gets its own group, ordered
by its newest parked card, and never folds; only the third group folds after 30 days. This
replaces the earlier note that folded rows show their parked count: a folded row now never has
parked cards. Group headings appear only when more than one group is shown, so a Home with only
working projects looks as before.

## 2026-12-11 — Native HTTP sends and bridge-owned deferred input

Native clients may send chat text without a WebSocket using `POST /api/pane/send`. REST queued
rows are an explicit exception to the connection-lifetime rule: the native request authorizes
a deferred send after the HTTP response, even if its client subsequently disconnects. They are
bridge-owned, bound to the agent's terminal/process/session, and become held after 30 minutes.
They never migrate to another agent session. WS-owned input and first messages retain their
existing connection/lease rules; another page attaching cannot adopt their automatic authority.

Immediate REST sends use the same `submitText` as WS. Automatic REST queue delivery and native
Send now use the transport-neutral pending dispatcher with explicit server-owned authority.
They retain the queue's separate paste/Enter checks: a replacement agent, masked prompt or a
new turn can withhold Enter after paste. This supersedes the initial proposal to deliver REST
queues through `submitText`/`agent.prompt`, which would lose those checks between paste and Enter.
Pane facts are read only for identity and geometry; no terminal is rebuilt and no attachment,
WebSocket Client or PTY is fabricated. A Web Send now still uses the acting connection's lease.
Like the existing queue, these checks cannot atomically compare identity and write in herdr;
a change during the final reads/write remains outside the bridge's observation.

REST rows are shared with attached interactive Web clients, which may Send now, Discard or Edit
through existing pending actions. Native HTTP actions may steer/discard REST rows and discard
first messages; they cannot act on a WS connection's rows. Authentication, Origin, machine and
watch-device mutation gates remain in dispatch. Accepted REST deferred input has bridge authority,
not a retained device connection or attachment lease.

Idempotency receipts are in memory, keyed by pane and client request ID. Concurrent retries share
a send, and settled outcomes remain for 30 minutes with a 1024-entry limit (oldest settled first;
in-flight entries are never evicted). A restart or receipt eviction forgets that guarantee: clients
must inspect pending rows/conversation before retrying then. An aborted HTTP request does not
cancel a booked send. An uncertain outcome is retained, never automatically retried.

Capability detection uses `pane_send` in the existing `/api/health` `features` array, alongside
other HTTP capabilities such as `pane_image_delete`.
It adds no WS ServerFeature; native clients need no WebSocket for discovery or sending.

## 2026-12-13: Dashboard account roles follow the server's CLI homes

Main/sub comes from the server's sign-in place: the CLI's default home (or its configured
home under the server environment) is main, sibling directories are subs in sorted path order,
and hub accounts have no slot. Accounts without a slot use Account N among the shown accounts
of that provider. Ovis does not read kd.accounts.json: it must not depend on kanban-dispatch.
Account keys and identities stay unchanged for visibility and ordering settings.

## 2026-12-23: Compare ratchets with the branch's integration point

Ratchet limits can only shrink from where the branch started. This fork integrates on
`kanban`, and its stale `origin/main` predates the tools typecheck exclusion list.
CI supplies `RATCHET_BASE`. Without it, use the merge-base of HEAD with each available
`origin/main`, `origin/kanban` and `upstream/main`, choosing the candidate that descends
from all the others. If they diverge, set `RATCHET_BASE` explicitly.

Each worktree has its own dependencies. A merge can add a test dependency such as
`happy-dom` without updating that worktree's install. Before loading test helpers, check
direct dependencies and devDependencies against `bun.lock` and point to
`bun install --frozen-lockfile` when a package is missing or stale.

## 2026-12-23: `bun run test` is the full test run; a bare `bun test` is refused

A bare `bun test` at the root ran every test file one after another in one process: about 1,650
files whose CI times add up to some 50 minutes, with Bun's 5 s test timeout, without the suites'
`HERDR_TEST_MODE` (so the unit files reached the `ovis-test` herdr the integration files use),
and with `app/electron`'s tests, which belong to that package's own `bun.lock` and run from
`app/electron` in desktop-check.yml. It was not stuck on one file; it was the wrong command.

`bun run test` now builds `dist/` (some integration files serve it), then runs `test:unit` and
then `test:integration`, each file in its own process with its suite's mode and timeout, the unit
files in parallel. A preload (`scripts/test-run.ts`) ends a `bun test` that names no file or
folder, also with `--parallel`, with a message naming these commands. Bun gives a preload none
of the command's arguments, so it reads the process's command line (`/proc` on Linux, `ps` on
macOS); on Windows it cannot, and refuses nothing. bunfig's `pathIgnorePatterns` keeps `app/**`
out of the root's test runs. Naming files or folders (`bun test conventions.test.ts`,
`bun test ./server/x.test.ts`) and the CI jobs that list files keep working as before.

## 2026-12-26: Project reports and user asks persist independently of cards

`kanban.json` keeps per-project goal/report/next and asks in `project_status`, with a global
persisted `ask_seq` so a trimmed ask's number is never reused. Reports and asks survive missing
project configuration; the dashboard keeps those projects visible with empty repository metadata.
Its attention count includes open asks and card approvals, deduplicating a card when it already
has an open approval ask. Agent activity remains separate from this count.

Answering in the UI delivers the response to the dispatcher through the same guarded send
machinery as card approvals and records `answered` only after acceptance. It does not mean the
dispatcher has acted: `resolve` records that separate step, while `cancel` withdraws the ask.
Persisted request IDs make accepted answers replayable without another send, even after restart.

## 2026-12-26: Project todos, dated follow-ups and soft checks

Project status retains todos and dated follow-ups independently of cards, with separate global
persisted `todo_seq` and `followup_seq` high-water marks. Missing arrays from older records load
as empty; malformed entries are discarded without recycling their ids. Each project keeps at most
50 open todos, 30 open follow-ups and the 20 most recently closed records of each kind.

The server computes stale reports, todos without a next step, answered but unhandled asks and
follow-ups due by today's server-local calendar date. `check` counts projects with these soft
hygiene signals. It stays separate from `attention`: attention counts only explicit user asks
and card approvals, things the user must act on. Soft checks never increase attention counts.
Both dashboard and project-status reads share the same computation and injectable clock.

## 2026-12-26: APNs for new user asks and due follow-ups

`AskAlerts` watches project-status changes and checks every 15 minutes for follow-ups due by
server-local date. It shares the card alerts' two-second debounce and chat preview truncation.
A missing `apns-ask-state.json` baselines existing open asks and due follow-ups without sending;
later candidates are marked before delivery. Marks are pruned when no longer open or due, with
200 per kind persisted and all live marks retained in memory to avoid repeat alerts on large boards.

Delivery reuses `deliverCard` and the existing `card_approval_enabled` device setting. Preview
text respects `chat_preview`, and titles and generic bodies follow the device's Japanese/English
language choice. No iOS change is needed: ovis-ios `NotificationDestination` maps any notification
with route `dashboard` to the dashboard regardless of kind. Web push is skipped because
`server/push.ts` alerts are pane-scoped (`pane_id`/`tag`) with no small hook for project alerts.

## 2026-12-29: Card answers reserve a delivery path before sending

Card routing is opt-in per ask. A claim expires while the watcher looks up a lead, but a separate
durable start binds the answer to a pane before the watcher can send. Expiring a started claim would
allow the dispatcher to receive an answer the lead already received if the watcher lost its receipt.
The fallback records its own attempt before using the existing native queue for the same reason.
Fallback recovery reuses the native receipt to distinguish withdrawal from dismissal. After
receipt loss, retry requires affirmative evidence that the earlier attempt could no longer send
and wrote no text. The [watcher protocol](card-answer-routing.md) spells out reconciliation.

Consecutive native ask replies on the same pane share a queue row until its first claim. Each
request keeps a receipt for that row. This preserves the order of ordinary queue messages and leaves
typing authority, turn detection and release of the native queue with the existing pending delivery.
