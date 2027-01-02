export const SERVER_INSTRUCTIONS = `Board Planner is a task board; tools act as the connected account.

- Before working a task yourself: take_task, then add_comment with your approach. That moves it to the active column, assigns it to you and keeps other sessions and machines off. Refused: do what the refusal says. Stopping before review: release_task, unless a person must decide.
- Dispatching: assign it with update_task and leave the card in its column; whoever does the work takes it. Subagents share your hold: give each a different task.
- After a reconnect, take_task with resume: true only if the time in the refusal is your latest hold.since. Later means another agent has it: stop.
- Columns are each board's own. Read get_project, choose a column by its role (backlog, approved, active, review, blocked, done) and use its id, never a guessed one.
- Take work from an approved column, never a backlog one. A task you file goes to the backlog (create_task without status) unless asked otherwise; a person approves it. Moving and assigning by hand may hold nothing.
- Found something separate: look for a duplicate (list_tasks with search), then create_task with what you saw and where.
- When only a person can decide, and it changes what you build: ask_person with your recommendation while you hold the task, and read the reply with get_answer. The task stays yours meanwhile. What the task or the code settles, decide yourself and say so.
- Put the task key (ABC-12) in the branch name and pull request title: that links them.
- Ready for review: move it to a review column, comment what changed and how it was verified. After the merge: comment the links, move it to done.
- Project-defined fields go through fields, keyed by name. Never force a task a worker machine is running.
- Adding people, raising a role, new group mappings, enabling workers, moving repositories while workers are on, integration tokens, instance settings and exports need a person in the app: say so, seek no other way.

Full workflow: https://board-planner.com/docs/ai/agent-skill/`;
