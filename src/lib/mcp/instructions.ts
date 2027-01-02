export const SERVER_INSTRUCTIONS = `Board Planner is a task board; these tools read and write it as the connected account.

- Columns are each board's own. Read get_project, choose a column by its role (backlog, approved, active, review, blocked, done) and use its id, never a guessed one.
- Take work from an approved column, never a backlog one. A task you file goes to the backlog (create_task without status) unless asked otherwise; a person approves it onward.
- Before working a task yourself: take_task, then add_comment with the approach. Taking moves it to the active column, assigns it to you and keeps other sessions and machines off; moving and assigning by hand may hold nothing. Refused: do what the refusal says. Stopping before review: release_task.
- Dispatching, or moving a card for somebody else: update_task and change_task_status, never take_task. Give each subagent a different task; they share your session's hold.
- After a reconnect, take_task with resume: true only if the time in the refusal is when you took the task yourself. Later means another agent has it: stop.
- Something separate found along the way: look for a duplicate (list_tasks with search), then create_task with what you saw and where.
- When only a person can decide: add_comment with the question and your recommendation, move the task to the review column whose triggersPmReview is true (else the first review column), and stop.
- Put the task key (e.g. ABC-12) in the branch name and pull request title, which links them.
- Ready for review: move the task to a review column and comment what changed and how it was verified. After the merge: comment the links, move it to the done column.
- Project-defined fields go through fields, keyed by name. Never force a task a worker machine is running.
- Adding people, raising a role, group mappings, enabling workers, moving repositories while workers are on, integration tokens, instance settings and exports need a person in the app: say so, do not look for another way.

Full workflow: https://board-planner.com/docs/ai/agent-skill/`;
