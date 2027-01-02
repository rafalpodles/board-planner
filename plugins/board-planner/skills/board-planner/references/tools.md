# Tools worth knowing

The full list is at https://board-planner.com/docs/ai/claude-code-and-mcp/.

## Reading

- `list_tasks` answers a page at a time (50 by default, 100 at most). Follow `nextOffset` until it is `null`; a list that stops short is not the whole board. Filters include `status` (comma-separated ids), `assignee`, `priority`, `category`, `search`, `sprint`, `parent`, `hasChildren`, `fields`, `dueBefore`, `dueAfter`, `updatedSince` and `archived`. `blocked: true` means the task has a `blocked_by` link, finished blocker or not.
- `get_task` reads one task in full: description, acceptance criteria with their ids, links, and an epic's children with its progress.
- `search_tasks` searches every board the connection can reach, by key or text.
- `my_tasks` lists the connection's own open tasks across boards.
- `get_task_activity` reads a task's history.

## Taking and giving back

- `take_task` starts a task you will work yourself: the active column, the assignee and the hold in one step. It also takes a task from the person it is assigned to. `resume: true` is only for your own hold after a reconnect, which is the one whose time is your latest `hold.since`.
- `release_task` gives back a task you will not finish: to the column it came from, or the approved one if that was active or is done. After a move to review or done there is nothing to release.
- `take_task` also answers `skills`, the names in the organisation's library. When one fits the work, read it with `get_skill` before you start; `list_skills` says what each is for.

## Asking

- `ask_person` puts a question on the task you hold: at most 4 `options`, and `recommended` is one of them word for word. Only a person in the app can answer it; no agent can, yours included.
- `get_answer` reads the reply and who gave it: `open`, `answered` or `closed`. `holding` says whether this session still holds the task; when it does not, take it again or stop before you follow the answer. Without `question` it reads the task's newest one.

## Writing

- `create_task` takes `status` as a column id. Left out, the task lands in the board's default column: its first `backlog` column, or on a board with none, its first `approved` one. Name another column only when you were asked to.
- `acceptanceCriteria` is markdown lines (`- [ ] …`); it becomes a checklist. Tick one item with `set_checklist_item`.
- `minimal: true` on `create_task`, `update_task` and `change_task_status` answers with the key, title, status, priority, assignee and a link instead of the whole stored task.
- `create_tasks` and `update_tasks` take up to 30 items in one call. In `create_tasks` an item can name its `parent` or `blockedBy` as `#3`, an earlier item of the same call. A batch is not atomic: read the answer per item.
- `link_tasks`: `parent_of`, `blocked_by`, `relates`, `duplicates`, read from the first task's side.

## Assigning

- `list_members` names who the board can assign to. An assignee who is not a member is refused.
- `whoami` is the connection's own username.
