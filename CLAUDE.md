# Board Planner

## Documentation — two homes, one rule each

**Product documentation** — anything a user reads — lives in the `board-planner-site` repo as Markdown under
`src/content/docs/docs/**` and is published at https://board-planner.com/docs. That repo is the single source
of truth: edit the page there and open a pull request. Notion keeps no copy of it. Railway deploys that repo
**automatically from `main`**, so merging publishes — verify with `railway deployment list` rather than
assuming either way.

**Project documentation** — architecture, decisions, implementation notes, anything a user never sees — lives
in **Notion** under the `🗂️ Board Planner` root. Use the Notion MCP tools, and search first so an existing
page is updated rather than duplicated.

The split is the outcome of BP-234. The two copies of the product docs had already drifted on five of
twenty-seven pages within eleven days, and a sync script would have been a machine maintaining a mirror for
readers who do not exist.

### After completing a feature

Ask which of the two homes it touches — often both:
- **Changed what a user sees or does?** Update the page under `src/content/docs/docs/**` in `board-planner-site`
  and open a pull request there. A new endpoint belongs in `reference/rest-api.md`.
- **Made an architectural decision, added a service, changed configuration?** Write it up in Notion.

---

## Board Planner integration
boardplanner_project_key: BP

Working a task (picking it, statuses, worktree, tests, review, PR, merge, cleanup) is the `bp-task`
skill in `.claude/skills/bp-task/`. Invoke it before touching a task. Its references cover the
board's MCP conventions, the e2e suite, git and GitHub. On session start run `list_tasks` for BP to
see current work; when asked what to work on, list tasks and suggest the next one. When the user
describes new work, ask whether it should be tracked and `create_task` if so.

Every `gh` command here runs as this repository's owner, and every commit is authored by the
identity in the repo-local git config; any other account on this machine is not a collaborator.
Both are derived, never hard-coded — the checks are in the skill's `references/git-github.md`.

## Tech stack
- Next.js 16 (App Router) + TypeScript
- MongoDB 4.4+ (Railway) + Mongoose ODM — aggregations must avoid 5.0-only operators (`$dateTrunc`, `$dateAdd`/`$dateDiff`, `$setWindowFields`, `$lookup` mixing `localField`/`foreignField` with an inline `pipeline`); `src/lib/mongo-floor.test.ts` refuses them in `src/` and `scripts/`, and every Linux CI job that starts a server runs `mongo:4.4`; the macOS worker smoke cannot, since no arm64 build of 4.4 exists (BP-1082)
- Tailwind CSS 4
- Session cookie (browser) + Bearer token (API tokens, OAuth)
- MCP server: the `/api/mcp` route, tools in `src/lib/mcp/` (OAuth, or a Bearer API token)

## Project structure
```
src/
  app/
    api/              # ~40 REST API routes
    projects/         # Project pages (kanban, task detail, settings)
    login/, profile/, users/, tokens/, notifications/, search/, my-tasks/
  components/
    kanban/           # Board, Column, TaskCard, ListView
    tasks/            # TaskForm, Comments, TaskLinks, ActivityTimeline
    search/           # SearchLayer (⌘K), search core
    shell/            # Sidebar, ProjectTree, PageHeader
    pm/               # PM agent chat
    settings/         # Project settings sections
    ui/               # Button, Modal, Badge, Toast, etc.
    AuthGuard.tsx, AuthProvider.tsx, ThemeProvider.tsx
  hooks/
    use-api.ts        # HTTP client with auth headers
    use-auth.ts       # Auth state management
  lib/
    auth.ts           # Bearer token + session cookie verification
    session.ts        # session cookie: issue, resolve, revoke, provenance check
    db.ts             # MongoDB connection (cached)
    middleware.ts     # withAuth, withAdmin, withProjectPermission, withProjectAccessOrWorker
    permissions.ts    # the permission catalogue; owner and member are preset roles over it
    ai.ts             # AI Assist task generation, through OpenRouter
    notifications.ts  # a project's shared Slack/Discord channel
    notification-prefs.ts # resolveChannels: which channels an event may use, per project
    personal-chat.ts  # the reader's own Slack/Discord webhook
    in-app-notifications.ts
    github.ts         # GitHub PR linking
    custom-fields.ts  # Custom field validation
    webhooks.ts, activity.ts, projectAudit.ts, checklist.ts
  models/             # Mongoose schemas
    user.ts, task.ts, project.ts, comment.ts, sprint.ts,
    apiToken.ts, notification.ts, activityLog.ts, projectAuditLog.ts, settings.ts
  types/index.ts      # Shared TypeScript types
```

