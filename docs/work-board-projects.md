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

Put this optional `projects.json` in Ovis's state directory (`OVIS_STATE_DIR` when configured):

```json
{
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
