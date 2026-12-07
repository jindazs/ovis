### Added
- Home: a two-pane first screen with the work dashboard beside a chat with the dispatcher, side by
  side from 900px wide and switchable below that, with approval buttons and a combined usage card.
  Existing links land as before.
- Work board API: `PUT /api/kanban/projects/:project/request` stores a project's request summary,
  and card updates accept `awaiting_approval` and `approval_prompt`. `projects.json` may name the
  dispatcher pane.