## Key patterns
- **Auth**: `getAuthUser(req)` tries Bearer token first (`cpat_` OAuth, `cp_` API token), then the session cookie. A presented Bearer that resolves to nothing returns null rather than falling back to the cookie. Basic Auth was removed in BP-293; the browser holds an opaque `cps_` session token in an httpOnly cookie, never a password. Only the cookie path yields `viaMachineCredential = false`.
- **Middleware**: `withAuth` → `withAdmin` → `withProjectPermission(permission, handler)` (composable). Every project route names a permission from `src/lib/permissions.ts`, short of a listed few that guard themselves (`project-route-permissions.test.ts` fails on any other); owner holds all of them, member the work ones (BP-1179). `withProjectAccessOrWorker` takes only a work permission, since a machine passes it without one
- **Task numbers**: Auto-increment per project via atomic `$inc` on `Project.taskCounter`
- **Organisation**: every model except `Organisation` and `RateLimit` has a required, immutable `organisation` with no default (`withOrganisation` in `src/lib/organisation-field.ts`). Handlers never import those models: `withAuth`/`withProject*`/`withWorker` hand them `db` (`src/lib/db-scope.ts`), whose methods have Mongoose's signatures but AND every filter with the caller's organisation, stamp every create and refuse a `organisation` key, an update pipeline or a cross-collection aggregation stage; lib functions take that `db` as their first parameter, and code with no caller yet (sign-in, ticks, boot) uses `scopedToDefaultOrganisation()`, the one place BP-664 replaces. `src/lib/db-scope.ratchet.json` lists the files still allowed raw access (credential resolution, GridFS, the Settings singleton, pipeline writes that filter on `db.organisation`); a test fails on a new one and on a stale one. Production joined its organisation once, by hand (`scripts/migrate-organisation.ts`, BP-662); boot warns if any row has no organisation. A per-organisation unique leads with the chosen field and ends with `organisation`; the old global uniques are gone from the schemas and from production (BP-665). Every credential (session, API/OAuth token) must belong to its person's organisation, and login lockouts are counted per organisation. Under `db` sits a second wall, `src/lib/organisation-wall.ts`, a Mongoose plugin applied by `withOrganisation()`: every query, aggregate and bulk write on those models throws unless its filter (or first `$match`) has an equality on `organisation`, a query `db` built must still name the organisation it was scoped to, `populate` through `db` is confined to it, and `shardKey` makes a document's own save/update/delete name it. A new document is checked too: it must come from `db.X.create`/`insertMany`/`build`, or be created inside `insertingInto(organisation, …)` (a session at sign-in), and name that organisation; a raw insert throws (BP-923). The few deliberate crossings (finding a credential by its hash) go through `acrossOrganisations(query, reason)`, listed in `organisation-wall.crossings.json`, shrink-only (BP-890). With `ORGANISATION_DOMAIN` set the Host names the organisation (`src/lib/organisation-host.ts`) and a credential is refused on another organisation's host; unset, there is one organisation. Every console line written inside an authenticated request or an organisation's job starts `[organisation <id>]` (AsyncLocalStorage, `src/lib/organisation-log.ts`), and requests per minute and stored bytes are capped per organisation (`src/lib/organisation-limits.ts`, BP-894). An organisation's life cycle is `src/lib/organisation-life-cycle.ts` (BP-893). The operator suspends and resumes it through signed `/api/platform/organisations/:id/{suspend,resume}`, and a suspended organisation's host answers 503 `{suspended: true}`. A suspended organisation's jobs stop; the change reaches other processes within the 30 s slug cache. The operator deletes an organisation with `DELETE …/:id` (`?dryRun=1` counts). A real delete needs it suspended for `SUSPENSION_SETTLE_MS` (10 min, so work admitted before the suspension has finished) and `?confirm=<slug>`. It empties every scoped model and its uploads and leaves a `{slug, deletedAt}` tombstone; the sweep after 30 days purges again before freeing the slug. The organisation's admin (`GET /api/admin/export`) or the operator (`GET /api/platform/organisations/:id/export`) exports everything as gzip-compressed NDJSON. Left out: the `NOT_EXPORTED` models, fields ending `Hash`, `password`, and every `SECRET_PATHS` secret. Both export and delete walk `scopedModelNames()`
- **Task keys**: `PROJECT_KEY-NUMBER` (e.g., `CP-5`), used in MCP and GitHub matching
- **Activity logging**: a failed write never breaks the request, but `updateTask` awaits its rows
  before answering, because the task view refetches History on the response. Rows are append-only;
  one person's consecutive edits to a typed field (title, description, a project field) are folded
  into one entry when read (`editSessions`, `EDIT_SESSION_MS`), not merged when written
- **Notifications**: a per-user grid of `event × channel` (`src/lib/notification-prefs.ts`),
  resolved by `resolveChannels(user, projectId, event)` — global, with a per-project override whose
  presence in `user.notifications.projects` *is* the override switch. Channels are the bell, e-mail
  and a **personal** Slack/Discord webhook (`src/lib/personal-chat.ts`), distinct from a project's
  shared team channel in `project.notificationChannels`, which is unchanged and has no recipient.
  Accounts with no stored grid fall back to the old `emailNotifications` boolean, so nothing was
  migrated. The bell hides rows rather than skipping the write — `Notification.inApp` — because the
  digest is assembled from those documents. Six of the nine rows *filter* a recipient list built
  from a task's assignee and watchers; `agent_asks` (BP-1285) is the one sent for a run's question or plan (and for a plan rejected, BP-1276),
  in place of the comment and the status change it arrives with, and on a grid saved before the row
  existed it rings the bell and follows the e-mail and chat ticks of those two (the grid's cells have no
  schema defaults, which an unrelated save would write in as a "no"); `board_access` goes to the one person whose grant was added
  or changed; `token_expiring` goes to a board's living owners, once per token a week before its
  GitHub or GitLab token expires (`src/lib/token-expiry.ts`, its own tick), and like `board_access`
  names no task — it is also the one row with no actor; `task_created` has no such list and instead *selects* its
  audience from the ticks themselves (`src/lib/board-feed.ts`), bounded by
  `BOARD_FEED_FANOUT_LIMIT`. It is the one row the legacy fallback leaves off, so adding it
  subscribed nobody
