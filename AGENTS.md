# Board Planner

Instructions for a coding agent that reads `AGENTS.md`, Codex among them. They are the same as everybody else's here and live in two files. Read both before you change anything.

1. `CLAUDE.md`: the stack, the structure, the patterns to keep and the environment variables.
2. `.claude/skills/bp-task/SKILL.md`: how a task is worked, from picking it to cleaning up after the merge. Follow it for every task with a `BP-<n>` key. Open the files it names under `.claude/skills/bp-task/references/` when a stage points to them.

**Started by a Board Planner worker?** Then the worker already holds the task, made the worktree and opens the pull request. Follow its prompt, and skip the parts of bp-task about the board, the worktree and shipping and the first two points below.

What people get wrong first:

- Start a task with the board's `take_task` tool before you write code, and stop without finishing with `release_task`. Moving and assigning it by hand is the old way.
- Work in a worktree of your own, never in the main checkout: other agents are in it.
- Code, commits, pull requests and board comments are in English. Use conventional commits, with no co-author trailer and no "generated with" footer.

Where a skill names a tool that only Claude Code has, use your own equivalent. If you have none, say which step you left out.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
