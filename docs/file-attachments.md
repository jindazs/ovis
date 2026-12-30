# File attachments API

Use the usual Ovis driving session for all requests, including through a Cloudflare proxy. Send the session cookie or the existing `Authorization: Bearer …` credential. Browser requests use the same origin as Ovis. A native client using a cookie without an Origin header sends `X-Herdr-Machine: 1`.

## Upload

Send one file per request. Pass its bytes as the request body with `Content-Type: application/octet-stream` and its UTF-8 percent-encoded filename in `X-Ovis-Filename` (for example, `report%20July.pdf`). The filename header is required. The server counts the actual bytes it receives, including when there is no `Content-Length`.

| Endpoint | Destination | HTTP 201 response |
| --- | --- | --- |
| `POST /api/pane/attachment?pane_id=<id>` | The pane's paste directory, normally `<pane cwd>/.ovis` | `{ "attachment": { "name": "...", "size": 1234, "path": "..." } }` |
| `POST /api/kanban/asks/attachment?id=<ask id>` | The configured projects root's `.ovis` or the server state directory's `.ovis` when the projects root is unknown | `{ "attachment": { "name": "...", "size": 1234, "path": "..." }, "ref": "..." }` |

`OVIS_PASTE_DIR` overrides both destinations. A pane with no known working directory uses the existing temporary paste directory. Ask files live outside a card's worktree so the same path also works for dispatcher fallback. Files have non-executable permissions and a unique `attach-<date>-<time>-<id>-<sanitized-name>` name. `name` is the sanitized filename without the generated prefix, `size` is in bytes, and `path` is absolute on the Ovis host. `ref` is an opaque reference scoped to the open ask. Completed uploads remain in the paste directory.

The default limit is 50 MiB (52,428,800 bytes) per file. The server's `OVIS_MAX_ATTACHMENT_BYTES` setting accepts a positive integer in bytes. Proxies may impose their own request limits. Clients may attach up to ten files to one message. Uploads above the file limit return HTTP 413 with `{ "error": { "code": "attachment_too_large", "message": "...", "max_bytes": 52428800 } }`. Authentication and access failures use the usual 401/403 responses. An unknown pane or ask returns 404, a closed or answered ask returns 409, and a missing or malformed filename or a body that disagrees with `Content-Length` returns 400.

## Send to the dispatcher

Upload against the selected dispatcher pane. Append one line per file to the chat text, each with `@` immediately followed by the returned absolute `path`. Use the usual pane send operation or WebSocket composer queue. For example, text may be:

```text
Please check this report.
@/Users/example/projects/.ovis/attach-20261229-150000-a1b2c3d4e5f6-report.pdf
```

## Answer an ask

Upload against the open ask, then include the returned references as `attachment_refs` in the usual answer request. Send distinct references, up to ten. An option, text, or at least one attachment is required.

```http
POST /api/kanban/asks/answer
Content-Type: application/json

{
  "id": 42,
  "revision": 0,
  "request_id": "0fe29980-618b-4bb3-9eb3-a0b49a904e1d",
  "text": "Please review the exported data",
  "attachment_refs": ["<ref from upload>"]
}
```

The normal answer response includes `ask.answer.attachments` with the saved `{ name, size, path }` entries. Invalid, foreign, or duplicate references return 400 with `invalid_attachment_refs`. Keep the request ID and references on a retry. The server appends the `@path` lines after the ask marker in the send text, including for card fallback. A lead watcher advertises `accepts_delivery_text` when claiming and uses `delivery_text` from the [card answer start response](card-answer-routing.md#kd-watcher-protocol).
