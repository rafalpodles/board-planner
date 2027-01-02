---
name: bp-task
description: Use when picking up, implementing, reviewing, shipping or cleaning up after a Board Planner (BP) task in this repository, including when handed a task key like BP-561 or asked what to work on next.
---

# Working a BP task

A task is done when it is merged, documented, cleaned up after, and nobody was asked. Every stage below moves the task on the board. Skipping a stage is not finishing early; it is not finishing. Board comments, commits, PR text and docs are in English.

This is the board-planner skill (`plugins/board-planner/skills/board-planner/SKILL.md`, the one users install) with this repository's process on top. Read it once: its pick, take, escalate and close rules hold here, and the stages below add what this repository asks for.

## 0. Pick

- A task named in the request wins. Otherwise pick from `todo`, never from `planned`: assigned to the board's own account first, then highest priority, then oldest.
- Before anything else: `git ls-remote --heads origin | grep -i <n>`, `gh pr list --state all --search BP-<n>`, and grep `list_tasks` titles for the same subject. Somebody may be on it, or it may already be fixed. Details in `references/git-github.md`.
- `take_task`, then `add_comment` with the approach. Taking moves the task to `in_progress`, assigns it to the account this connection acts as and holds it, so no other session and no worker starts it. Refused: when the request named this task, say who has it and stop; otherwise pick another. When the refusal says a person took the task back, stop and say so; if it names another session and you never worked on the task, send the same call again when the request named it, otherwise pick another. After a reconnect, `take_task` with `resume: true` only if the time in the refusal is your latest `hold.since`; each resume gives a new one. A task assigned to another person is not refused but taken from them: leave it unless it was named. Every size starts at once; no plan waits for approval.
- Stopping before review: comment what is done and what is left, then `release_task`. Not when a question waits for a person: that is `ask_person`, and `release_task` would close the question.
- One task per agent. A lead assigns with `update_task` and leaves the card in its column; whoever does the work takes it. Two subagents of one session never get the same task, since the hold cannot tell them apart.
- Own worktree outside the repo, branch `bp-<n>/<slug>`, own Mongo container. Recipe in `references/git-github.md`.

## 1. Build

- Commit each part as it works.
- UI work follows the design system: tokens and shared components, never a hand-rolled pill, spinner or `text-[13px]`, and a ratchet that only goes down. What to read and use is in `references/design-system.md`.
- Something noticed on the way: if it belongs to the task, fix it now; if it is separate, `create_task` in `todo` with file:line, after grepping `list_tasks` titles for a duplicate.
- Tests: an e2e in `e2e/` listed in `e2e/groups.ts`, and a unit test. Both. Each new test goes red with the fix removed, for the stated reason: the red check in `references/e2e.md`.
- `npx tsc --noEmit`, `npm test`, `rm -rf .next && npm run build`; `npm test` inside `worker/` when touched.
- `change_task_status` to `in_review`. Comment: what changed, how it was verified.

## 2. Review loop

- Independent agents, scaled to the diff (S/M: one reviewer): `references/review.md`. Fix every bug and send the delta to the same reviewers; repeat until a round finds zero bugs. Nits do not block and nit fixes get no re-review.
- A question only a person can answer: `ask_person` while you hold the task, leave it in its column and stop. Without the tool: comment, `needs_human_review`, stop.

## 3. Look

- UI change: run the stack from the worktree, drive the flow at desktop and phone width, read the screenshot. Components in place, nothing overlapping, everything readable. Compare with `main` on the same seed, light and dark, as `references/design-system.md` says. Keep the before/after screenshots for the PR.
- `change_task_status` to `ready_to_test`.

## 4. Ship

- Rebase on `origin/main`, rerun the touched e2e groups, the active `gh` account matches the repository owner, PR with what, why, how verified, and the screenshot for a UI change: `references/git-github.md`.
- Docs, when the task touches what a user sees or does: the product page in `board-planner-site`, its own PR, same review, merged. Pages state what the product does now and carry no version markers, so the docs of a worker, menubar or MCP change are written now and merged after the release that ships them. Technical matter (running, building, configuration) goes to Notion. A touched component with no page gets one.
- Green is: the last review round found no bugs, and CI passed. Green means merge, without asking. `gh pr merge <n> --squash`, or `--auto --squash` where `main` requires "CI passed" (references/git-github.md), read `state` until it says MERGED, only then delete the branch. Never both in one command. `main` deploys to production.

## 5. Clean up and close

- Stop the dev server and Playwright processes, `docker rm -fv bp<n>-mongo` (the `-v` matters: plain `-f` drops the container but leaves its anonymous volumes behind, and they don't show up as "bp<n>" anything — they just sit there filling disk), delete the remote and local branch, `git worktree remove`, delete scratchpad files.
- Closing comment with the PR links, `change_task_status` to `done`.

## Red flags

| Thought | Reality |
|---------|---------|
| "I'll set `in_progress` and assign it" | `take_task`. The old two writes hold nothing on a task that is somebody else's. |
| "The unit tests cover it" | The e2e ships too. |
| "The test passed first time" | Then it never went red. Do the red check. |
| "Four lines, one reviewer is enough" | One reviewer scaled to the diff is fine. Skipping is not. |
| "Reviewers only found nits" | Then the round found zero bugs and the loop ends. Nits are judged, not ignored. |
| "I'll ask before merging" | Green means merge. Ask only what you cannot decide. |
| "A branch in the main checkout is quicker" | Other sessions are in it. Worktree. |
| "No docs page exists, so nothing to update" | Write the page. |
| "New task goes to planned" | `todo`. `planned` is for someday. |
| "I'll clean up later" | Cleanup is stage 5, before `done`. |
| "A small pill is quicker by hand" | The shared component, or extend it. The ratchet only goes down. |
