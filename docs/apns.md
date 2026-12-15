# Native usage, dispatcher and card notifications with APNs

Ovis can monitor Claude and Codex subscription usage, dispatcher replies and card approvals on the server and send alerts directly to
Ovis Remote (`com.jindazs.OvisRemote`). This is separate from Web Push and its relay. Without APNs
configuration the monitor is off; existing clients and Web Push keep working.

## Setup

1. In Apple Developer, open **Certificates, Identifiers & Profiles → Keys → +**, select
   **Apple Push Notifications service (APNs)**, and create/download an authentication key (`.p8`).
   Record its ten-character Key ID and your ten-character Team ID. Enable Push Notifications
   for the app's bundle identifier and use matching signing/provisioning in the iOS app.
2. Put the key outside **every Git checkout** and outside the Ovis application directory, in a
   private folder. For example, use `apns/AuthKey_XXXX.p8` within the **Ovis state directory**.
   That directory is `OVIS_STATE_DIR` when set, otherwise `$XDG_CONFIG_HOME/ovis` or
   `~/.config/ovis`. An existing installation can still use the legacy `herdr-web-ui` folder;
   use the state directory of the running server. Restrict the key to its owner:

   ```sh
   chmod 600 /absolute/path/to/ovis-state/apns/AuthKey_XXXX.p8
   ```

3. Create `apns.json` in that state directory. It contains paths and identifiers, never key material:

   ```json
   {
     "key_path": "/absolute/path/to/ovis-state/apns/AuthKey_XXXX.p8",
     "key_id": "ABCDEFGHIJ",
     "team_id": "0123456789",
     "topic": "com.jindazs.OvisRemote"
   }
   ```

   `topic` is optional and defaults to `com.jindazs.OvisRemote`. The key path must be absolute.
   Alternatively set all three of `OVIS_APNS_KEY_PATH`, `OVIS_APNS_KEY_ID`,
   `OVIS_APNS_TEAM_ID`, and optionally `OVIS_APNS_TOPIC`. A complete environment configuration
   overrides the file. The file is preferred: herdr plugin launches may not inherit shell variables.
4. Restart Ovis and read authenticated `GET /api/apns/status`. Expect `configured: true`.
   Register the phone's APNs token using the API below, then send a test.

TestFlight and App Store installations use `production`; an Xcode Debug build uses `sandbox`.
The server chooses Apple's host for each registration. The app must have APNs support and
notification permission. This server feature does not change the iOS app or its local alerts;
coordinate local usage alerts in the app to avoid duplicate local and remote notifications.

Never put the key, provider JWT, Ovis access credentials or device tokens in source control or
support logs. Setup and tests do not require sharing them. Status and logs expose no key/JWT
or token, and the HTTP request log records route templates without query values.

## Configuration failures

An invalid configuration disables APNs and logs only its reason code. An absent configuration
is silently disabled. Status includes the reason when disabled:

| Reason | Meaning |
| --- | --- |
| `not_configured` | No file and no environment configuration |
| `config_invalid` | Malformed/unreadable config, invalid identifiers/topic/path, or incomplete environment with no file |
| `key_unreadable` | Key metadata, real path or contents cannot be read |
| `key_not_regular` | Key is not a regular file; symlinks are refused |
| `key_owner` | Key is not owned by the server's user |
| `key_permissions` | Key has any group/other permission bits; use `chmod 600` |
| `key_in_repository` | Real path is inside the app root or any ancestor has a `.git` entry (file or directory) |
| `key_invalid` | Key cannot be parsed as an EC P-256 private key |

Windows skips Unix uid and permission-bit checks; protect the file using Windows ACLs.
All other checks still apply. Configuration is read at startup; restart after fixing it.

## API

