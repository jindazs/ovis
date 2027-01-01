# Work board projects

Dashboard opens in **Projects**. **Active projects** includes every project with at least one
open card: parking, active or done. Projects with only closed cards stay in **Other projects**.
Rows are ordered by tier: attention (needs input, stopped), in progress (review, working, usage
limit), waiting to close (done), then not started (parking). Within the first two tiers the listed
state order is preserved; rows of the same state are newest update first. Panels sort by each
tier's count in that same order, descending, then by name.

Done rows show **Waiting to close** with a medium badge using done text and a light tint; parking
rows show **Not started** with dim text and a thin border, without fill. Attention retains the
strongest badge and panel accent. Panels without attention or in-progress rows use a medium
accent when waiting to close, or a subdued accent when all rows are not started. Rows show start
and resume times, a progress summary and an Open workspace action only when the pane exists.
Parking rows show **Added … ago** and receive no card progress or git probes. Expand **Project
details** for branch, merge and service information; these project-level reads remain available.
Server project counts and the representative card still describe only active work, excluding
parking and done.

**Other projects** lists compact git and service facts with safe Open actions; it starts expanded
when no projects have open cards, including when all cards are closed. Switch to **Work** for the
existing status groups, dispatcher filter and progress files. Parking cards never enter Work's
groups, counts, dispatcher filtering or fallback, or empty-state calculation. Done keeps its
existing **Done** label there. The browser remembers the view choice.

Projects are discovered from main-checkout herdr workspaces, card repository roots and optional
configuration. Linked worktree workspaces do not add separate projects. Real paths deduplicate
symlinked checkouts. Configured names take precedence over workspace labels and directory names.
Missing paths stay visible but receive no git or service probes.

Home can also show open Organization delegations separately from project and card counts.
Set `organization.db_path` to the local SQLite file in the same `projects.json` to enable
read-only checks against herdr. Home confirms a run only when its pane has a foreground
`work_sessions.py` process with that run’s exact `work-sessions/<run ID>` path in its arguments.
If the run log says a run is active but this evidence is missing, Home puts it under
**Needs check / stopped**. Omit the key to hide the section. There is no default path.

Put this optional `projects.json` in Ovis's state directory (`OVIS_STATE_DIR` when configured):