- **Data migrations** (BP-1189): a data change is `src/migrations/NNNN-name.ts` (`{ id, phase, up(db) }`, listed in `src/migrations/index.ts`), never a script somebody runs by hand. The boot applies each once per database (`src/lib/migrations.ts`), in every organisation through the scoped `db`, and records it in the unscoped `migrations` collection with counts only. `before` runs inside `register()`, so ahead of any request; a failure exits, and a restart of the same deployment refuses rather than re-runs (a new deployment retries). The exception is a database down at boot: then `before` runs on the 30 s retry while the instance already serves, and a failure there is a warning. Railway's healthcheck (`/api/health`, set in `railway.json`, BP-1194) answers only once `register()` has returned, so an exit fails the deploy and the old one keeps serving. `after` runs `DATA_MIGRATIONS_AFTER_MS` after boot, in the background. The claim is an insert keyed by the id plus a heartbeat; one silent for 5 minutes is taken over. The old deploy keeps writing during the overlap, so new code must still read the old shape. Every boot logs each migration's state and counts
- **Board version** (BP-1248): `Project.boardVersion` moves with every change to a board and `watchBoard` (`src/lib/board-watch.ts`) reads it for open ones: the project middleware raises it for each successful write, and code outside it, or that writes and then answers an error, calls `raiseBoardVersion` itself. A test fails on a new file outside the middleware that writes tasks, sprints or projects, or imports a file that does, until `board-version.writers.json` says who raises or why nobody does; it does not notice another write in a file already listed
- **Recurrence**: When task → done with recurrence config, auto-creates next task
- **GitHub PR linking**: The first key in the branch, else the first in the title, plus every key in a list of two or more in round brackets closing the title, `fix: … (BP-5, BP-6)` (`taskNumbersIn`, BP-635). Any key the project used to have counts, case-insensitively. Once the branch names a task, a key mentioned elsewhere in the title links nothing: a link cannot be taken off by hand, and a person's sync moves a task when its PR has merged. One PR on several tasks stays one row until the sync groups it, so its checks are asked for once
- **GitHub webhook** (BP-1256): optional per project, `POST /api/projects/:id/github/webhook`. The HMAC over the raw body (1 MB cap, this route only) is the whole credential, so no cookie is read and the browser-origin check has nothing to protect; an unknown project, no secret and a wrong signature get one 401, write nothing and are not throttled. GitHub signs no time, so a delivery is only a hint: it names a commit, and GitHub is asked. Deliveries for a commit are joined in `GithubReread` across processes (3 s window, lease, one more reread when the burst outlives the first), at most 300 pull request reads an hour per board (three to five requests each; one joined reread makes up to 20 of them). Which checks the base branch requires is two more, but only when this process has not read it for that branch and token in the last five minutes, the sync included; a merged pull request never takes that list, so each read of one costs the two (BP-1311). `syncGithubPullRequest` is the sync's round for one pull request, with no actor, so it moves no task; it asks about a merged one's CI once, so a merged link is also read by `rereadPullRequest`. The secret (`Project.githubWebhook.secret`) is sealed, shown once, and made or removed only from a browser session. The five-minute sync stays and never overwrites a newer reread
- **Autonomous workers**: Opt-in per project (Settings → Workers, the project owner; an instance
  admin can lock it off, and the lock wins — `projectRunsWorkers` in `src/lib/worker-gate.ts`). Enrolling a
  machine is self-service and needs no admin approval: whoever connects it owns it, and a machine
  reaches exactly the projects its owner reaches, resolved live from that person's grants rather
  than stored. A worker reports the checkouts it has — resolved from `repos.json` on its own
  machine — and the server matches those remotes against the project's `githubRepo`/`gitlabRepo`.
  **The server never sends a path**: an assignment names a remote and the worker resolves its own
  checkout, so where anything runs stays a local decision. What a run *does* is the **agent** the
  task names — an ordered list of steps and gates, composed in Agents. Merging is a **Merge step**
  in that sequence, not a setting: `autoMerge` and `reviewGate` left the project's settings along
  with the diff limits and the models, which now belong to the blocks that use them. A project
  keeps only `baseBranch` and the two timeouts, and the worker keeps `pollIntervalMs` and the kill
  switch. A task naming **no** agent is never claimed at all — there is no falling back to the
  project's default, which only pre-selects the picker. Since BP-349 execution is effectively
  **macOS-only**: both calls to the CLI run under `sandbox-exec`, confined to one directory, and a
  machine with no seatbelt claims nothing until its operator sets `CP_ALLOW_UNCONFINED_AGENT=1`.
  The worker's own test suite therefore runs on macOS in CI. A machine whose worker refuses its
  checkout of a board (its `bindingError` names that project) is `unbound`, not live, for that board:
  the assignee's task and Project settings → Workers say why (BP-777). Commits are authored as the
  pinned GitHub account's noreply address, or a `name`/`email` in `github.json`, never by writing
  the checkout's git config (BP-779). See `worker/README.md` and
  https://board-planner.com/docs/ai/agents/.
- **A held task refuses to move**: while a run holds a task (`execution.runId` set), a status change
  that would leave the column is refused with **409**, naming the worker and its phase — through
  every writer: the board, the edit form, MCP `update_task`, and the PM agent. `force: true` on the
  request is the way past it, and the board asks for it with a confirm dialog rather than a toast —
  but only from a person's session. `machineMayNotForce` (`src/lib/force-guard.ts`) refuses it from
  any machine credential, which is what every API token and MCP connection is, and the PM agent is
  given no way to name it at all: an unattended agent must not take work off a machine. Staying in the column — a reorder, or resending the status already held — never touches
  the run. Staleness is **not** judged by silence: `agent` reports on tool use rather than on a
  clock, so a worker thinking for minutes is indistinguishable from a dead one. A genuinely
  abandoned run is reclaimed after `EXECUTION_LEASE_MS` (2 h) with attempt accounting.