Use the existing Ovis authentication and Origin rules. Mutations require a driving device or
an authenticated owner session. Watching devices receive 403 for POST/PATCH/DELETE and settings reads. Portal visitors
and unsigned open-LAN callers cannot create registrations. Ownership follows Web Push: a paired
Ovis device owns its records; local/token/Tailscale owner sign-ins share the null owner. Knowing a
token does not allow modifying another owner's record. Revoking an Ovis device removes its APNs
registrations, and deliveries check that owner against the authoritative device registry.

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /api/apns/status` | Optional `?token=<hex>` | `{configured, reason?, topic?, environments, registered?, devices?, settings?}` |
| `GET /api/apns/settings?token=<hex>` | Caller-owned token | `{settings}` |
| `PATCH /api/apns/settings` | `{token, settings: {…}}` | `{settings}` after merging supplied fields |
| `POST /api/apns/devices` | `{token, environment, bundle_id?, settings?}` | Status for this registration |
| `DELETE /api/apns/devices` | `{token}` | 204, idempotent |
| `POST /api/apns/test` | `{token}` | `{delivered, status?}`; only a caller-owned registered token |

Tokens are 64–200 hexadecimal characters, normalized to lowercase. `environment` must be
`production` or `sandbox`. If supplied, `bundle_id` must equal the configured topic (or the default
topic while unconfigured). Status reports only the caller's registration count and whether their
requested token (or any of their tokens when omitted) is registered; it never lists tokens.

All settings keys are optional; missing keys use these defaults:

```json
{
  "enabled": true,
  "warning_enabled": true,
  "warning_percent": 95,
  "warning_percents": [95],
  "all_accounts_only": true,
  "chat_enabled": true,
  "card_approval_enabled": true,
  "chat_preview": true,
  "limit_enabled": true,
  "reset_enabled": false,
  "language": "en"
}
```

`enabled` controls usage alerts. Chat and card approvals have independent switches. All use `language` (`ja` or `en`).
`warning_percents` takes one to three distinct integers from 50 through 99. The server sorts them
and returns their minimum as `warning_percent` for older readers. Supplying only that legacy field
sets a single warning, including when loading a saved 90% registration. A fresh registration
defaults to 95% to warn near exhaustion. POST replaces legacy fields with supplied values or
defaults, preserving omitted new fields (the array and the four new switches) on re-registration.

Status includes effective settings only for a specified token owned by the caller. Settings reads
and patches require the same access as registration. They return 403 `owner_only` without owner
access, 403 `forbidden` for another owner, or 404 `not_registered` for an unknown token.
PATCH rejects invalid settings with 400 `invalid_settings`.

Registration works before APNs configuration exists
and reports `configured: false`. At most 20 tokens are stored; a new token beyond that receives
409 `device_limit` (existing tokens can still update). Test requests return 503 `not_configured`
when disabled and 429 `rate_limited` within ten seconds of the previous test for that token.
An unregistered token receives 404; another owner's record receives 403. Delivery failures are
returned as `delivered: false` with an HTTP status from APNs when available, without raw APNs text.

Check the `features` array of `GET /api/health` for `apns_usage_alerts`, `usage_alert_settings`,
`chat_push` and `card_approval_push`. These advertise support even when delivery is disabled. Check configuration
and registration separately via status. Older servers may return 404 for unsupported routes.

## Monitoring and delivery

The monitor starts while configured with at least one registration, immediately evaluates once,
then polls every two minutes. It calls `usage.report(false)`, respecting the existing cache and
provider backoff. It stops when the last registration is removed or the server shuts down.
Disabled notification settings still allow recording the usage baseline.

For each healthy Claude or Codex account, the evaluator takes the first unscoped session and
week windows, including recorded readings. Missing or failed readings preserve the baseline.
Warnings and limits can fire on first observation. Each device tracks the highest consumed
threshold per account and window. A jump sends only the highest crossed threshold, consuming
everything below it. At 100% only a limit can fire. Disabled events do not advance the level.

A new cycle starts on crossing the saved deadline or extending it by at least 30 minutes.
Small deadline jitter preserves the original anchor and a nearby future deadline prevents a false
crossing. A drop of 50 points also counts, or ten points if either reading lacks a deadline.
This avoids repeated alerts when statusline and API readings alternate. Once the cycle advances,
each consumed threshold re-arms only at least five points below it (95% for the limit).
Reset alerts are per account, only on discovery, and require the previous cycle to have reached
100% even if limit delivery was disabled. Missed resets are never queued.

With `all_accounts_only`, another account of the same provider is spare only if healthy with
both session and week known and strictly below the threshold. Either exhausted window prevents
failover. A spare suppresses the event and consumes its mark immediately. With multiple accounts,
the last crossing uses group wording and the earliest future reset across the group. Simultaneous
crossings at the same threshold share a delivery. Single accounts keep individual wording.

## Dispatcher chat

The server follows session changes for a single configured or detected dispatcher. Missing or
ambiguous dispatchers never notify. First observation of each pane after startup silently sets
a baseline. Idle, done and blocked start a five-second timer. Further session changes keep
the original deadline while the same dispatcher remains at rest. A dispatcher change,
disappearance or return to work cancels pending delivery.
At expiry the dispatcher and status are checked again. Only the latest assistant turn is eligible,
so a user message or empty conversation cannot trigger an alert. The server saves the turn revision
before sending, retaining up to 16 panes in `apns-chat-state.json` without transcript text.

Chat uses collapse ID `chat:dispatcher`, default sound, thread ID `dispatcher-chat` and category
`DISPATCHER_CHAT` or `DISPATCHER_APPROVAL`. Custom fields are `kind: chat`, `route: chat`,
`url: ovisremote://chat` and `pane_id`. Approval pushes include `approval: {pane_id, revision}`
for `POST /api/pane/approval`. The client adds decision, request ID and locale. Preview shows
the first non-empty line or the approval request, truncated after 80 characters with an ellipsis.
Disable `chat_preview` to send generic text and omit all reply and approval text from the payload.