```json
{
  "organization": { "db_path": "~/projects/organization/data/organization.sqlite3" },
  "dispatch_config": "~/projects/kanban-dispatch/kd.config.json",
  "projects": {
    "ovis": {
      "path": "~/projects/ovis",
      "summary": "Browser dashboard for herdr workspaces",
      "base_branch": "main",
      "testflight": false,
      "services": [
        {
          "name": "Ovis dev",
          "command": "bun run dev",
          "port": 5173,
          "ui_url": "http://127.0.0.1:5173/",
          "public_url": "https://example.ts.net:8443/"
        },
        {
          "name": "API",
          "description": "bun run server",
          "health_url": "http://127.0.0.1:7317/api/health"
        }
      ]
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| `dispatch_config` | Optional kanban-dispatch config path; `~` expands to the home directory. Only each project's `path` and `testflight` are imported. |
| `projects` | Project names mapped to configuration. Entries override or extend imported entries by name. |
| `path` | Main repository checkout path; required unless inherited. `~` expands here too. |
| `summary` | Optional string, trimmed; empty means none. Over 120 Unicode code points is truncated to the first 119 plus "…". Non-string values cause `config_error`. Not imported from `dispatch_config`. |
| `base_branch` | Optional branch for the last-merge line. Defaults to origin's default branch, main, master, then current branch. |
| `testflight` | Boolean badge; defaults to false. |
| `services` | Optional declared services; this array replaces an inherited array. |
| Service `name` | Required nonempty display name; an unnamed service is omitted. |
| `command`, `description` | Optional display text. Commands are never executed. |
| `port` | Integer 1–65535; TCP probe connects to 127.0.0.1 with a one-second timeout. |
| `health_url` | HTTP(S) GET probe, preferred over port; 1.5-second timeout, no redirects. Any response below 500 means running. |
| `ui_url` | HTTP(S) UI address; independent of the health probe. |
| `public_url` | Preferred HTTP(S) Open address for every client. |

Invalid URL schemes and ports are dropped with a service error. A service without a health URL or
port has unknown status. Missing configuration is fine; invalid JSON is reported as `config_error`
and does not hide discovered projects. An unreadable dispatch file is reported while explicit
projects remain available. Configured URLs and text appear in the response: keep credentials out
of configuration.

On macOS and Linux, read-only `lsof` scans find TCP listeners and their process working directories.
A process in a main checkout or one of its `git worktree list` checkouts (including subdirectories)
becomes a detected service, unless a declaration already names its port. Windows skips discovery.
Missing tools and scan failures leave declared services usable. Listener scans and existing
Tailscale configuration reads are cached for ten seconds; concurrent dashboards share the reads.
Service probes run at most four at a time across the dashboard. Port reachability does not prove
that a detected process speaks HTTP.

**Open on a phone:** `public_url` wins, followed by a non-loopback `ui_url`. A loopback UI uses an
existing root HTTPS proxy from `tailscale serve status --json` for that port, retaining the UI path,
query and fragment. Otherwise only a direct local client can open it. Remote clients see a disabled
Open button and **Opens on this PC only**. Detected ports use a loopback HTTP address under the same
policy. A health URL alone does not create an Open URL.

Ovis never starts services, exposes ports or creates proxies. Development servers often have no
authentication; configuring Tailscale Serve remains the user's decision. These extra reads happen
only while polling `GET /api/kanban/dashboard`; the board's `GET /api/kanban` remains lightweight.

Each project in `GET /api/kanban/dashboard` has `parked`, a list of every owned card in the
`parking` column, newest update first, with no limit:

```json
"parked": [
  { "id": "ddda153d-…", "title": "[Knolba][パーキング] Offline sync", "short_title": "Offline sync",
    "created_at": 1796000000000, "updated_at": 1796100000000 }
]
```

`short_title` is the title without leading `[…]`, `［…］` or `【…】` groups (`parkingTitle` in
`shared/kanban.ts`), or the trimmed title when nothing else remains. Times are epoch ms. Clients
that predate the field ignore it; clients should treat a missing `parked` as empty. Parking cards
still appear in `entries` with state `parking`, as before. `last_activity_at` no longer counts
parked cards (see Home).


## Dispatcher identification

`GET /api/kanban/dashboard` includes `dispatcher`: its state, selected pane and workspace IDs,
projects root, candidates (pane and workspace IDs, label and agent status), and source (`config`
or `auto`). To choose explicitly, add this optional top-level field to `projects.json`:

```json
{
  "dispatcher": {
    "pane_id": "wExample:p1",
    "workspace_id": "wExample",
    "cwd": "~/projects"
  }
}
```

All three fields are optional strings. `pane_id` takes precedence. Otherwise `workspace_id`
selects that workspace's Claude pane, preferring its original root pane (`<workspace>:p1`) when
several Claude panes exist. If the root is gone, the first surviving Claude pane in numeric pane-ID
order is used. An explicit pane or workspace that cannot be found returns `missing`; a selected
configured pane returns `configured`. Invalid dispatcher types set `config_error` while preserving
valid project definitions.

Without a pane or workspace selection, Ovis looks for Claude panes whose `cwd` (or `foreground_cwd`
when cwd is unavailable) resolves to the projects root. `dispatcher.cwd` overrides that root.
Otherwise the root is the grandparent directory of the real `projects.json` file, following
symlinks; if that file cannot be resolved, the grandparent of `dispatch_config` is used when
available. For example, a link to `~/projects/kanban-dispatch/ovis-projects.json` selects
`~/projects`. No inferred root or no automatic match returns `none`; one automatic match returns
`detected`; multiple matches return `ambiguous` with all candidates and no selection. A cwd override
uses source `config`, returning `configured`, `missing` or `ambiguous` by the same match count.
Discovery reads the snapshot and paths only; it never sends input or launches an agent.

## Request summaries and approval waits

The dispatcher reports what it was asked and what waits for approval; Home shows both.

- `PUT /api/kanban/projects/<name>/request` with `{"summary": "..."}` stores one line (trimmed,
  newlines joined, at most 300 characters) for the project name shown on the dashboard. An empty
  summary clears it. Names are URL-encoded and cannot contain `/`. At most 100 are kept.
- `POST /api/kanban/update` with `{"id", "awaiting_approval": true, "approval_prompt": "..."}`
  marks an open card as waiting for approval (prompt at most 200 characters);
  `"awaiting_approval": false` clears both. Closing a card clears them too.

Both use the same authentication as the rest of `/api/kanban`.

## Home

Dispatcher chat opens at the newest message on first show, when opening the Chat tab on narrow
screens, after reload, and when returning to the app. It follows new output while you are at the
bottom. Scrolling up stops following and shows Jump to latest; pressing it returns to the bottom
and resumes following. Height changes from history or images keep the chat at the bottom while
following.

Dispatcher chat accepts pasted, dropped or picked PNG, JPEG, GIF, WebP and HEIC/HEIF images.
Use Attach images to choose photos or files (up to 100 per add, 32 MB per file). Thumbnails
show upload progress; remove a failed image before sending. Send queues image mentions in
attachment order followed by your text, and images can be sent alone. Draft text and images
stay with each dispatcher when you switch or leave Home, and remain after a failed send.
Leaving or reloading never resumes automatic delivery. Approve/Hold sends only its approval
message and keeps attachments.

Messages accepted while the dispatcher works appear after the conversation as pending bubbles,
including image `@paths` and approval/hold text as sent. Your connection's rows use the pane screen's
Send now, Discard and Edit actions. Edit withdraws the queued item before restoring its text to
Home's draft. Delivery removes the pending row; the recorded user turn supplies the conversation
bubble. On narrow screens the Chat tab shows a queue count separately from its unread dot.

The bridge's list also shows rows owned by other connections, without actions. Reload does not
transfer ownership: saved own copies follow the pane screen's held/uncertain review rules, and
server-only rows are read-only. Pending records and reconnect receipts have bounded retention;
local recovery copies do not prove that the bridge still has a message queued.

The dispatcher requests chat approval by ending its message with a line starting with
`【承認依頼】` followed by the request (optional leading spaces or tabs are accepted).
Approve/Hold buttons appear only for a marker in the latest answer when the dispatcher is
idle, done or blocked. The request is trimmed, trailing `？?。.!！` punctuation is removed,
and it is cut to 200 characters with `…` appended when cut; an empty request shows no buttons.
A press sends `I approve (request)` or `Please hold (request)`, localized to the UI language,
using that request text. The buttons disappear for that answer after a successful press and
return for a new answer with a marker.

Home's Project column shows the project name. Status shows the current request, open cards,
parked cards and recent closed cards in that order. Each recent line includes its title and close
date.

A parked card is any card in the `parking` column: one that was never started. Title or note
markers such as `[パーキング]` or `【パーキングロット: …】` are not used to decide it. The parked
block uses the small text size. Its titles use the normal text color, while its heading and
**n more** stay muted. It shows **Parked (n)** (パーキング (n)), then the first three parked titles, newest
update first, without their leading bracket prefixes (`[Knolba][パーキング] Foo` shows as `Foo`;
the full title is the tooltip). With more than three it adds **n more**, which lists the rest.
Pressing a parked title opens the work board's Board view on the card's column (Parking, or
wherever it has moved since), scrolled once to that card with its note, and highlights it.

Activity is the latest creation, update, start or close timestamp across all cards owned by the
project, including closed cards older than 30 days, or the current request's update timestamp.
A card still in the `parking` column does not count: parking ideas are for later, so adding or
editing them does not change a project's activity. They decide its group instead (below).
Ownership matches a card's real repository path or its source workspace among the project's
main-checkout workspaces.

Rows appear in three groups, in this order:

1. **Working** (作業中): projects with at least one open card. They are ordered by their most
   urgent card: awaiting approval, stopped, ready for review, working, then waiting to close. Ties
   go to the newest activity, then the project name. Open cards keep a project unfolded
   regardless of age.
2. **Parked** (パーキングあり): projects with no open cards but at least one parked card. The
   project with the newest parked-card update comes first, then project name for ties. These
   never fold, however long the project has had no activity.
3. **Other** (その他): every other project. Projects active within 30 days come first, newest
   activity first, then project name. Projects with at least 30 days without activity (exactly
   30 days included), or with no activity at all, fold under **No activity for 30+ days**.

The unfolded rows share one table. A thin, muted heading row names each group, but only when
the table shows more than one group. Folded rows have no group headings.

### Native Home queue API

`GET /api/pane/pending?pane_id=…` uses the same authentication and access checks as the
conversation read (read-only viewers may read it) and returns `Cache-Control: no-store`:

```json
{
  "pane_id": "workspace:pane",
  "messages": [
    {
      "id": "opaque-pending-id",
      "request_id": 42,
      "text": "@/path/image.png Please review",
      "state": "queued",
      "created_at": "2026-12-01T00:00:00Z"
    }
  ]
}
```

`messages` contains all `PendingMessage` rows the bridge retains for that pane, across owners,
in queue order, with the existing optional error/waiting/sending fields. The list grants no
connection ownership or input permission. A missing `pane_id` is refused; older servers return
404, so clients fall back to their own WS/store rows. Read the list after each conversation poll
or `conversation-changed`, and after an own `pending-messages` frame. Delivery and list reads use
the pane's existing serialization lane. An empty list does not settle a saved own copy: only its
exact receipt does.

Native Home sends through the existing WS `submit` with `delivery: "queue"`, retains its own
`pending-messages` state and exact removal receipts, and invokes `pending-action` with
`action: "steer"` for Send now or `action: "discard"` for Discard. Edit uses discard with
`withdrawal_only: true` and restores text only on the matching `removed` entry with
`outcome: "discarded"`, never just an `ok` result. These actions require the original connection's
ownership; another device cannot change its rows. The attach lease,
turn gate, stable resend IDs and held-receipt rules remain unchanged. Servers that list `pane_send` also
accept the HTTP send below; the WS path above is unchanged for clients that keep using it.

### Revision-bound approvals over HTTP

`GET /api/health` advertises `kanban_approval` and `pane_approval` in `features`.
Older servers lack these capabilities and return 404 on these paths; native clients can fall
back to their existing text-send flow. Existing board, update, conversation and pane-send
contracts remain compatible.

Cards add `approval_revision` (a non-negative integer, default 0 for old files) and
`approval_decision` (default null). The revision increases once whenever a store change actually
changes `awaiting_approval` or `approval_prompt`, including update, close and sweep. An accepted
approval records `{decision:"approve"|"hold",revision,decided_at,request_id}`; `decided_at` is epoch
milliseconds. Recording a decision neither changes the revision nor clears `awaiting_approval`.
The dispatcher clears it through `kd approval --clear` as before.

```http
POST /api/kanban/approval
Content-Type: application/json

