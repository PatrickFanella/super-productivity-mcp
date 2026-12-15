# Super Productivity v20.3 update

## Why

The suite targets v20.0.0. Releases v20.1.0 to v20.3.2 added writes the suite
does not offer or still refuses. Existing tools should reach them without
changing tool names or defaults.

## What changed upstream

| Feature | Local REST | Plugin API |
| --- | --- | --- |
| Task priority | `priority` on create and PATCH, v20.3.2 | `updateTask`, already in v20.0.0 |
| Project backlog | `isBacklog` on create and PATCH, v20.3.2 | none |
| Repeat end date, repeat from completion | `repeatUntilDay`, `repeatFromCompletionDate`, v20.1.0 | same fields |
| Create and edit a repeat | already in v20.0.0 | `addTaskRepeatCfg`, `updateTaskRepeatCfg`, v20.1.0 |
| Other device paused for idle | `trackingOnOtherDevice.isPausedForIdle`, after v20.3.2 | none |

## Decisions

- `priority` is `low`, `medium`, `high` or `null`, written as the number the
  app's own menu writes. The plugin writes it unless the update already goes
  through Local REST. It is never parsed from or added to titles.
- `isBacklog` needs Local REST. `create_task` creates first, then moves; a
  failed move is reported as `backlogError` next to `taskId`.
- Versions before v20.3.2 ignore `priority` and `isBacklog` on PATCH and answer
  200. Before such an update the server sends `isBacklog` with an invalid type,
  which newer versions refuse and older ones ignore. Neither changes the task,
  so an unsupported update fails before anything is written.
- Without Local REST, repeats are created and edited through the official plugin
  methods. The Go server validates and builds the schedule for both adapters.
  Deleting a repeat still needs Local REST. The legacy dispatch route stays
  opt-in through `SP_MCP_RECURRENCE_ROUTE=plugin`.
- `trigger_sync` is a new tool over `PluginAPI.triggerSync` (already in v20.0.0).
  The app resolves that call for skipped and failed syncs too, so the result
  confirms the request and never claims that a sync succeeded.
- The app's newer date rules (a time overrides a day, invalid days are refused)
  are already what the suite does, so they need no change.

## Approaches considered

1. Extend the existing tools and adapters (chosen; sync is the one new tool): one tool surface, small
   change.
2. New tools per feature: easier to gate by version, but duplicates
   `update_task` and grows a large catalog.
3. Forward to the app's built-in MCP server: it cannot edit existing tasks.

## Not included

- Pausing a repeat until a date: neither API can write it.
- Setting up sync: neither API can choose a provider or enter its passwords. It
  is set up in the app.
- The hosted capture connector at `sync.super-productivity.com/mcp`: a separate,
  add-only server, documented but not wrapped.
