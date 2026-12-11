### Added
- Native clients can follow dashboard, conversation and send queue changes over one Server-Sent Events
  request (`GET /api/events`) instead of polling. Health advertises it as `change_events`.