{"id":"card-id","revision":3,"decision":"approve","request_id":"phone:43","dispatcher_pane_id":"workspace:p1","locale":"en"}
```

`id`, integer `revision`, `decision` and `request_id` are required. The request ID has the same
1–128 character rules as pane/send. Optional `locale` accepts `en` (default), `ja`, `ko` or `zh`.
Malformed input returns 400; an absent card returns 404 `card_not_found`. A card that is no longer
awaiting approval or has another revision returns 409 `stale_approval`, without sending.

The dispatcher is resolved with the dashboard's snapshot, canonical paths and project config.
Configured/detected selection rejects a different `dispatcher_pane_id` with 409
`dispatcher_mismatch`. Ambiguous selection requires a candidate's pane ID or returns 409
`dispatcher_ambiguous`. No dispatcher or a missing configured pane returns 409
`dispatcher_not_found`. The project name uses the dashboard's project assignment and overrides,
without any extra git or service scans. For an unassigned card it falls back to its source
workspace label, then repository basename, then source/workspace ID, then an empty name.

The text is the existing translated Web template (`[{project}] Approve {title}` or
`[{project}] Hold {title}`), followed by the untranslated ` [card:<id>]` suffix. Delivery uses
pane/send's exact internal queue implementation with `request_id: "kanban-approval:<request_id>"`.
An accepted `sent`, `queued` or `held` result is recorded. Refused, uncertain and failed sends
record nothing. A 200 response contains `{card,send,dispatcher_pane_id}` with the native
`PaneSendResponse`. A replay of the recorded request ID adds `duplicate:true` and uses the
original send receipt while available. After receipt eviction or restart it returns the recorded
card decision and `duplicate:true`, omitting `send`: it never invents a delivery receipt or sends
again. Replay precedes stale-request and dispatcher checks: it still succeeds after kd clears
`awaiting_approval` or the dispatcher disappears. The original dispatcher target is retained
with the in-memory decision; after restart, a replay without a supplied target may return
`dispatcher_pane_id:null`. The recorded decision proves acceptance, not current queue state or execution.
Approval revision changes and recorded decisions both fire the card store's change listener,
which reaches native subscribers as `dashboard-changed` on `GET /api/events`.

An approve is final for a revision: another request ID returns 409 `already_decided`. Hold may
be followed by approve with a new request ID; another hold returns `already_decided`. One
approval runs per card: the same request ID shares its response, and another gets 409
`approval_in_flight`. `request_id_conflict` maps to 409 and other pending-input errors to 503.

The newest `GET /api/pane/conversation` answer adds
`approval_request: {text,revision} | null`. Detection matches the Web's explicit `【承認依頼】`
marker on the latest assistant turn while the current agent status is idle, done or blocked.
The revision is FNV-1a 64-bit hex over UTF-8 `${turn.ts ?? ""}\n${turnText(turn)}`; it is
independent of paging indices. The ETag includes the approval revision or `none`, so status
changes that hide the request invalidate it too. Requests with `before`, `from` or `history_id`
omit the field. A nonempty `since` delta contains the newest turn, so approval detection reuses
that turn and its reader's snapshot without another read. An empty delta uses a separate
latest-window read with `prompts:1`, so its approval value still reflects the newest turn.
That fallback is not guaranteed to avoid parsing: file-backed page caches are keyed by source,
path, bounds and prompt count and invalidated by the transcript signature. The one-prompt
window can miss the cache on its first read or after changes; a hit reuses parsed turns but
still does the reader's snapshot, transcript resolution and file checks. Other transcript
backends use their own reader caches. The extra read is limited to empty deltas.

```http
POST /api/pane/approval
Content-Type: application/json

