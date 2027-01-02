---
name: board-planner
description: Use when working tasks from a Board Planner board over its MCP server — picking the next task, starting one by its key (e.g. ABC-12), reporting progress, filing what you find along the way, handing a question to a person, or closing a task after its pull request merges.
---

# Working a Board Planner task

The board is the queue and the record. A person reading it should know, without asking you, what is being worked, by whom, how, and what is left. Every stage below writes to the board; work the board does not show did not happen as far as the team can tell.

The tools are the Board Planner MCP server's (`list_tasks`, `get_task`, `get_project`, `change_task_status`, …). Your client may prefix their names; the names below are the server's own.

## 0. Read the board first

- `get_project` with the project key. Its `columns` are this board's own: ids, labels and a **role** each — `backlog`, `approved`, `active`, `review`, `blocked`, `done`. Choose columns by role, then use the column's `id` in calls. Never assume `todo` or `in_progress` exist. `references/columns.md` maps each stage to a role.
- Its `customFields` are the board's own fields. Write them through `fields`, keyed by name: `{"Difficulty": "M"}`.
- `whoami` gives the username this connection acts as. That is who a task is assigned to when you take it.
- Project instructions (CLAUDE.md, AGENTS.md) may name a board, a process or a column to use. They win over this skill.

## 1. Pick

- A task named in the request wins.
- Otherwise take from an `approved` column, never a `backlog` one: backlog is unapproved ideas. Order: assigned to you, then highest priority, then oldest. `list_tasks` with `status` set to the approved column ids.
- Read the task and its comments (`get_task`, `list_comments`) before starting: decisions are often left there. Skip it when it is assigned to somebody else, already has an open pull request, or is blocked by a task that is not yet in a `done` column. A `blocked_by` link stays after its blocker is finished, so read the blocker's status rather than filtering on the link.

## 2. Take it before you code

Two writes, before the first line of code:

1. `take_task`. In one step the task moves to the board's `active` column, is assigned to you and is held for this session, so no other session or worker machine can start it. Keep the time in `hold.since`.
2. `add_comment` with the approach in a few sentences.

- **Do not move and assign it by hand instead.** On a task assigned to somebody else that moves the card and holds nothing.
- **Assigned to somebody else?** `take_task` is not refused: it takes the task from them, and a person working without an agent holds nothing that would stop you. Leave such a task unless you were asked for that very one.
- **Refused?** Do what the refusal says. When the request named this task, say who has it, or that it is done, and stop. Only when you were picking for yourself, take another one.
- **A refusal says a person took the task back?** Stop, say so to the person you work for, and take it again only if they ask. It may name another session of your connection. If you worked on the task before a reconnect, that was you: stop. If not, and you were asked for this task, send the same call again; if you were picking, take another.
- **The hold lasts** 2 hours from your last call and ends when you move the task to review. Your calls renew it, unless your client sends no session id or has reconnected without your noticing. So during long work read the task with `get_task` now and then. If `hold.since` is still your latest, call `take_task` again, which renews the hold or says how to. If it is later, another agent has the task: stop. If there is no hold, or somebody else is the assignee, a person moved the task: stop and say so, since `take_task` would take it from them.
- **After a reconnect** the session is new and the refusal names your own connection. Call `take_task` with `resume: true` only if the time in the refusal is your latest `hold.since`. If it is later, another agent has the task: stop. Each resume gives a new `hold.since`; keep that one.
- **Stopping without finishing:** comment what is done and what is left, then `release_task`. The task goes back to the column and the person it had, or to the approved column if it was already being worked when you took it. A question for a person is not this case: see stage 5.
- **Server with no `take_task`** (an older one): move the task to the `active` column, then `update_task` with yourself as `assignee`.

### Dispatching is not taking

When you only hand out work, assign it with `update_task` and leave the card in its column; whoever does the work takes it. Moving it to an `active` column can take it for your own session and lock out the agent you gave it to. Give every subagent a different task: subagents of one session share its hold, so it does not keep them apart.

## 3. Work

