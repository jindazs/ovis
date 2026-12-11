# Native usage notifications with APNs

Ovis can monitor Claude and Codex subscription usage on the server and send alerts directly to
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
an authenticated owner session. Watching devices receive 403 for POST/DELETE. Portal visitors
and unsigned open-LAN callers cannot create registrations. Ownership follows Web Push: a paired
Ovis device owns its records; local/token/Tailscale owner sign-ins share the null owner. Knowing a
token does not allow modifying another owner's record. Revoking an Ovis device removes its APNs
registrations, and deliveries check that owner against the authoritative device registry.

| Method and path | Request | Response |
| --- | --- | --- |
| `GET /api/apns/status` | Optional `?token=<hex>` | `{configured, reason?, topic?, environments, registered?, devices?}` |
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
  "warning_percent": 90,
  "limit_enabled": true,
  "reset_enabled": false,
  "language": "en"
}
```

`warning_percent` must be an integer from 50 to 99; language is `ja` or `en`. Re-registering
replaces settings, rather than patching them. Registration works before APNs configuration exists
and reports `configured: false`. At most 20 tokens are stored; a new token beyond that receives
409 `device_limit` (existing tokens can still update). Test requests return 503 `not_configured`
when disabled and 429 `rate_limited` within ten seconds of the previous test for that token.
An unregistered token receives 404; another owner's record receives 403. Delivery failures are
returned as `delivered: false` with an HTTP status from APNs when available, without raw APNs text.

The native app should detect capability by checking that the `features` array in normal
`GET /api/health` contains `"apns_usage_alerts"`. This flag is present whether APNs is configured
or not; use `GET /api/apns/status` to check configuration and registration. Older servers lack
the flag and return 404 for `/api/apns/*`. There is no APNs WebSocket feature.

## Monitoring and delivery

The monitor starts while configured with at least one registration, immediately evaluates once,
then polls every two minutes. It calls `usage.report(false)`, respecting the existing cache and
provider backoff. It stops when the last registration is removed or the server shuts down.
Disabled notification settings still allow recording the usage baseline.

The evaluator mirrors OvisKit's D-027: Claude/Codex accounts in report order, the first `scope: null`
window of each `session`/`week` kind per account, with cycle state per provider/kind/account.
Account keys are stored only as the first 16 hexadecimal characters of their SHA-256 hash. Recorded readings (including statusline readings) are evaluated.
Warnings and limits are on by default, including on the first observation. Jumping straight to
100% emits only a limit, consuming the warning only when warnings are enabled. Disabled events
are not marked, so enabling mid-cycle can notify once. A failed/empty reading preserves baseline.
A cycle changes on a saved deadline crossing, a deadline extension of at least 30 minutes or a
usage drop of at least ten percentage points. Small deadline jitter preserves the original anchor;
a nearby future deadline prevents a false crossing. Each crossing is consumed once. Reset alerts
are eligible only during the observation discovering a cycle, and require the previous cycle to
have reached 100%, even if limit notifications were disabled then. Missed reset alerts are not
held for a later tick or settings change.

Older provider-wide cycle records are dropped on load because they cannot be attributed to an account.
Delivery marks are per token; cycle baseline and successful deliveries persist in
`apns-usage-state.json`. Registrations live in `apns-devices.json`. Both use atomic private writes
(0600 on POSIX). Malformed or untrusted private state fails closed rather than silently losing
registrations or delivery history. The delivery state uses token hashes, with no account names.

The sender reuses an HTTP/2 session per environment, closes idle sessions after a minute, sets
a ten-second request timeout and an expiration one hour ahead, and caches ES256 provider JWTs
for 50 minutes. A 403 `ExpiredProviderToken`/`InvalidProviderToken` regenerates the JWT once.
Network errors/timeouts, 429 and 5xx receive one retry after 250 ms. After that the event stays
undelivered: a later tick may retry while its warning/limit condition still holds. Reset eligibility
is limited to its discovery evaluation. APNs 410 `Unregistered` and 400 `BadDeviceToken` or
`DeviceTokenNotForTopic` remove the registration. A failed request never logs its raw error.

The alert payload has a default sound, `thread-id: usage`, and custom `route: dashboard`,
`kind: usage`, `provider`, `window`, and `event` fields. Its collapse ID is
`usage:<provider>:<window>:<event>`. English/Japanese text matches OvisKit, using the server's local
timezone for reset-credit expiry dates. No account name is sent. A test event has `kind: test`.
APNs acceptance is the delivery boundary, not proof the phone displayed the alert. A crash between
APNs acceptance and saving the successful mark can deliver again; collapse IDs help coalesce it.

Tests use runtime-generated throwaway P-256 keys, private temporary state and injected senders
or a loopback fake HTTP/2 server. They never contact Apple's APNs hosts.