{"pane_id":"workspace:p1","revision":"0123456789abcdef","decision":"hold","request_id":"phone:44","locale":"ja"}
```

The server first looks up the namespaced pane-send receipt. A retry whose receipt is still
available returns `{send,approval_request,duplicate:true}` without sending, even if the request
has disappeared or the agent is working. `approval_request` is the current request or null
(also null if it cannot currently be read). Without a receipt the server recomputes the latest
request and returns 409 `stale_approval` without sending if it is absent or its revision differs. Otherwise it sends the translated `I approve ({request})` or
`Please hold ({request})` through the same queue implementation, namespacing the request ID as
`pane-approval:<request_id>`. A 200 response is `{send,approval_request}`. Validation, pending-input
errors and send states follow the card endpoint. Both POST endpoints require authenticated
drive access, just like pane/send. Clients never resend automatically: on an unknown/failed
outcome the Web retains the equivalent old text in its draft. On `stale_approval` or
`already_decided` it refreshes without adding a draft.

### Native chat send over HTTP

Clients detecting `pane_send` in `GET /api/health` → `features` may send without a WebSocket:

```http
POST /api/pane/send
Content-Type: application/json

{"pane_id":"workspace:pane","text":"Please review","request_id":"phone:42","delivery":"queue"}
```

`request_id` is 1–128 ASCII letters, digits, `.`, `_`, `:` or `-`. `delivery` defaults to
`immediate`; `queue` sends now if free with no older turn/queue gate, otherwise waits for the
pane's next turn end; `hold` always waits for an explicit Send now. Agent-only semantics are
always implied (`agent_only: true` is optional). Text uses the chat composer's canonical rules:
nonempty after normalization, at most 20,000 characters, no terminal control/paste markers.
A missing agent is refused; text is never sent as a shell command.

A booked request returns HTTP 200, for example:

```json
{
  "ok": true, "request_id": "phone:42", "pane_id": "workspace:pane",
  "state": "queued", "duplicate": false, "pending_id": "opaque-pending-id",
  "pending": {
    "id": "opaque-pending-id", "request_id": -2, "client_request_id": "phone:42",
    "text": "Please review", "state": "queued", "agent_only": true,
    "created_at": "2026-12-11T00:00:00Z"
  }
}
```

Response states are `sent`, `queued`, `held`, `refused` (nothing typed) or `uncertain` (input
may have been partially delivered). `sent` means input was committed to the agent, **not that
the agent executed the request or finished a turn**. A queue sent immediately also has
`typed_now: true`; sends may include `sending_at`, `turn_id` and `receipt`. Refusals/uncertain
outcomes include `code` and `message`. Never automatically resend an uncertain outcome.
Validation errors return HTTP 400 with `{error:{code,message}}` before booking.

The key is `(pane_id, request_id)`. Retries with the same normalized text and delivery get the
original response snapshot with `duplicate: true`, including concurrent retries. A replay does not
refresh the row state: use GET pending for its current state. Changed text
or delivery gets HTTP 409 `request_id_conflict`. Settled receipts are kept for 30 minutes, up to
1024 entries, evicting the oldest settled first; in-flight entries are never evicted (a full book
of in-flight sends refuses new bookings with HTTP 503). HTTP abort does not cancel a booked send.
Receipts and pending text are in memory only. A server restart loses them; after restart or
receipt eviction a retry may be a new send. Check the conversation and pending list first.

REST pending rows are bridge-owned, with optional `client_request_id`; their numeric `request_id`
is generated by the bridge and retains its presentation meaning. They appear in GET pending and
are broadcast/replayed to every attached interactive Web connection. REST queues may deliver
automatically after the native client disconnects: the request explicitly authorized deferred
input. The row stays pinned to its agent identity; a changed target holds it, and so does a
pane-wide hold (the pane's terminal attach restarting or the pane moving), also one that comes
while the row is being sent or while its request is still deciding: such a row is never queued
again by itself. After 30 minutes
queued rows become `held` with `rest_queue_expired`, and require Send now or Discard.

```http
POST /api/pane/pending/action
Content-Type: application/json

