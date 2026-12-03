### Fixed
- On a Mac, a chat message or typed line over 8 KiB no longer hangs on its way to herdr: the
  request was cut short at the unix socket's buffer and herdr never answered.
- On a Mac, a remote bridge registers under the herdr socket path the app looks for, and an
  Antigravity session's live history is read again instead of being reported unavailable.

### Maintenance
- The unit tests pass on macOS too: the CI browser lane's log timestamps and the self-hosted
  runner's env-file check no longer rely on GNU `date` and `grep`, and tests that stood in for
  Linux behaviour now set it up on both systems.