- **An agent session holds a task by hand** (BP-1246): `task.hold`, apart from `execution`, set by `take_task` (`POST …/tasks/:id/hold`) in one conditional write with the active column and the assignee, ended by `release_task` (`DELETE`), by any move out of the active columns, by giving the task to anybody but the holder, or by a takeover after `HOLD_LEASE_MS` (2 h) of silence. Every call of the session renews it in `withAuth` (`renewHolds`), on the boards that person may still work on; a connection with no session id renews only by taking again with `resume`. Any session of the same connection can take a live hold over with `resume: true`: the server cannot tell a reconnected agent from a second one, so the refusal asks the agent to compare the time of the hold with its own take. Expiry moves nothing: the task becomes takeable, and the next write of its status, assignee or agent drops the hold. The one check is `src/lib/task-hold.ts` (`judgeHold`, and `notHeldAgainst` inside the write's own filter): a person in the app is never blocked, a connection is refused on anybody else's hold, and a writer that does not say who it is (`UNATTENDED`: the PM, syncs, imports, a claim) is refused on every live one. `task-hold.writers.json` lists every write to a task as checking or ignoring it, and a test fails on a new one. The field is `select: false` whole, and its two hashes again: read it with `WITH_HOLD`, never answer with it (`toApiHold`). A board row carries the person, the client, a four-character session label, the time taken and `quiet` (`SESSION_QUIET_MS`, 30 min), and no time of the last call, which would resend the board once a minute per working session (BP-1281). A person's Take It Back records the session in `task.holdTakenBack` (hidden like the hold) for 24 h or until that session, once told, takes the task again with `take_task`, whoever has it in between: that session's moves are refused naming the person, and so is a `take_task` made before any refusal told it, so taking it again is deliberate. Any other session of the same connection is told once as well, since it may be that agent after a reconnect. The app sends the `since` it showed, and a hold taken later is refused with its holder rather than ended unseen. A take-back or a release never puts a task in an active or a done column. Over MCP a plain move into an active column is a take too, for skills installed before the tool existed, but only of a task assigned to nobody or to the agent's own person: on somebody else's it moves the card, holds nothing and says whose it is, and `take_task` is the deliberate way. Assigning a task never holds it. An assignee an agent names over MCP who is not the holder ends the hold, unchanged or not. A write that lost a race to somebody else's change of the task is settled in one place, `settled` in `src/lib/task-service.ts`: a person's is decided again once and then written without the move, an agent's is refused
- **An agent session asks on the task it holds** (BP-1270): `ask_person` (`POST …/tasks/:id/question`, `src/lib/session-questions.ts`) writes the same `task.question` a worker's run does, with `askedBy.kind: "session"`, and leaves the task in its active column. `hold.question` names the open question and is the only thing that says it is open: `liveHold` and `notHeldAgainst` count such a hold as live whatever its `renewedAt`, a `resume` carries it over, and whatever ends the hold (a move out of active, a release, a take-back, another assignee, an archive) closes the question without writing to it, so read it through `standingState` and never by `question.state` alone. The answer goes through the worker's `answerQuestion`, clears `hold.question`, starts the two hours again and moves nothing. Nobody answers with a machine credential, the same person's token included: what tells a person from their own agent is the browser session, not the account. `get_answer` (`GET …/question`) checks `project.read` at each call and says in `holding` whether the caller still holds the task, which an answer outlives. A worker's next run is never told of a session's question (`lastStopOf`), because the worker words it as what an earlier run stopped with. The `agent_asks` notification carries no actor, or the person whose account the agent uses would not be told
- **A run's question** (`src/lib/task-questions.ts`, BP-1267): a worker's step that ends `needs_answer`
  leaves `task.question` (kind, who asked, text, reason, up to four options, the recommended one) through
  `POST /api/workers/:id/questions`, in one write with the move to review and the end of the run. The
  run is still recorded as `blocked`. `question` and `earlierQuestions` (answered ones, the last 20) are
  `select: false`, so only the task's own GET serves them. `POST …/tasks/:id/answer` takes an answer only
  from a person's session (`answersAsAPerson`) that may edit and move the task; the answer, the move back
  to the approved column and `execution.attempts: 0` are one conditional write, so a second answer, a
  claim, a move or an archive in between is **409**. Both writes go through `judgeHold`; a session that
  took the task moved it to an active column, so an answer is then refused naming the holder. A
  claim closes an open question. The answer travels in the next claim's `lastQuestion`, with the chosen
  option in its own words. Task import drops the record and keeps the history row; a person's own export
  holds the answers they gave, and MCP `get_task` only counts the earlier ones.
  On the task's page it is `QuestionPanel` while it waits for an answer or for
  the run that reads it, then a row in `EarlierQuestions` (BP-1285). `GET` task adds `handover`, whether
  anything will run, only while an answer waits for its run. The worker's comment stays, sent with
  `repeatsQuestion`, which skips the comment's personal notification while that machine's run holds the task
  or the kept question is that machine's own, and never on a board with no column to ask in; the page shows a
  pointer where a worker's comment repeats the question (`src/lib/question-in-comment.ts`)
- **A plan for approval** (`src/lib/task-plan.ts`, `worker/src/plan.ts`, BP-1276): a step with the
  capability `plan` reads the code and writes nothing (the sandbox makes the worktree and `.git` read-only,
  for both CLIs), and the run ends with its plan in `task.question`, `kind: "plan"`. It waits like a question
  and spends no attempt (the first `FREE_QUESTIONS` of a task, questions and plans together). A person in the app approves it, with remarks or without, or rejects it, through the
  same answer route; no machine credential can, the PM agent included. The plan keeps the SHA-256 of the
  title, description and checklist texts it was written for (`planBasis`; a tick or a new order is not an
  edit). An approval for another text is refused, and one followed by an edit is out of date, so the next run
  plans again. It is used up once the task reached a done column after it (`finishedSince`, read from the
  activity log). An approval sends the task back to an approved column and, until then, every claim carries
  `plan`, even for an agent that has lost its Plan step: each later step reads it and the remarks, quoted as
  data, and the reviewer gets the remarks alone, as that person's comment. An agent without the step is never handed a rejected, outdated or used-up
  plan, only what the person wrote about it, until the task is done, as a comment beside the last question (`withRemarksOnAPlan`). The PM is not queued to review a task that waits with a plan. A rejection leaves the task
  in review, where nothing claims it, and tells its followers. The step must be first, only once, and have an
  editing step after it (`agent-rules.ts`). Only a worker announcing `plan-step` is given such an agent; a
  worker newer than its board leaves the plan as a comment and moves the task to review. A plan whose
  formatting would hide a part of it is shown as written (`src/lib/plan-markdown.ts`)
- **A run's journal** (BP-1288): what a run does, entry by entry (step, check, file, command), goes from
  `worker/src/journal.ts` to `POST /api/workers/:id/journal`, apart from the phase channel, and is stored
  in `RunJournal`, one document per batch, for 30 days. Its only free words are a path inside the
  repository and a program's name, held to `src/lib/run-journal-shapes.ts` on both sides (the worker's copy
  is compared with it by a test); names of steps, checks and repositories are looked up by the board. Never
  add a field that could hold an argument, file content or model text. The task page reads it every 10 s
  while a run holds the task or a machine may take it. After the end it stands with how that same run ended
  (`lastRunJournal`), and not at all once a later run is known to have ended without one
