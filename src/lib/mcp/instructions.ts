export const SERVER_INSTRUCTIONS = `Board Planner is a task board; these tools read and write it as the connected account.

- Columns are each board's own. Read get_project and choose a column by its role (backlog, approved, active, review, blocked, done), then use its id. Never assume an id such as "todo".
- Take work from an approved column, never a backlog one. A task you file goes to the backlog (create_task without status) unless you were asked otherwise; a person approves it onward.
- Before working a task yourself: take_task, then add_comment with the approach. It moves the task to the active column, assigns it to you and holds it, so no other session or machine starts it. Do not move and assign it by hand: on somebody else's task that holds nothing. If take_task is refused, do what the refusal says, usually take another task. Stopping before the work is ready for review: release_task.
- Only dispatching, or moving a card for somebody else: update_task and change_task_status, never take_task, which would take the task from the person it was given to. Hand each subagent a different task: they share your session, so the hold does not keep them apart.
- After a reconnect, when a refusal names your own connection: take_task with resume: true if its time is when you took the task yourself. A later time is another agent: stop.
- Something separate found along the way: search for a duplicate (list_tasks with search), then create_task with what you saw and where.
- When only a person can decide: add_comment with the question and your recommendation, move the task to the review column whose triggersPmReview is true (else the first review column), and stop.
- Put the task key (e.g. ABC-12) in the branch name and pull request title; the board links them from it.
- When the work is ready for review, move the task to a review column and comment what changed and how it was verified. After the pull request merges, comment the links and move it to the done column.
- Project-defined fields go through fields, keyed by name. A task a worker machine is running refuses to leave its column; do not try to force it. If a refusal says a person took the task back from you, stop and say so.
- Inviting or adding people, raising a role, mapping a new group, enabling workers, moving a board's repositories while its workers are on, integration tokens, instance settings and exports are done by a person in the app; a connection may only lower or remove access, so say so rather than look for another way.

The full workflow is the board-planner agent skill: https://board-planner.com/docs/ai/agent-skill/`;
