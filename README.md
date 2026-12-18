# super-todo

A Databricks App (AppKit + React) that renders a kanban task board from the
Lakebase Postgres database shared with the **mainsail** app (ships-log
production branch, `ShipsLogDB`).

- The task population for the board comes from `user_tasks` rows for the
  signed-in user (matched by `x-forwarded-email` → `users.email`).
- The board layout, grouping, sorting, subtask inclusion, and filtering are
  driven by the `instructions` JSONB stored in `task_view_configs`, evaluated
  strictly per the **Task View Filter Specification v1**
  (`/Workspace/Users/ben@concordbusinessservicesllc.com/Task View Filter Specification.md`).
  Views that fail validation render a structured validation-error panel
  instead of a board.
- Views available to a user: `task_view_configs` rows where `is_global` or
  assigned through `user_task_views`.

## Data-access routes (server/routes/todo.ts)

- `GET /api/whoami` — resolves the signed-in user against the `users` table.
- `GET /api/views` — view configs available to the user, with validation status.
- `GET /api/views/:viewName/board` — evaluates the view and returns the board
  (columns + tasks), or the validation errors when the view is invalid.

## Local development

```
pnpm install
pnpm run dev
```

## Deploy

```
databricks apps deploy super-todo --source-code-path /Workspace/Users/ben@concordbusinessservicesllc.com/super-todo
```

The `postgres` app resource (Lakebase ships-log production branch) must be
attached to the app — see `databricks.yml`.
