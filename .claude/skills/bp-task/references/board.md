# The board over MCP

Project key `BP`. Tools: `list_tasks`, `get_task`, `create_task`, `update_task`, `take_task`, `release_task`, `change_task_status`, `add_comment`, `list_comments`, `get_project`, `link_tasks`, `unlink_tasks`. They arrive on the claude.ai connector under a UUID prefix (`mcp__<uuid>__list_tasks`); a session-start reminder listing `board-planner` as needing authentication is about a stale local entry, not the connector. Call once before believing it.

## Columns

Statuses are project-defined board columns mapped to semantic roles (`backlog`, `approved`, `active`, `review`, `blocked`, `done`); automation keys on the role, not the display name. The ids below are the defaults this project uses.

| Column | Meaning |
|--------|---------|
| `planned` | backlog, not approved. Never taken. |
| `todo` | approved. Taken automatically. |
| `in_progress` | being worked. `take_task` moves a task here. |
| `in_review` | code and tests complete, reviews running. |
| `needs_human_review` | a person has to look at the work. A question is asked with `ask_person` instead, and the task stays in `in_progress`. |
| `ready_to_test` | reviews clean, screen checked, PR open. |
| `done` | merged, documented, cleaned up. |

A task held by a running worker (`execution.runId` set) refuses to leave its column with a 409 naming the worker; do not force it from a machine session.

While an agent session holds a task (`hold` in `get_task`), no other session or machine can start, move, reassign, archive or delete it; comments and edits of its text pass, and a person in the app is never refused. The hold ends with a move out of `in_progress`, with `release_task`, when the task is given to somebody else, or after 2 hours without a call. A question asked with `ask_person` keeps it until a person answers, and the 2 hours start again then.

## Fields

- `Difficulty` (S, M, L, XL) is a project-defined field. In `get_task` it sits in `customFieldValues` keyed by the field's id; `get_project` maps ids to names. No value means S/M.
- Project-defined fields are written through `fields`, keyed by name: `fields: { "Difficulty": "M" }`. Tool schemas are strict; a parameter a tool does not declare is refused, not dropped.
- Assignees are usernames, and the board refuses one that is not a member — so read the name rather than writing it down here. **The board's own account** is the `createdBy.username` that `list_tasks` returns with `detail: "full"` (the default lines leave it out; `get_task` has it too), taken from a task **neither `pm` nor `claude` created**: those two are person-shaped accounts that hand the task to nobody, and the PM agent files tasks under `pm`, so reading one of those is how you assign a task to nobody while following this line. (`get_project` carries a `createdBy` too and would be single-valued, but on this board it is `null` — the project predates the field.)
- `agent` on `update_task` hands the task to a machine, by name. Leave it alone unless the request says a worker should run the task.

## Handing a task to a worker

A machine belongs to whoever enrolled it and takes a task only when all of these hold: the task is assigned to that person and `assignedBy` is that same person or the PM agent (work another person hands you waits until its assignee presses Accept on the task in the app; the accept route refuses API tokens and MCP connections); the task names an agent; the project is enabled for workers and the owner can reach it. A task assigned before `assignedBy` existed is never claimed until its assignee accepts it. Assigning to `claude` or `pm` hands the task to nobody: both are person-shaped accounts. A project or global agent may be chosen by anyone who can edit the task; a personal agent only by its owner onto their own task, and it is dropped when the task is handed on. An agent with no steps is refused. A task naming no agent is never claimed; there is no fallback to the project default, which only pre-selects the picker.

## Comments

One comment per stage, in English: the approach when starting, what changed and how it was verified when going to `in_review`, review rounds and what was fixed, the closing comment with PR links at `done`. A blocker is a comment plus `needs_human_review`, never silence.