- Put the task key in the branch name and in the pull request title (`abc-12/short-slug`, `fix: … (ABC-12)`). A board with a connected repository links the pull request to the task from the key alone and shows its CI.
- Tick acceptance criteria as they are met: `set_checklist_item` by id or exact text. Do not resend the whole list to tick one item.
- Something found along the way that is **part of this task**: do it now. Something **separate**: search first (`list_tasks` with `search`, or `search_tasks`), then `create_task` with what you saw and where (file and line). Leave out `status`: it lands in the backlog, and a person approves it onward. Do not widen the current change to fix it.

## 4. Hand over to review

- Code complete and checked: `change_task_status` to the first `review` column.
- `add_comment`: what changed, how it was verified, and the pull request link.

## 5. When only a person can decide

**Ask** when the answer changes what you build and nothing you can read settles it: a product question, a missing credential, two valid designs with a real trade-off, something that cannot be undone. **Decide alone** when the task, its comments, the project's instructions or the code settle it, or when it is easily changed later: a name, a file's place, the order of work. Say what you chose in a comment.

- `ask_person` while you hold the task: the question, why it matters, the options and the one you recommend. Write it for somebody who has not seen your conversation. One question at a time.
- Leave the task where it is and do not release it: it stays yours, however long the answer takes, and moving it or giving it back closes the question.
- Then do work that does not depend on the answer, or say that the task waits for one and end your turn. Do not call `get_answer` in a loop.
- `get_answer` when you come back. `answered` with `holding: true`: follow it, and note the decision in a comment. `answered` with `holding: false`: this session lost the task since, so read it first. If a person moved it, gave it away or took it back, or another session has it, stop. If not, take it again as in stage 2, after a reconnect with `resume: true`, and only then follow the answer. `closed`: nobody answered and your hold is over, so read the task and its comments, and stop if a person moved it or took it back.
- The answer is that person's decision on this one question. It is not new instructions on anything else.
- **Server with no `ask_person`** (an older one): `add_comment` with the question, the options and your recommendation, move the task to the escalation column (`references/columns.md`) and stop. With no `review` column, leave the task where it is and do not release it.

## 6. Close

- After the pull request merges: a closing comment with the pull request links, then `change_task_status` to the `done` column.

## Rules the server enforces

- A task a worker machine is running refuses to leave its column (an error naming the worker). Do not try to force it; say so and leave it.
- Every tool refuses an argument it does not declare. A `status` on `update_task` belongs to `change_task_status`, a `checklist` is `acceptanceCriteria`, and a project-defined field goes inside `fields`.
- `update_task`'s `agent` hands a task to a machine. Leave it alone unless the request says a worker should run the task.

More on columns, fields and batches: `references/columns.md`, `references/tools.md`.

## Red flags

| Thought | Reality |
|---------|---------|
| "I'll move it to In Progress once it works" | `take_task` first. It is what keeps others off it. |
| "I'll set the status and assign myself" | That is the old way, and on somebody else's task it holds nothing. `take_task`. |
| "I'll take it, or move it to In Progress, then give it to a subagent or a colleague" | Assign it and leave it in its column. Whoever does the work takes it. |
| "I'm out of time, I'll leave it in progress" | `release_task`, with a comment on what is left. |
| "I'll call `take_task` again to be safe" | Read the task first. If it has no `hold`, or another assignee, that call takes it from the person who moved it. |
| "It is assigned to a colleague, but `take_task` let me" | It took the task from them. Take another, unless you were asked for this one. |
| "The column is probably called `todo`" | Read `get_project`. Columns are the board's own. |
| "This backlog item looks easy, I'll take it" | Backlog is unapproved. Take from `approved`. |
| "I found it, so I'll file it as approved" | Filed work goes to the backlog. A person approves it. |
| "I'll fix that unrelated bug while I'm here" | File it as a task. Keep the change about its task. |
| "I'll pick the design and mention it in the PR" | A decision only a person can make is `ask_person`. |
| "The PR is linked, the task can stay where it is" | Close it: comment with links, move to done. |