{"pane_id":"workspace:pane","pending_id":"opaque-pending-id","action":"discard"}
```

Native `steer` sends a REST row now, using the guarded pending dispatcher; `discard` removes an
unsent REST or first-message row. Success is `{ok:true,pending_id,outcome:"sent"|"discarded"}`.
A WS-owned row returns HTTP 403 with `ok:false,code:"pending_not_owned"`; uncertain rows return
`ok:false,code:"pending_uncertain"`. `withdrawal_only:true` is optional on discard for Edit.
An attached interactive Web connection may Send now/Discard/Edit REST rows using existing
`pending-action`; Web Send now uses that acting connection's own lease. Existing WS sends and
first messages retain their ownership, turn-gate and disconnect behavior. HTTP steer applies
to REST rows; first messages can only be discarded over HTTP.

Both HTTP mutations use existing authentication, same-Origin, machine-header and watch-device
checks; watch devices may read the pending list but cannot mutate it. Detect `pane_send` in the
`GET /api/health` response's `features` array before using the endpoints. Older servers omit the
capability and return 404 for the new mutation endpoints. Clients without it may continue WS `submit`/`pending-action` with their existing connection-owned rows.

### Delete an unsent pane attachment

`POST /api/pane/image/delete` accepts `{ "pane_id": "w1:p1", "path": "/project/.ovis/paste.png" }`.
It uses the same authentication, driving role, origin and read-only rules as `POST /api/pane/image`.
A successful removal returns `{ "ok": true, "deleted": true }`. A recorded file already missing,
including a repeated delete, returns `{ "ok": true, "deleted": false }`. Removing an attachment
with x requests cleanup without delaying the UI; sending a message keeps its attachment files.
An upload that finishes after x is also cleaned up. Cleanup failures only produce a console warning.

Only paths recorded by this server's pane upload endpoint may be deleted. Kanban images and
terminal-driver uploads are excluded. The recorded pane ID must match; a pane may already have
closed, so deletion does not query herdr. The absolute, normalized path must have no `..` segments,
its parent must equal the directory recorded at upload time, and neither that directory nor the
file may be a symlink. The file must be regular and resolve directly inside the recorded directory.
`.gitignore` and `progress.md` are always protected. The recorded directory is normally the pane's
`.ovis/`, or the configured paste directory. Refusals leave files untouched.

Errors use `{ "error": { "code": "…", "message": "…" } }`:

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `missing_pane_id` | The pane ID is missing, empty or not a string. |
| 400 | `invalid_path` | The path is missing, malformed, protected, outside its recorded parent, a symlink or not a regular file. |
| 400 | `invalid_json`, `invalid_body` | The body is not JSON or not an object. |
| 400 | `method_not_allowed` | Use POST. |
| 403 | `image_other_pane` | The upload belongs to another pane. |
| 404 | `image_not_uploaded` | The path has no retained upload record. |

Authentication and read-only failures follow the existing upload endpoint. The server keeps at
most 1,000 records, including deletion receipts, for seven days from upload, dropping expired and
oldest records on load and save. Records live in memory and in an atomically replaced, mode-0600
`pasted-images.json` in the server state directory. Missing or corrupt registries grant no deletion
rights. A receipt replaces the active upload record and never authorizes deleting a new file at the
same path. After a receipt expires or is evicted, another delete returns `image_not_uploaded`.

Full-access callers can detect support by checking that `features` in normal `GET /api/health`
contains `"pane_image_delete"`. A 404 at the new endpoint is also compatible with an older server; web clients
silently accept it. The existing upload response remains `{ "ok": true, "path": "…" }`.

## APNs usage notifications

Native clients can detect direct APNs usage alerts when the `features` array in normal
`GET /api/health` contains `"apns_usage_alerts"`. The flag is present even before APNs is configured.
Older servers lack the flag and return 404 for `/api/apns/*`.

- `GET /api/apns/status`: read configuration and the caller's registration status.
- `POST /api/apns/devices`: register a token and usage alert settings.
- `DELETE /api/apns/devices`: remove a registration.
- `POST /api/apns/test`: test delivery to a caller-owned registered token.

These routes use the existing authentication gate; mutations require drive access. Registration
is accepted before configuration exists. See [APNs setup and API](apns.md) for private key setup,
environments, request bodies, account-scoped monitoring and delivery policy.

## Change events

Native clients that do not keep a `/ws` attach open can learn when to refetch from one HTTP request,
instead of polling the dashboard every 30 s and an open chat every 3 s. Support is advertised when
the `features` array in normal `GET /api/health` contains `"change_events"`; an older server lacks
the flag and answers 404 at the endpoint, and the client keeps polling. A client that also sends
over HTTP checks `"pane_send"` in the same array, and dedicated card/chat approvals check
`"kanban_approval"` and `"pane_approval"`. Approval revision and decision changes emit
`dashboard-changed` through the card store listener. Clients should keep polling as a slower
fallback while a stream is open, too.

```
GET /api/events?topics=dashboard,conversation,pending&pane_id=w1:p1&pane_id=w1:p2
Accept: text/event-stream
```

- Authentication is the same as `GET /api/kanban/dashboard` and `GET /api/pane/conversation`
  (token, device cookie or Bearer). A read-only viewer (a watching device) may subscribe. The route
  is registered as a dispatch read, so an account's device reads it as it reads the dashboard.
- Access to each `pane_id` follows the same gate as `GET /api/pane/conversation` and
  `GET /api/pane/pending`: access is decided per server, not per pane (no per-pane access list
  exists), so a caller that may read those routes may follow any pane through this stream. A stream ends when what
  let it in ends: a revoked device, a lock that refuses its grant, a blocked tailnet node.
- `topics` is a comma-separated list (or repeated) of `dashboard`, `conversation` and `pending`;
  omitted means all three. Any other value is `400 invalid_topics`.
- `pane_id` is repeated, at most 16 (`400 too_many_panes`), each nonempty and at most 128
  characters (`400 invalid_pane_id`). Per-pane topics tell only the listed panes; without a
  `pane_id` a stream gets only `dashboard-changed`. Following a pane's conversation keeps it
  watched on the server, as `/ws` `conversation-watch` does, until the stream ends.
- At most 32 streams are open at once; one more is `503 too_many_event_streams` with
  `retry-after: 30`.
- Responses carry `content-type: text/event-stream`, `cache-control: no-store` and
  `x-accel-buffering: no`, so `tailscale serve` and Cloudflare Access pass events through
  unbuffered. Bun's idle timeout is lifted for the stream, and a `: keep-alive` comment comes every
  20 s.

The stream starts with `retry: 3000`, then a `ready` event with the current signatures. Every event
has an increasing `id:` within its stream. Ids are not replayed: `Last-Event-ID` is ignored, and a
client that reconnects refetches what it shows, then compares the next signatures with `ready`'s.

| Event | Data | Refetch |
| --- | --- | --- |
| `ready` | `{ topics, dashboard: { signature } \| null, conversations: [{ pane_id, signature \| null }], pending: [{ pane_id }] }` | nothing, or everything after a reconnect |
| `dashboard-changed` | `{ signature }` | `GET /api/kanban/dashboard` |
| `conversation-changed` | `{ pane_id, signature }` | `GET /api/pane/conversation` |
| `pending-changed` | `{ pane_id }` | `GET /api/pane/pending` |

Events carry no content. `dashboard-changed` follows every saved board change (a card added,
changed, moved, closed or deleted, its approval wait, its images, a project request) and every
session change `/ws` tells as `session-changed`, `pane-status` or `pane-exited`. Its signature is
`<boot id>:<revision>`: it changes with each of those changes, also while no stream is open, and
after a restart. `conversation-changed` comes from the same source as the `/ws` frame of that name
and carries the same signature; a `ready` signature is `null` until the server has read the pane's
conversation once. `pending-changed` follows each change to the pane's send queue (queued, sent,
held, edited, discarded), whoever owns the row: a `/ws` connection's rows, a create request's first
message, and native REST rows (`POST /api/pane/send`, `POST /api/pane/pending/action`, and their
30-minute expiry to held). An approval answered through the board's approval state is a board
change, so it arrives as `dashboard-changed`. Changes within 250 ms are told once per event and
pane, with the latest signature. A client that stops reading is dropped after 64 KiB queue up.

The types are `ChangeEventTopic`, `ChangeEventName` and `ChangeEventPayloads` in
`shared/protocol.ts`. SSE was chosen over another WebSocket because one plain GET works through
the HTTP proxies in front of Ovis, needs no attach, and reconnects on its own in every client;
the existing `/ws` frames are unchanged.
