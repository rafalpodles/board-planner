# Columns and roles

A board's columns are set by its owner. Each has an `id` (what `change_task_status` takes), a `label` (what people see) and a `role` (what it means). Automation keys on the role, and so should you.

| Role | Means | You |
|------|-------|-----|
| `backlog` | Proposed, not yet approved | Never take from it. A task you file lands here, unless you were asked otherwise |
| `approved` | Agreed, ready to be worked | Take work from here |
| `active` | Being worked | Starting a task with `take_task` moves it here |
| `review` | Code complete; being checked | Move a task here when it is ready for review |
| `blocked` | Waiting on something outside the task | Move here when you cannot go on for an outside reason |
| `done` | Finished | Move here after the pull request merges |

A board can have several columns with one role. New boards start with these seven, unless their creator chose the Simple preset (Backlog, To Do, In Progress and Done, with no `review` column):

| id | label | role |
|----|-------|------|
| `planned` | Planned | backlog |
| `todo` | To Do | approved |
| `in_progress` | In Progress | active |
| `in_review` | In Review | review |
| `needs_human_review` | Needs Human Review | review |
| `ready_to_test` | Ready to Test | review |
| `done` | Done | done |

When a role has several columns, take the first in `order` unless the stage below says otherwise.

## The escalation column

For a server with no `ask_person`; with it, a task that waits for an answer stays in its column.

The column for "a person has to look at this" is the `review` column with `triggersPmReview: true` — Needs Human Review on a board with the default columns. With none flagged it is the first `review` column, as it is for the board's own workers; with no `review` column at all, leave the task where it is and do not release it. The comment carries the question: the column is the signal, the comment is the content.

A `blocked` column is for waiting on something outside the task, such as another team or a vendor, not for a question to a person.

Moving a task into a flagged column can start the board's PM agent on it, when the board has one switched on. That is intended: it is the board's own triage.

## Moves the board makes itself

- With a GitHub or GitLab repository connected, a pull request whose branch, or else whose title, carries the task key is linked to the task. One that does several tasks lists their keys in round brackets at the end of its title, `fix: … (ABC-12, ABC-13)`. On GitHub the task also shows its CI.
- On a board that still has the default `in_review` and `ready_to_test` columns and a GitHub repository, a sync run by a person or a connection (`sync_repository`) moves a task from `in_review` to `ready_to_test` once its pull request has merged. The sync never moves a task to `done`. Read the status before moving a task yourself.
- A task with a repetition creates its next occurrence when it reaches `done`.