- **AI gateway** (`src/lib/ai-gateway/`, BP-679/680/681/682): the one door to a model, kept so by `only-door.test.ts`. `openGate` resolves the key (`resolveModelKey`: own key first and never replaced by ours, `needs_plan` on Free, the operator's key only with `ai.managed`) and refuses with 429 once an organisation has spent its allowance; `gatewayChat` (one PM round-trip) and `gatewayAssist` (one AI Assist generation) call and record. Every call is an `AiUsage` row and an increment of the organisation's `AiBudget` counters (`day`, and `month` or `trial`; UTC; unique `{kind, period, organisation}`); an own key is counted apart (`ownTokens`) and never refused. The allowance is `AI_TRIAL_TOKENS` / `AI_MONTHLY_TOKENS` + `AI_MEMBER_TOKENS` per active member above ten, a day at most `AI_DAILY_PERCENT` of it (hosted defaults only with `ORGANISATION_DOMAIN`). Checked before a call and recorded after, so it is soft by at most one call per running turn. What the PM page shows for a project's day is read from the `AiUsage` rows (`src/lib/pm/day-usage.ts`); a worker's run never goes through the gateway
- **Skills** (BP-1262): the organisation's library of written instructions, in the Skills tab of the Agents page, one `Skill` document each with its files' text inside (`src/lib/skill-rules.ts` holds the limits and the name and path rules, and is client-safe; `src/lib/skills.ts` writes). Read by whoever reads the agent blocks, changed by an instance admin from their own session and never by a machine credential, each change in the instance audit log. The library's limits are counted before the write and again after it, and the write that went over is taken back. `previous` holds one earlier version. The name `board-rules` is reserved (BP-1277). Nothing sends skills to an agent yet
- **PM autonomy**: Opt-in per project (Settings → PM Agent → Autonomy). Board reviews run from `pm.autonomy.reviewHour` every `pm.autonomy.reviewIntervalHours` in the project's own timezone; each slot is claimed atomically via `pm.autonomy.lastReviewSlot` (`YYYY-MM-DDTHH`) so it runs at most once. A review gets a server-computed digest (missing acceptance criteria, tasks stuck in a column, duplicate titles — `src/lib/pm/board-review.ts`) and runs with `change_status`/`create_task` withheld. Tasks entering `needs_human_review` are queued in `pmtriggers` and reviewed automatically. Autonomous turns are counted in the organisation's AI allowance like any other and are attributed to the `pm` user.

## Environment variables
```
MONGODB_URI=              # Required — MongoDB connection string
MONGODB_DB=               # Optional — the database, for the app and every script; unset, the one in the URI's path,
                          # else the driver's default, `test`. The backup service has its own, `test` when unset:
                          # change both together, and copy the data first (BP-1188)
OPENROUTER_API_KEY=       # Optional — the PM agent (chat-driven project manager) and AI task generation both
                          # run on it (OPENAI_API_KEY is no longer read). Self-hosted, this is the customer's
                          # own key; with ORGANISATION_DOMAIN it is the operator's, used only by an organisation
                          # whose plan includes managed AI (`ai.managed`: Pro and the trial). An organisation's
                          # own key, stored sealed in Settings → AI key, is used first on any plan and is never
                          # replaced by this one (`src/lib/model-keys.ts`, BP-652). Both run on ONE model,
                          # `Settings.aiModel` (Settings → AI key). Rows created since BP-1006 default to
                          # `openai/gpt-6-luna`; older rows keep what they stored. A project's `pm.model` overrides
                          # it for the PM only (`resolvePmModel`); there is no PM_MODEL and no separate PM default (BP-1006)
AI_TRIAL_TOKENS=          # Optional — tokens a trial may spend of the operator's AI key in all (hosted
AI_MONTHLY_TOKENS=        # default 3,000,000), and a paid plan per UTC month (15,000,000) plus
AI_MEMBER_TOKENS=         # AI_MEMBER_TOKENS (1,000,000) for each active member above the ten included;
AI_DAILY_PERCENT=         # one UTC day may use at most AI_DAILY_PERCENT (20) of that. Counted by the gateway
                          # (`src/lib/ai-gateway/`, BP-679/680) on every PM and AI Assist call; a set value
                          # applies anywhere and `0` turns it off, unset the hosted default applies only with
                          # ORGANISATION_DOMAIN, so self-hosted has no limit until one is set. A refusal is
                          # 429 naming the number and the renewal. An organisation's own key is counted, never
                          # refused. Each person is also held to 20 AI Assist generations per 15 minutes (BP-323)
PM_MAX_TOKENS=            # Optional — PM agent max output tokens per call (default: 8192)
TOKEN_EXPIRY_TICK_MS=     # Optional — how often expiring GitHub/GitLab tokens are looked for and their
                          # board's owners told, once per token, a week ahead (default 3600000; 0 off;
                          # under 1000 or not a number falls back to the default and says so) (BP-1109)
JIRA_SYNC_TICK_MS=        # Optional — how often every board connected to Jira is synced both ways
                          # (default 300000; 0 off; under 60000 or not a number falls back to the
                          # default and says so). Only after somebody has synced the board by hand once,
                          # never while Jira's Retry-After runs or with a token Jira turned down (BP-686)
PM_SCHEDULER_TICK_MS=     # Optional — PM autonomy scheduler tick (default: 300000)
DATA_MIGRATIONS_AFTER_MS= # Optional — how long after boot the `after` data migrations start, so the old
                          # deploy has drained (default 60000; 0 off, which the e2e servers use; anything
                          # but a whole number up to 2147483647 falls back to the default and says so) (BP-1189)
WEBHOOK_SIGNING_SECRET=   # Optional — HMACs outgoing webhook deliveries (x-boardplanner-signature)
                          # as set; with ORGANISATION_DOMAIN each organisation signs with its own key,
                          # HMAC(secret, its id), which project owners read in the Webhooks panel and
                          # the API never serves on a single-organisation instance (BP-669)
DIGEST_HOUR=              # Optional — hour the opt-in daily digest goes out (default 7); an organisation's own
                          # Organisation.digestHour wins (BP-667)
DIGEST_TIMEZONE=          # Optional — the zone that hour is read in (default Europe/Warsaw); Organisation.timezone wins
DIGEST_TICK_MS=           # Optional — digest scheduler tick (default 300000)
GITHUB_SYNC_TICK_MS=      # Optional — how often every project with a GitHub token is re-synced,
                          # which is what keeps a pull request's CI badge current (default
                          # 300000, floor 60000, and a value that is not a number falls back to
                          # the default and says so). 0 turns the background sync off; the button
                          # in project settings and the one on a task still work. A tick refreshes
                          # links only — it never moves a task between columns, because that write
                          # needs an author and a tick has none. Costs up to 84 GitHub requests per
                          # GitHub repository of each project per tick (44 in the ordinary case; a project
                          # that lists several repositories is read in a round each, BP-1068). Two of them
                          # read which checks the base branch requires, once per base branch in a tick, so
                          # pull requests onto twenty different branches make it 122 (BP-1311). Plus 1–13
                          # for the first repository's deployments on an
                          # organisation with reports.insights (BP-878), against a 5,000/hour limit
                          # that is **per GitHub account**, not per project — so raise this, or use
                          # a token per board, if one account's token is pasted into several
                          # projects (BP-443)
GITHUB_API_BASE_URL=      # Optional — where GitHub's API is (default https://api.github.com).
                          # An operator's setting, never a project's: a board naming its own
                          # host would be a request forgery with that project's token attached.
                          # It also says where GitHub is for a reader — but only when it is one
                          # of GitHub's own API shapes (`api.*` with no path, or `.../api/v3`),
                          # from which the WEB host is derived for a legacy `githubRepo` and for
                          # provider classification (BP-634). A proxy in front of api.github.com
                          # is neither shape and leaves both at github.com, because a proxy's
                          # address is not a repository's
OIDC_ISSUER=              # Optional — sign-in through any OpenID Connect provider (Keycloak, Authentik,
OIDC_CLIENT_ID=           # Entra, Okta…), all three together; the redirect URI is PUBLIC_ORIGIN +
OIDC_CLIENT_SECRET=       # /api/auth/oidc/oidc/callback. Plain http only for an issuer on loopback
OIDC_LABEL=               # Optional — the button's name (default "Single Sign-On") (BP-828)
OIDC_ADMIN_GROUP=         # Optional — at each sign-in through OIDC_ISSUER, an account in this group is
                          # made an admin and one outside it a member, never the last active admin;
                          # no groups claim at all counts as outside (src/lib/oidc/admin-group.ts).
                          # Refused at startup with ORGANISATION_DOMAIN: one IdP group would be admin of
                          # every organisation (BP-892)
OIDC_GROUPS_CLAIM=        # Optional — the ID token claim holding the groups (default "groups") (BP-833)
GOOGLE_CLIENT_ID=         # Optional — sign-in with Google, the same code path at Google's issuer;
GOOGLE_CLIENT_SECRET=     # redirect URI PUBLIC_ORIGIN + /api/auth/oidc/google/callback (BP-828)
PASSWORD_SIGN_IN=         # Optional — on (default) or off. Off: every password endpoint answers 403,
                          # the pages offer providers only, accounts come by invitation, an empty
                          # instance is set up through a provider (intent "bootstrap" with the setup
                          # code), and a stored password is no way in — linking or unlinking a
                          # provider then needs a sign-in under 10 minutes old instead (RECENT_SIGN_IN_MS),
                          # as it does for any account with no password. Refused at startup unless a
                          # provider is configured, and for any other value. Once the database answers,
                          # a WARNING is logged when no active admin could sign in through one,
                          # linked or by a confirmed address it vouches for (adminsLockedOut, BP-840);
                          # it does not stop the app, since a demotion can reach that state. Admins keep two
                          # password-free actions in PUT /api/users/:id: confirmEmail, signOutEverywhere (BP-830)
GITHUB_OAUTH_CLIENT_SECRET=
GITHUB_OAUTH_CLIENT_ID=   # Optional, with the secret above — sign-in with GitHub, an OAuth app of its
                          # own (not a project's PR token); redirect URI PUBLIC_ORIGIN +
                          # /api/auth/oidc/github/callback. The person is read from /user and
                          # /user/emails (GITHUB_API_BASE_URL, else the site's own API). GitHub never
                          # links by address at sign-in — its `verified` speaks for no domain — only
                          # from Settings → Security or an invitation, which may name any verified
                          # GitHub address (BP-829)
GITHUB_OAUTH_BASE_URL=    # Optional — where GitHub's sign-in pages are, when GITHUB_API_BASE_URL is
                          # a proxy and the site cannot be derived from it; default derived as for
                          # pull-request links (github.com, or an Enterprise Server's /api/v3 site).
                          # An https origin with no path (http only to 127.0.0.1/[::1]); otherwise
                          # GitHub is off. The site is the GitHub identity's issuer: changing it
                          # later orphans every existing GitHub link
OIDC_RELAY_ORIGIN=        # Optional — another address of this instance that every provider sends
                          # the browser back to: redirect URI OIDC_RELAY_ORIGIN +
                          # /api/auth/oidc/{oidc,google,github}/relay, which finds the sign-in by its
                          # state and forwards the answer unchanged to the callback on PUBLIC_ORIGIN
                          # (BP-851). With ORGANISATION_DOMAIN it is the platform's (login.…): it finds
                          # the sign-in in whichever organisation began it and forwards to that
                          # organisation's own host, because Google takes no wildcard redirect URI for
                          # organisation subdomains (BP-895). A bare https origin (http only to
                          # 127.0.0.1/[::1]); anything else stops the app at startup. Unset: providers
                          # return to PUBLIC_ORIGIN's callback, as before. Set it in a deploy after the
                          # one that ships it; removing it strands sign-ins begun in the last 10 minutes
SMTP_HOST=                # Optional — Email notifications
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=
SMTP_FROM=
ENCRYPTION_KEY=           # 32 bytes (hex or base64) — without it integration tokens and chat webhook
                          # URLs (project team channels, personal) cannot be saved; a wrong-length
                          # key stops the app from starting. Each organisation seals under its own data
                          # key, HKDF(this key, its id) — `enc:v3`, so a secret copied onto another
                          # organisation's row does not open; a value stored under the key itself
                          # (v1, v2) or in the clear is refused, not read (BP-898, BP-900)
ENCRYPTION_KEYS_OLD=      # Optional — comma-separated retired keys, so a rotation can still decrypt
LICENCE_KEY=              # Optional — a Pro licence, Ed25519-signed, verified against the public keys
                          # in src/lib/licence-keys.ts on every getOrganisation(); nothing is stored. A bad
                          # key is a startup warning and the Free plan; expired keys keep Pro for 14
                          # days. Signed by the licence service, or scripts/sign-licence.ts (BP-650).
                          # Self-hosted only: it must float (a key naming an organisation is refused),
                          # and with ORGANISATION_DOMAIN set it is ignored with a warning — each
                          # organisation's plan is then the v2 key bound to it, stored on its row by
                          # POST /api/platform/organisations/:id/licence (BP-891)
PLATFORM_REQUEST_KEYS=    # Optional — `keyId:x,...`, the licence service's Ed25519 request keys (public
                          # halves). That endpoint accepts only a request signed by one over method,
                          # path, x-bp-timestamp (±5 min), single-use x-bp-nonce and the body's SHA-256;
                          # unset, it refuses everything (src/lib/platform-request.ts). What is signed is
                          # the WHATWG-normalised URL's pathname + search, so the query is covered. These keys are the platform operator: the licence service, which
                          # has no account here and alone reaches /api/platform/* (withPlatformRequest in
                          # src/lib/platform-route.ts) — the organisations list, the platform audit log
                          # (PlatformAuditLog, outside every organisation) and the licence push (BP-892)
LICENCE_SERVICE_URL=      # Optional, with LICENCE_PULL_KEY — the licence service's origin (https; http only to
LICENCE_PULL_KEY=         # loopback) and Board Planner's own Ed25519 key {keyId,d,x}. With ORGANISATION_DOMAIN,
                          # once a minute after boot and then every LICENCE_PULL_TICK_MS (default a day, 0 off),
                          # each served organisation asks POST /api/organisations/licence, signed like a platform
                          # request with the service's host, and any key returned is stored through the same
                          # checks as the push (storeOrganisationLicence: bound to it, newer, compare-and-set).
                          # A new organisation also asks once, at sign-up and whatever LICENCE_PULL_TICK_MS says, waiting at most 4 s and never failing the sign-up (BP-929).
                          # One without the other stops the app at boot (BP-897)
BOOTSTRAP_TOKEN=          # Optional — setup code for the first account; unset, one is generated and
                          # printed to the server log while the instance has no users (BP-325)
ORGANISATION_DOMAIN=      # Optional — e.g. board-planner.com: organisations live on <slug>.ORGANISATION_DOMAIN, the
                          # Host header names the organisation, every address is built from the organisation's slug
                          # (organisationOrigin), and the bare domain and reserved names (app, login, www…) are
                          # the platform. Unset (self-hosted): one organisation, PUBLIC_ORIGIN, as before. A
                          # value with a scheme, port or path stops the app at boot (BP-666)
ORGANISATION_DEFAULT_HOST= # Optional, with ORGANISATION_DOMAIN only — the host the default organisation keeps when
                          # an instance moves to subdomains, e.g. app.board-planner.com: it answers as that
                          # organisation though `app` is reserved, and its links are built on it, so its people,
                          # sessions, tokens, MCP and workers notice nothing. Its label must be a reserved one, or
                          # it must lie outside the domain; set and unset it together with ORGANISATION_DOMAIN,
                          # which also needs TRUSTED_PROXY_HOPS above 0. Webhooks are then signed per project for
                          # every organisation, the default one included: a receiver verifying the instance's
                          # WEBHOOK_SIGNING_SECRET needs the project's key from Settings → Integrations (BP-671)
ORGANISATION_REQUESTS_PER_MINUTE= # Optional — authenticated requests one organisation may make in a minute,
                          # counted after the credential and the host check (an anonymous caller spends
                          # nobody's); past it 429 with Retry-After and the reset time. One account or
                          # machine may spend half of it, and what that share refuses does not count
                          # against the organisation; an administrator's own session is never held to the
                          # organisation's minute, so they can stop a runaway credential. Default 6000
                          # with ORGANISATION_DOMAIN set, off without; 0 is off (BP-894)
ORGANISATION_STORAGE_MB=  # Optional — uploaded files one organisation may keep; past it an upload is
                          # 413. With ORGANISATION_DOMAIN set the default follows the plan: 1024 on Free,
                          # 20480 on Pro and its trial (`storageLimitFor`, BP-967); off without it. A value
                          # set here holds for every plan and offers no upgrade; 0 is off. Over the ceiling
                          # after a downgrade nothing is deleted, so new uploads stay refused until files
                          # are deleted (an instance admin's list of the largest, from an interactive
                          # session only, under Settings → Organisation, BP-1025; or the deletion of the
                          # task, comment or board that named them, BP-1054) or the plan gives room. A Pro
                          # organisation at 20480 is told to write to contact@board-planner.com about Enterprise
                          # Settings → Organisation shows an admin the usage (`/api/organisation/storage`)
LEGAL_TERMS_VERSION=      # Optional, with ORGANISATION_DOMAIN only — the date (YYYY-MM-DD) the cloud's Terms of
                          # Service and Privacy Policy (board-planner.com/legal/terms, /legal/privacy) took effect.
                          # Set, every account made in the cloud — organisation sign-up, an invitation, the
                          # SSO join and invitation pages — needs `acceptTerms: true` (400 without), and the
                          # version and time are stored on the user and, at sign-up, on the organisation with
                          # its creator. Bump it only for a material change. Unset, or without
                          # ORGANISATION_DOMAIN, no terms are shown; a malformed date stops the app at boot
                          # (src/lib/legal-terms.ts, BP-939)
DEAD_ORGANISATION_DAYS=   # Optional — an organisation with no plan, whose plan ended that many days ago and where
                          # nobody has used it (a sign-in, a session, an API token, a worker, a connected app) for as
                          # long, is mailed to its administrators, suspended 30 days later and deleted after it; use
                          # or a plan at any point before the delete cancels it, and an operator's resume voids the
                          # notice. Default 60 with ORGANISATION_DOMAIN set, nothing without; 0 is off, anything
                          # under 30 is refused (src/lib/dead-organisations.ts, BP-674)
SETUP_GUIDE=              # Optional — on (default) or off. Off: the sidebar's setup guide is shown to nobody on
                          # the instance (GET /api/projects/:id/setup-guide answers {show: false, steps: []}); a guide
                          # somebody hid before stays hidden when it is turned back on. Any other value stops
                          # the app at startup (BP-1166)
APP_ORIGIN=               # Comma-separated origins allowed to write — the CSRF allowlist, together
                          # with PUBLIC_ORIGIN, whenever a request carries no Sec-Fetch-Site (BP-361)
TRUSTED_PROXY_HOPS=       # Proxies appending to X-Forwarded-For in front of the app; default 0,
                          # which ignores the header. The login throttle keys on it, so on a
                          # proxy-less deployment a forged header used to reset every counter (BP-318).
                          # While it is 0, a throttled request carrying the header makes the app warn
                          # how many entries it held; that count is the value to set, measured from a
                          # sign-in attempt of your own. Each new count is reported, then at most one
                          # per ten minutes past four of them; an empty header is not (BP-774).
                          # Provider sign-in (oidc start/callback/signup) and invitation use are not
                          # throttled at all while it is 0, their secret being a random cookie or
                          # token: one shared bucket would let anybody stop everybody (BP-840).
                          # So with no address are the reset and e-mail-confirmation links (spent
                          # before they are hashed for), device enrolment (sha256; the pending cap
                          # drops the oldest) and OAuth client registration (rows nobody approved
                          # are capped at 1000 and expire; none is evicted under 15 minutes old,
                          # past that registration answers 429, from any address, until some are
                          # older (BP-1046: an IPv6 client counts as its /64, so only a host with a /56 or /48 still
                          # rotates, over 256 or 65,536 keys); src/lib/oauth-clients.ts);
                          # platform sign-in keeps
                          # a shared bucket because it mails whoever is typed (BP-1030). With hops
                          # above 0 a request that yields no address is logged once a quiet period
COOKIE_ALLOW_INSECURE=    # 1: plain session cookie (no Secure, no __Host-) for plain HTTP. auto:
                          # the same only while PUBLIC_ORIGIN and every APP_ORIGIN are http:// and
                          # the sign-in's Origin is not https — what docker-compose.yml passes.
                          # Empty or unset: secure (BP-773)
PORT=                     # `npm start` (scripts/start.mjs) reads it from the environment, then from
                          # .env.production.local, .env.local, .env.production, .env; default 3000
                          # (BP-775)
PUBLIC_ORIGIN=            # This instance's own address, at runtime. Required for /api/mcp, both
                          # /.well-known documents and the PM OAuth redirect_uri, which answer 500
                          # without it rather than falling back to a request header (BP-316).
                          # Falls back to APP_ORIGIN only when that names exactly one origin.
                          # Every link the app sends (mail, chat, Superhuman Docs, worker enrolment) and the
                          # OIDC sign-in redirect URI are built from it; nothing reads
                          # NEXT_PUBLIC_APP_URL, which would be a build-machine literal in the
                          # published image (BP-766).
                          # WARNING: a second origin in APP_ORIGIN with PUBLIC_ORIGIN unset turns
                          # every link off (and MCP, enrolment, password reset refuse)
```

## Build
```bash
npm run build                    # Next.js app
docker compose up -d --build     # app + MongoDB 4.4, no local Node or Mongo needed
```
`next.config.ts` emits `output: "standalone"` only when `BUILD_STANDALONE` is set, which the Dockerfile
does — `next start` refuses standalone output. Railway builds that Dockerfile and runs `node server.js`.
Every `vX.Y.Z` tag also publishes `ghcr.io/rafalpodles/board-planner:<x.y.z>` and `:latest`
(amd64 + arm64, `.github/workflows/release.yml`), which `docker-compose.yml` runs by default; `--build`
builds the checkout instead. The image bakes in no address — see [README.md](README.md).
Releases are cut by merging release-please's PR, which tags `vX.Y.Z` and runs `release.yml` in the
same run; a tag pushed by hand still releases too — see [menubar/RELEASING.md](menubar/RELEASING.md).
Homebrew (`rafalpodles/homebrew-tap`, cask `board-planner-worker`) picks each release up within the hour
by itself (BP-1131).

## Deploy
Railway auto-deploys from `main` branch. `railway.json` sets the app's healthcheck: `/api/health`, which touches neither the database nor a credential, waited on for up to 600 s. Next holds every request that reaches a route until `register()` returns, so a deploy whose boot exits (a malformed variable, a failed `before` migration) is marked failed and the previous deployment keeps serving (BP-1194). Only an exit fails it: whatever boot logs and survives (a database down or misconfigured at boot, a later boot step) goes live. A `before` migration must finish well inside those 600 s: a deploy cut off mid-run leaves its claim to go stale for `MIGRATION_LEASE_MS` (5 min) before the next deploy may take it over.
App: https://app.board-planner.com

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
