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