## Card approvals

At startup and after board changes the server waits two seconds, then checks the latest cards.
Further changes keep the same deadline. A card must still be awaiting approval with no decision
for its current revision. Decisions and cancellations send nothing. The first check without
`apns-card-state.json` silently records pending requests. Later checks save new revisions before
delivery, keeping up to 200 card IDs and revisions across restarts and pruning removed cards.

Each device with `card_approval_enabled` gets one alert per pending revision. The collapse ID is
`card-approval:<id>:<revision>`, thread ID `card-approval-<id>`, category `CARD_APPROVAL` and sound
`default`. Custom fields are `kind: card_approval`, `route: dashboard`, string `card_id` and integer
`approval_revision`. Preview shows the project when known and the first non-empty prompt line
or short card title, truncated after 80 characters with an ellipsis. Disable `chat_preview`
to send generic text without the project, prompt or title.

## Persistence and transport

Older provider-wide cycle records are dropped on load because they cannot be attributed to an account.
Version 2 of `apns-usage-state.json` migrates prior limits to 100 and warnings to the saved
usage rounded down and capped at 99, retaining the cycle. Baselines and suppressed marks persist
before delivery, successful marks after acceptance. Account keys use the first 16 hexadecimal
digits of SHA-256. Registrations live in `apns-devices.json`. All files use atomic private writes
(0600 on POSIX). Malformed or untrusted private state fails closed rather than silently losing
registrations or delivery history. The delivery state uses token hashes, with no account names.

The sender reuses an HTTP/2 session per environment, closes idle sessions after a minute, sets
a ten-second request timeout and an expiration one hour ahead, and caches ES256 provider JWTs
for 50 minutes. A 403 `ExpiredProviderToken`/`InvalidProviderToken` regenerates the JWT once.
Network errors/timeouts, 429 and 5xx receive one retry after 250 ms. After that the event stays
undelivered: a later tick may retry while its warning/limit condition still holds. Reset eligibility
is limited to its discovery evaluation. APNs 410 `Unregistered` and 400 `BadDeviceToken` or
`DeviceTokenNotForTopic` remove the registration. A failed request never logs its raw error.

The usage alert payload has a default sound, `thread-id: usage`, and custom `route: dashboard`,
`kind: usage`, `provider`, `window`, `event`, and `scope` (`account` or `all_accounts`) fields.
Warnings include numeric `threshold`. The collapse ID is `usage:<provider>:<window>:<event>[:<threshold>]`,
with the suffix only for warnings. English/Japanese text matches OvisKit, using the server's local
timezone for reset-credit expiry dates. No account name is sent. A test event has `kind: test`.
APNs acceptance is the delivery boundary, not proof the phone displayed the alert. A crash between
APNs acceptance and saving the successful mark can deliver again; collapse IDs help coalesce it.

Tests use runtime-generated throwaway P-256 keys, private temporary state and injected senders
or a loopback fake HTTP/2 server. They never contact Apple's APNs hosts.
