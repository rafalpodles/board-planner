# Board Planner execution worker

Claims approved tasks, runs Claude Code headless in an isolated git worktree, enforces the merge
gates and carries a task through to `done` — with nobody at the keyboard.

The worker talks to the app over REST with a Bearer token and never touches MongoDB directly: the
app runs on Railway while the checkout lives on a laptop behind NAT, and a machine executing
agent-written code has no business holding database credentials.

A single worker process can serve more than one project: it registers once, it is offered whichever
projects its owner can reach and it has a checkout of, and the poll loop claims from each in turn.

User-facing documentation lives on the docs site, under **AI and automation → Execution
workers**: what the gates do, how to enable a project, which tasks get picked up, and how to stop a
machine. This file is the operator's view — what has to be true on the box itself.

## How one task runs

```
claim → worktree → claude -p → clean-tree check → gates → push → PR → review column
claim → … → PR → merge → done                 (when the agent ends with a Merge step)
```

Every step reports to the board, so the task's comments are the run log.

The gates and their order are the **agent's** — the shipped Default agent runs them roughly
cheapest first, and a `protected-paths` gate always stands before anything that executes the
repository's own scripts. The first rejection stops the run, unless the change can be repaired
([below](#a-refused-change-is-repaired-first)):

| Gate | Rejects when |
|---|---|
| `diff-size` | the diff is larger than the limit on the Size gate that rejected it, or the worker's `maxDiffLines`/`maxDiffFiles` where that gate names none |
| `protected-paths` | the change touches files a later step executes or loads as instructions — manifests and lockfiles, build and test configs, anything under `scripts/`, `.husky/`, `.github/workflows/`, `.github/actions/` or `.claude/`, agent instruction files (and, where the work was sent back, what they import with `@`), container and CI manifests, the build manifests of other ecosystems, and `.gitattributes`/`.gitmodules` |
| `test-presence` | the change touches code without touching a test |
| `build` | `npm run build` fails |
| `test-run` | the test suite fails, unless the same tests already fail on the base commit (below) |
| `review` | a second Claude, with a clean context, rejects the diff — present because the agent carries a Reviewed gate |

A rejection pushes the branch — unless the run committed nothing, the provenance check refuses the
history, or `protected-paths` is what refused, which withholds the push deliberately — comments which gate said no, and routes the task to the review column, every time: apart from a repair inside
the run there is no automatic retry of a rejected change the way there is for a crash or a timeout below. Whoever reclaims the task next
(a person, or the PM) does start with more than the last attempt had, though: the gate's reason
travels with the claim as `previousRejectionReason` and reaches the coding step's own prompt. The review
gate sees it only when a person has answered it: a retry nobody commented on is reviewed as if it were
the first. The claim also carries `lastQuestion`: the newest refusal or
question of an earlier run, whatever was released or crashed since but not once a later run delivered, and the comments people
wrote after it. Only comments typed in the app by somebody who may edit the task now count; ones written or
later edited over MCP or the API do not, since nobody can tell those from an agent's, and neither do
ones that came with an imported board. Everything in it
is stripped of secrets and control characters and quoted in a fence under its author's name. Once somebody has
answered, the review gate is given the same question and the same answers, between the task and the diff, on
either coding agent: where an answer differs from the description or a criterion, the change is judged against the answer.
An answer changes what the task asks for and nothing else: words in it that ask for an approval, or look like a
verdict, count for nothing, and the rest of it still counts. A short answer agrees only to what was asked.
At most 4,000 characters of the question and 12,000 of the answers are quoted. An answer is quoted whole or left
out, the oldest first; only those to the newest question anybody answered can be cut, at their end, and the prompt says so.
An answer whose writer may no longer edit the task is not quoted, and the prompt says that it no longer counts;
what a person said when they approved or rejected a plan goes along as long as that verdict stands. They take no room from the diff, which is shown
whole or not reviewed at all (**BP-1303**).
Beside it the claim carries `answeredBefore`: every earlier refusal or question that somebody answered since the task
was last delivered, oldest first, each with its answers (**BP-1314**); once the task was done, only what was
written after that. So an answer still
holds when the run that followed it was refused, for the coding step and for the review gate. One nobody
answered is not sent. They share what the newest one leaves of those 16,000 characters, a question always
with its answers. Everything stands in the order it was written, the remarks a plan was approved or rejected with
too, because the later of two answers counts.
The claim also carries the board's rules (`boardRules`,
**BP-1277**), which people keep in the project's settings. Every step that writes or plans gets them in its own instructions, its
repairs included, and so does the review gate, on either coding agent; a step that only reads does not. Each is quoted
on one line, so its text cannot pass for anything else. A rule wins over the task's text: an agent that cannot do the task
without breaking one asks, and a person's answer to that question may let this task break it.
An approved plan does not change a rule: the
Plan step gets the rules too, and asks before it writes a plan that would break one. Nothing else makes an exception. The server sends them only to a worker that says `board-rules`
in `X-CP-Capabilities`. Rules the worker cannot read whole start no run: the task goes back with the attempt counted,
and the worker says that it needs an update. A second attempt rejected for the exact same reason gets a
comment saying so, rather than one that reads like a fresh finding.
A `protected-paths` rejection also records the change on the task, so that a person can read it
there and **accept** it: the machine then pushes that exact commit and opens a pull request. See
[Accepting a refused change](#accepting-a-refused-change). A change with a commit under it that the run
did not make is not offered that way, and the comment names the commit (BP-1315).

The coding step is also told what the board holds around the task, which the claim carries as
`taskContext`: the task's own fields by name, the tasks linked to it with their column and the kind of
link, and the epic it is part of with its description. The board picks it at the claim, as far as the
machine's owner may read at that moment. A task of another board is its key and nothing else, and not
even that where the owner cannot read that board; archived tasks are left out. It is quoted as other
people's words, in that order, under one limit of 12,000 characters, and the prompt says what did not
fit. The review gate is not told any of it. The run's record says how much was sent, in counts and
characters. A board older than this worker sends none, and the prompt is then what it was.

A picture somebody put in the task reaches the coding step as a file it can open. The claim lists the
uploaded files that the description, the acceptance criteria and the comments name, as `namedFiles`;
comments count by the rule above, whenever they were written, and so does what a person wrote on the card
of a question or a plan, but not a file named only in the option they chose, which is the agent's wording
(BP-1329). Before each coding step the worker asks
the board for them, one at a time, and the board gives a file only to the machine that holds this run of
this task, and only one of the same board. They go into `cp-pictures-<pid>-…` in the temp directory, outside every
checkout. The files are read-only, and they are removed as the step ends, however it ends, and what
a killed worker left is removed at the next start. PNG, JPEG, GIF and WebP, told by their bytes: at most ten a step,
5 MB each and 20 MB together: those in the answers to what stopped the task since its last delivery first, then the
description, the criteria, and the other comments from the newest. The prompt names each file left out and why, and
says when its text names an uploaded file by address that the agent does not have. The review gate is
not given them, and is told so when the task or an answer it reads names one (BP-1325). A picture that
cannot be fetched fails no run: on a board older than this worker, or one that does not answer, the step
works without.

A change may not hold a given picture. Codex has a shell and could copy one into the worktree, so every
commit of the run is checked: a staged file with the same bytes, in the worktree or as git stores it,
ends the run for a person, naming the file, unless the commit the run started from or its history already
holds those bytes. When the history cannot be read within a minute, the run ends for a person too. A picture that was
converted, resized or encoded into another file is not recognised. To have a picture of the task in the
repository, add it to the base branch yourself and run the task again; the prompt tells the agent to stop
and say so when the task asks for that. The run's record says how many pictures it was given.
Both tools were measured to open a picture by its path under this worker's
profile: Claude Code 2.1.358 with `Read`, Codex 0.167.0 with `view_image`.

An agent that needs a person's decision ends its step with `needs_answer`: one question, why it
matters, up to four options and the one it recommends. The worker strips secrets and control characters
from it, shortens what is too long, posts it as a comment exactly as written (in a block
of its own, never as Markdown, with a sentence on what becomes of the run's files) and leaves it on the task (`POST /api/workers/:id/questions`), which goes to the
review column. Somebody signed in to the app who may edit and move the task answers it (`POST
/api/projects/:id/tasks/:id/answer`): the task returns to the approved column it came from with all its
attempts back, and the answer reaches the next run in `lastQuestion`. No token, connected app or machine
can answer. A new claim closes a question nobody answered. A question that could not be delivered
waits in the outbox; if the task has left the run by then, a comment says it could not be kept on the
task. The next run gets the comments written since the question was recorded, so one
written while it still waited in the outbox is not among them. A board older than this has no such endpoint,
so there the worker posts the comment and moves the task, and the run is recorded as `blocked` on
either. The comment says `repeatsQuestion`, so a board that shows the question on the task's page sends
people one notification about it rather than two; an older board ignores that.

A step with the capability `plan` reads the code and changes nothing. Neither CLI may write in the
worktree or in the clone's `.git` while it runs: the sandbox leaves it one throwaway folder, and nothing is
committed after it. Its plan, without secrets and at most 8,000 characters long, goes to the same endpoint
with `kind: "plan"` and the `basis` the claim came with, which names the text the task had then. The run ends
there, recorded as `blocked`, and the task waits in the review column for somebody in the app to approve or
reject the plan. The claim of the next run carries `plan`. Once approved, the step is passed by and the model
steps get the plan, quoted as an agent's words, and the person's remarks apart from it; an agent without the
step gets them too. A person who stops the run while it plans gets no plan, and the next run starts on one
again; a plan that reached the board before this machine heard of the stop is kept, and waits for an answer. An approval counts until the task is edited or reaches a done column. After that, or once rejected,
the plan goes to a new Plan step instead. The review gate gets the remarks as a comment of that person, while the approval counts, and never hears of the plan. A worker says it can
do this with `plan-step`; a board hands such an agent to no machine that does not. Under
`CP_ALLOW_UNCONFINED_AGENT=1` nothing stops the step from writing, and the run still ends with its worktree
deleted and no commit of it carried on.

**The run with the answer goes on from the step that asked (BP-1268).** When a step asks, the worker
commits what that step wrote, as it would at the step's end, removes the worktree and records in
`kept-work.json`, in its state directory, the commit, the step, the agent and the checks that passed. The
next run of the task on this machine builds a new worktree from that commit and begins at that step: the
steps before it are not run again, the agent is told which files are already changed, and every check after
the step runs. Ignored files the step wrote are not carried over. The commit is not pushed, so only this
machine has it. A check that passed before the question is not run again, also where a setting it reads,
such as the size limit, was changed since. The one exception is the last `build` before the first tests: the
new worktree has nothing installed, so it runs again just before them. A step that writes gets no
dependencies installed, as the first step of any run does not. For ten minutes after the answer the board therefore offers the task to no other machine of
the same owner while this one is taking work; after that any of them may take it.

A run starts over from the base branch, and a comment on the task says why, when the machine that took it
does not have the work, when the agent was edited since, when a plan it followed is no longer approved,
when the question is more than seven days old, when the commit cannot be used or when the task now works in
several repositories. A plan that waits for approval keeps no work. A run in several
repositories, and one whose question came from a repair of a refused check, always starts over. The work is
given up once a later run has pushed past it or the worker or the server has refused to push it, and not for
a server that did not answer or had a fault of its own. Nothing is kept for the next run,
and the comment names the worktree instead, when somebody else committed in it or when its changes could
not be read. The branch of a question nobody answered stays in the checkout, as any commit nobody pushed
does. So does every run when either the board or the worker is
older than this.

An agent that cannot finish for another reason stops with that reason, which goes on the task as a
comment, and the task goes to the review column. For both, the first five questions of a task spend no attempt; from the sixth each
spends one, as every question does on a board older than this worker. A usage limit returns the task to the queue with its attempt refunded — it is not the
task's failure. A crash or timeout also returns it to the queue, but spends the attempt, so a
repeating failure runs out of retries and lands in front of a human instead of cycling forever.

The pull request carries the agent's summary and, under it, the gates the run passed before it was
opened — each with the commands it ran (`npm ci --ignore-scripts --no-audit --no-fund` and
`npm run build` for `build`, `npm test` for `test-run`) and how long it took (BP-780). The agent
is told that the worker runs these checks after it, so its summary does not claim the tests were
never run. A Claude Code step is also told it has no shell, which it has not; a Codex step is not,
because Codex reads and edits the repository through its own shell (BP-1138).

The run's record sends the board the same by name and result, with the address of each pull request
and the commit pushed to it. Only a gate with a result for exactly that commit is listed, and a gate
that is not listed has not passed: it ran before a later commit, could not run, was never reached, or
is a `build` or `test-run` that passed on files the worker could not show to be the commit's, because
an earlier gate had changed them or `git status` failed. The last of these is named in the pull
request, and in the worker's log with the reason. A gate that passed started on the commit's files;
what it changed while it ran, and files git ignores, are not checked (BP-1257).

A commit the run pushed to the task's branch without opening a pull request for it is named apart, in
`pushedCommits`, with the same results and, in a run over several repositories, the board's id of the
repository. A refused run pushes one for inspection, and the pull request of an earlier run may then
carry it. It is no delivery. A run stopped after it pushed leaves a record too; one stopped before
that leaves none, unless a person stopped it from its task, which is always recorded. A push that gets no answer counts as landed when the remote then has the commit;
when that stays open, the record has no `pushedCommits` at all: the remote cannot be read, the branch
has moved to another commit, or the push timed out, which a slow remote may still finish. An empty list says
that this run pushed none, and not that nothing newer is on the branch: a worker that crashed leaves
no record, and neither does the push of a refused change a person accepted.

When the base branch has moved since the run began and changed a file the pull request changes too,
the worker says so in the description, with the two commits and the files (BP-1295). It is asked once,
right after the pull request is opened; a later attempt replaces or removes what an earlier one wrote.
The same goes for the pull request of a refused change a person accepted, where the time between the two is
the longest; if it cannot be found out there, the worker's log says so and the change stays delivered (BP-1307).

### A refused change is repaired first

When a check refuses what the change did, the worker sends what it printed back to the last step before it that
writes code, with that step's tool and model, and then runs every check again from the first (BP-1273,
`repair.ts`). At most two repairs a run.

- **Only what the change can have caused.** A failed build after a good install, failed tests, missing tests,
  a diff that is too large, and a reviewer's refusal. Never a failed install, a timeout, protected or
  instruction files, a tampered checkout, a review that could not finish, tests that fail on base too, or a
  program or package that is missing with and without the change. And not once the run has pushed, nor with
  less than five minutes of it left.
- **What the step is told** instead of its own prompt: the files the change touches, which check refused it,
  and what that printed, standard output and errors cut apart so that warnings on one do not push the failure
  off the other. It is scrubbed of secrets and quoted as data. A plan a person approved goes along with their
  remarks, as what the change follows and not as work to do again. It is told to leave running the checks to the
  worker. The review gate is never told of a repair; the comment on the delivered change lists what was refused
  and repaired.
- **What is taken back first.** Files the check left behind, and edits it made, so that they are in no commit.
  Files git ignores go too when this check added them, so that no later check reads them. One that was there
  before and the check changed stays as it is, and so may an empty folder. A repair that commits a file a check
  wrote is refused.
- **Tests stay.** A repair may edit tests. The usual ways to remove, rename or skip a test are refused, as
  `test-cases.ts` reads them in the source of the common languages, file by file. Other ways are not seen: a
  name built while the test runs, a skip moved within a file, a weaker assertion. Those are for the reviewer to
  see, and an agent without a Reviewed gate has nobody to see them.
- **It ends the run** when the repair fails, runs out of time, meets the usage limit or commits nothing, when
  the same check then refuses in the same way (but for times and process ids), when no check may run over what
  the repair left, when a check ran out of time with less of the run left than it usually gets, when the repair
  put a picture of the task into the change, or when the agent answers that the change did not cause this, which
  the comment quotes. The task then keeps the refusal that was being repaired, and the branch the commit it
  judged. After two repairs, or a refusal nothing can repair, it is the latest refusal and commit. Either way the
  comment says what was sent back, and the attempt is spent. A worktree that cannot be put back is kept, the
  comment says where it is, and nothing of the repair is pushed.
- **A question asked in a repair** ends the run as any question does. The refused commit is not pushed and stays
  in the kept worktree, and the comment says what was being repaired.
- **A person who stops the run** during a repair gets the refused commit pushed, by the rules of any other stop,
  and nothing of the repair. Once the repair is in and its checks run again, it is the repaired commit. The
  comment says which.
- **A run that continues from a commit** can have that earlier work repaired too. A repair that comes to nothing
  goes back to it.
- **The record** has the number of repairs and what those calls cost, which is part of the run's cost. The
  reviews that run again are in the run's cost only.

- **In several repositories** (BP-1294) the step is told which one refused and what the change touches in each,
  and may change any of them. Every check then runs again in each one that carries a change. Two repairs in all,
  not for each. The rules on tests and on what is taken back hold in each, and a repair that is not taken is
  taken back in every one.

### Tests that were already failing

When the suite runs to its end and fails, the worker runs it again on the base commit before it blames the
change (BP-1295, `base-tests.ts`). Nothing runs on base while the tests pass. For a run that continued from a
commit, base is the merge base, without the earlier commits: tests repaired on the base branch since then are
still red there.

- **The same run.** The Builds gate before the tests, if the agent has one, and then the Tests gate: the same
  commands, working directory, time limits and confinement, in a clean checkout of its own beside the run's
  worktree, removed afterwards. Both count against the run's ceiling.
- **The same failure.** Base is blamed only when nothing the suite said speaks against it. The failing tests
  are read from the whole output (`gates/suite-failure.ts` knows vitest, jest, mocha, `node --test`, TAP,
  Playwright, pytest, unittest, go, cargo, Maven, Gradle and RSpec), without their order, timing, place or
  paths, and each name as often as it is printed, since two tests can share one. A name that fails more often
  with the change makes it the change's, and the comment says which. Otherwise the exit codes must be the same
  and the change may print no line that base does not print as often, whatever it says: a formatter prints the
  name of a file and nothing else. A line, or a number in one, is left out only in the shape a runner is known
  to print it in (`gates/compared-lines.ts`): passing tests, totals, how long a test took, the line number of
  a stack frame, a download of Maven's. Everything else is compared as printed, a check's own percentage or
  duration included. Past 50,000 lines or 5 million characters nothing is compared. A runner that names no
  test has to print the same both times. A check that fails without printing anything, beside tests that were
  red already, cannot be seen this way, and base is blamed for it.
- **Limits.** Undecided although base is red, because the output cannot be told from a new failure: a change
  that adds a group to `jest --verbose` or mocha, moves the lines of the red test's own file, adds a skipped
  test, or changes the numbers of a coverage report or the time stamps of a log; Playwright's `line` and `dot`
  reporters with retries, and vitest's `tap-flat`. So is a runner whose output is known in part (mocha, cargo,
  RSpec) or not at all (PHPUnit), where it prints anything else that moves. Undecided costs nothing new: the
  failure counts as the change's own, as it did before base was asked. The other way round, a line that begins
  with a tick or with `ok` and a number is taken for a passed test whatever follows, so a check that reports a
  problem that way is not seen. And a secret with a space in it can lose its beginning, and show the rest, in
  the end of an output where nearly everything after it is hidden too. A key that is cut off before its end is
  not recognised where its lines are wrapped at under 32 characters.
- **Base is the reason.** The run is recorded as a machine fault, the task goes to the review column with its
  attempt given back and a comment naming the tests and the commit, and the branch is pushed for inspection
  (in a run in several repositories, in each that carries a change). The run's record lists the tests gate
  as refused on that commit, never as passed, and its detail says that base was red.
- **It cannot be told** (`undecided`, with a typed reason). The build fails on base, the suite does not finish
  there, the two failures cannot be shown to be the same, a program or a package is missing on both sides and
  no gate of the agent installs any, or the run has under half a minute left: the change is refused as before,
  and the comment says after the gate's output why base could not answer. A passing test that logs a line base
  never logged is enough for that.
- **Remembered.** A red base commit is kept in memory for six hours, fifty of them, per repository, commit,
  commands and build gate, and dropped as soon as the suite passes anywhere on that repository. A green one is
  never kept: it is asked again, which costs machine time, where a database that went down after it was
  remembered would charge every run to its agent.
- **A base that stays red.** The first such run leaves the queue going, since the next task may be the one
  that repairs the tests. When they were already red there in the last day or so and have not been seen to
  pass since, the agent is held as for a settings fault, and the worker runs the tests on base again between
  tasks (`base-watch.ts`): when the branch has moved, looked at every five minutes, when the same commands
  pass in a run with a change in it, and otherwise after 10, 20, 40 and then every 60 minutes. A commit that
  gives no answer is asked again after 5, 10, 20 and so on. That starts no agent. It runs the gates of the
  agent whose run is held, so two agents with other gates are asked for and let go apart. One repository's
  tests run at a time, the one that waited longest first, and after each the worker leaves at least as long
  for other work as they took, or as a repository that does not answer did. The hold lifts when they pass on
  base, and not when they pass with a change that is not merged; also when the project's commands or the
  agent's gates change, after a day, or when the worker restarts. Another agent, or a person, can take the repair
  meanwhile. Nothing starts on base while the worker is paused, and a stop ends what runs there.

## Configuration

Bootstrap is everything the worker needs before it can even register — where the server is, how
to authenticate to it once, a name to register under, and where to keep the identity that
registration mints.

| Variable | Required | Default |
|---|---|---|
| `CP_API_URL` | yes | — |
| `CP_ENROLMENT_TOKEN` or `CP_ENROLMENT_TOKEN_FILE` | first start only | — |
| `CP_WORKER_NAME` | yes | — |
| `CP_STATE_DIR` | no | `~/.boardplanner` |
| `CP_ALLOW_UNCONFINED_AGENT` | no | unset |

The last one is not bootstrap and not a setting: it is a risk acceptance, and the only other thing
read from the environment. It runs the agent with nothing confining its writes. `1`, `true` and
`yes` all mean yes, after trimming and lower-casing; anything else, including `0` and `false`,
leaves the confinement on. See **Safety** for what accepting it means and why it is not a policy
field. Everything else an operator can choose is worker policy, below.

A worker holds **one** credential. An enrolment token is spent by the first registration, and
everything after that — claiming, reporting status, commenting, releasing, and all of
`/api/workers/**` — authenticates with the `cpw_` credential registration returns. See Registration
below.

There is deliberately no second, project-scoped API token. Its scope would be a list fixed when it
was minted, while a worker's grant is recomputed every heartbeat from the checkouts it reports
crossed with every enabled project — so enabling a second project would let the claim succeed on the
worker credential while the report 403'd on the API one, stranding the task until its lease expired.
`CP_API_TOKEN` is still read if present, so an existing plist keeps booting, but nothing uses it.

Claude Code runs on the logged-in CLI session. Never set `ANTHROPIC_API_KEY`, or runs bill per
token instead of drawing on the subscription.

`gh` is the identity every branch and pull request is pushed under, and on a machine with more than
one GitHub account that identity is **global state**: `gh auth switch` is shared with every process
on the box, so a worker left to gh's own resolution pushes as whichever account somebody switched to
last. Name one instead, in `<CP_STATE_DIR>/github.json`:

```json
{ "account": "owner" }
```

The menubar app writes it — Preferences → Connection, or the picker during onboarding, both offered
only where gh holds more than one account. The worker resolves that login's token by name
(`gh auth token --user`) at the start of each task and carries it on its own delivery calls, so a
switch in another terminal cannot change who a run in flight pushes as. The file holds a login, not
a secret; the token is never written to disk. With nothing pinned the behaviour is what it always
was — whatever gh has active — and preflight then says so, rather than reporting a bare
`authenticated`. That silence was BP-373: the check was green for an account with no write access,
and the truth arrived from GitHub as a 403 half an hour into the run.

The pin also decides who the commits are **by** (BP-779). With an account pinned, each run asks
GitHub for that account (`gh api user`, with its own token) and authors its commits as its display
name and its noreply address, `<id>+<login>@users.noreply.github.com` — so a machine whose global
git config names a work identity does not put it into a personal repository. To commit as something
else, put both a name and an address beside the pin:

```json
{ "account": "owner", "name": "Owner Name", "email": "owner@example.com" }
```

The menubar keeps those two when the same account is picked again, and drops them when another one
is. Nothing is written to the checkout's git config: the identity travels in the environment of the
commit alone. With nothing pinned, commits carry what git config names on this machine, as before.
Preflight names the identity either way, as its `commit identity` row, and warns when GitHub would
not say who the pinned account is and the machine's own config is used instead.

Everything that used to be an environment variable beyond the four above — base branch, poll
interval, task timeout, diff caps, model — is now worker policy, set by an instance or project
admin in `/settings/workers`, not by whoever starts the process:

| Policy field | Default |
|---|---|
| `baseBranch` | `main` |
| `pollIntervalMs` | `30000` |
| `taskTimeoutMs` | `1800000` |
| `maxDiffLines` | `400` |
| `maxDiffFiles` | `10` |
| `model` | `opus` |

A policy change takes effect on the worker's own refresh cycle, without a restart.

## Registration

A worker has no identity until somebody enrols it — from the machine itself, confirmed in a browser,
or with an enrolment token. Whoever does that owns it, and no admin approval stands in between
(BP-358). Until then it polls but claims nothing: `/tasks/claim` and the rest of `/api/workers/**`
refuse any request without a credential the server itself issued.

On first run the worker registers itself with its enrolment token and persists the response — a
`workerId` and a `cpw_`-prefixed credential — to `<CP_STATE_DIR>/worker.json`, mode `0600`. Every
later run reuses that file; the worker registers again only if the file is missing or the server
rejects its stored credential with 401. A run that reuses a stored identity, rather than
registering fresh, reads its current policy and assignments back from `GET /api/workers/:id`.

When the owner's password changes — by themselves, by an admin, or through a reset — every machine
they enrolled loses its credential along with their sessions and tokens. The worker then gets 401
and must be enrolled again — from the machine, or with a fresh enrolment token.

Registration settles which projects are offered, but not a filesystem. The repository behind each
offered project must still be approved on this machine, by listing its checkout in
`<CP_STATE_DIR>/repos.json`. A worker with no entry for a project leaves that one unbound and idle,
with the reason visible as `bindingError` in `/settings/workers` — its other assignments keep
working normally.

## Running

```bash
npm install && npm run build && npm start
```

Without a clone: every release carries `board-planner-worker-X.Y.Z.tar.gz`, built by
`pack.sh` — this directory's `dist/`, `launchd/` and a `package.json` with nothing to install.
Unpack it and run `npm start` (or `node dist/main.js`) inside the `worker/` it contains. A tarball
a browser downloaded is quarantined, and so is everything `tar` unpacks from it, including the
process reaper at `dist/bin/cp-reap`. The worker does not run a reaper whose quarantine was never
approved — the first run of one from an unsigned build, or offline, can wait on Gatekeeper
indefinitely — so release it once with `xattr -dr com.apple.quarantine worker` before the first
start. Otherwise the worker builds its
own reaper with the command-line tools, and takes no work if they are not installed.

The worker reports its version to the server on every heartbeat, read from the `package.json` it
ships with: beside `main.js` in the menubar app, beside `dist/` in the tarball and in a clone. The
release build stamps the tag's version into both, and release-please keeps this directory's own
`package.json` at the last release, so the fleet screen shows what each machine actually runs
(BP-768).

The menubar app reaches the worker over a unix socket, `<CP_STATE_DIR>/worker.sock`. macOS caps a
socket path at 104 bytes, so when that path would be longer the socket moves to
`/tmp/cp-worker-<uid>-<digest of CP_STATE_DIR>/worker.sock`, in a directory the worker creates at
mode 0700 and refuses to use if anybody else owns it or can write to it. The menubar derives the
same path from the same state directory, so nothing needs configuring (BP-778).

**One worker per state directory** (**BP-808**). Two workers on one `CP_STATE_DIR` — a launchd
plist and the menubar app both on the default `~/.boardplanner`, say — share one credential, and
the second one's startup reap would kill the first one's running spawns. So the worker takes an
exclusive lock on the directory before anything else, before the reap and before it replaces the
socket; a second one exits with status 1 and says so on stderr:

```
Another Board Planner worker (pid 4242) is already running on /Users/you/.boardplanner. Two workers
on one state directory share one machine credential and kill each other's runs, so this one is not
starting. Stop the other worker, or give this one its own CP_STATE_DIR.
```

The lock belongs to the process, not to a file on disk: on macOS it is `flock` on
`<CP_STATE_DIR>/worker.lock`, on Linux an abstract unix socket named for the directory, and the
kernel drops either when the process dies, however it dies — a worker killed with `kill -9` or a
crash never blocks the next start, and there is nothing to delete by hand. `worker.pid` beside it
only names the holder in that message. `worker.lock` is write-only (`0200`), and set so at every start, on purpose: a confined
spawn may read the state directory, and holding the lock from a process that outlived its worker
would keep the next worker from starting — and so from reaping it. `--preflight` takes no lock; it
neither reaps nor claims. Under `KeepAlive`, a plist worker that loses the race is restarted by
launchd every ten seconds or so, repeating the message in its error log, until the other one stops.
On Linux any local user can bind the socket's name first, and the name is per network namespace, so
two workers in different namespaces do not see each other; Linux takes no work without
`CP_ALLOW_UNCONFINED_AGENT=1` anyway.

As a macOS service:

Write the enrolment token first, to a file only you can read — never into the plist, which sits
at `0644` and rides along into Time Machine. With the token copied from Settings → Machines →
"Connect a machine":

```bash
mkdir -p -m 700 ~/.boardplanner
install -m 600 /dev/null ~/.boardplanner/token && pbpaste > ~/.boardplanner/token
```

The plist points `CP_ENROLMENT_TOKEN_FILE` at that file. The worker will not use one that is readable
by group or others: a worker with no identity yet stays unregistered and logs that reason, including
`run chmod 600 on it`, until you fix the file and
run the `unload` and `load` below again. A worker that has already registered
never uses the token, so a leftover file there does not stop it. The inline variable still works
for a container, where there is no file to protect.

Then install the plist and load it. It ships with four placeholders rather than one developer's
values, named in the comment at its top: `REPO_DIR`, `HOME_DIR`, `BOARD_URL` and `MACHINE_NAME`.
Substitute all four as you install it, with your own board's address if it is not the example one:

```bash
sed -e "s|REPO_DIR|$(cd .. && pwd)|g" -e "s|HOME_DIR|$HOME|g" \
    -e "s|BOARD_URL|https://acme.board-planner.com|g" -e "s|MACHINE_NAME|$(hostname -s)|g" \
  launchd/com.boardplanner.worker.plist > ~/Library/LaunchAgents/com.boardplanner.worker.plist
launchctl unload ~/Library/LaunchAgents/com.boardplanner.worker.plist 2>/dev/null
launchctl load ~/Library/LaunchAgents/com.boardplanner.worker.plist
```

The `unload` makes the sequence safe to repeat: it stops a copy already loaded, so the `load` picks up
the new plist.

Loading it before the token is in place starts a worker that stays unregistered: it reads the token
only when it starts, so it logs every 30 seconds that it has none until you `launchctl unload` and
`load` it again.

A worker whose `CP_API_URL` is still `BOARD_URL`, or is not an `http` or `https` address at all,
stops at start and says so in the error log rather than retrying an address it cannot reach —
`launchd` starts it again every 30 seconds, so the line repeats until you fix the plist and unload
and load it.

The plist carries the paths for this machine — check `ProgramArguments` and `PATH` before loading
it anywhere else. Logs go to `/tmp/boardplanner-worker.log` and
`/tmp/boardplanner-worker.error.log`.

Stop it with `launchctl unload ~/Library/LaunchAgents/com.boardplanner.worker.plist`. `SIGTERM`
and `SIGINT` both abandon the run in flight rather than waiting it out, and the task goes back to
the queue with the attempt counted, so a supervisor restarting in a loop cannot retry it for ever.

## Safety

- **Nothing is claimed that was not offered.** A machine takes only a task its own owner asked to
  have — and only once that task names an agent, which is the hand-over gesture. A task with no
  agent is one a person is doing by hand, and no machine looks at it. A task another *person*
  assigned is never taken: the approval surface for work somebody else hands you is a separate,
  later change.

  Two shapes qualify, and no others:

  - `{ assignee: ownerId, assignedBy: ownerId }` — the owner handed it to themselves.
  - `{ assignee: ownerId, assignedBy: <the PM>, pmAssignedFor: ownerId }` — the PM handed it over,
    on the owner's own instruction. Since BP-419 the PM's assignment is a real hand-over rather
    than a proposal nothing could accept; the second field is what keeps that narrow. The PM chat
    is open to every project member, so without it a member could ask the PM to assign a task they
    wrote to a colleague and have their own text run on that colleague's machine. An unattended PM
    turn records nobody, so nothing it assigns is ever claimed.

  The owner is the account that enrolled this machine, deliberately not the worker's own identity:
  that is an auto-created `worker-<id>` account with kind `machine`, excluded from every list the
  product offers. Keying the predicate on it would have described a hand-over nobody could perform.
- **Nothing starts before its blockers finish.** A task whose `blockedBy` still names an unfinished
  task is passed over, and the claim takes the next one that is free instead. Finished means the
  blocker sits in a column with the `done` role, so a board that renamed its last column is read
  correctly. Nothing is pushed when a blocker finishes: the dependent simply stops being skipped,
  and the next poll — seconds later — picks it up.

  A board with no `done`-role column at all cannot say what finished means, so it cannot say what
  blocked means either; such a board is refused at the claim (next bullet) rather than having the
  gate skipped on it.
- **A machine with no claude login claims nothing, unless Codex is signed in.** Preflight's `claude`
  row reads red when `claude auth status` says so, the machine asks again once per poll, and `claude auth login` clears it with
  no restart. A login can also end under a running worker. That first shows as a run ending on
  `Not logged in · Please run /login` or `Failed to authenticate…`, on an expired or revoked login or
  a 401 (any other 403 is an ordinary failure, which a new login would not fix), and the task goes back
  with its attempt refunded. `auth status` reads the stored token and never asks the
  server, so it can still call good a login a run was just refused. The row then goes red with a
  wording of its own and claims are held for 15 minutes, whatever `auth status` says, after which
  one run finds out; a restart lifts the hold at once. A login that runs out after
  the model has answered is the bullet below (**BP-1077**). A machine with a signed-in Codex goes on
  claiming through all of this, and through a missing `claude`: it tells the server `agent-codex`
  alone, so it is offered only tasks whose every model step and review runs on Codex. Push, Pull
  request and Merge, and every gate but the review, run no coding CLI. The `claude` row is a warning
  there, and turns red again if Codex is signed out. A machine held for want of both notices `codex
  login` on the next poll, as it does `claude auth login` (**BP-1125**). A Codex that was there and then
  failed one of those checks, as during an update, is asked again every 15 minutes once Claude Code works,
  until it is back (**BP-1316**).
- **A CLI that does not start inside the sandbox takes no work.** Running it from a shell proves nothing:
  the sandbox shuts the home, and an install laid out in a way the profile does not open fails there alone.
  So preflight also runs each CLI's `--version` in the environment and the profile a step gets, both built
  by the same function (`confineAgent`), with `HOME` and `TMPDIR` as a step has them, empty folders in
  place of the worktree and of a Codex run's home, and the session and the Keychain's daemon shut. One that does not start turns its row the way
  a missing login does: the other CLI's tasks are still claimed, and while it is Claude Code the question is
  asked again on every poll, so a fixed install needs no restart. A Codex a run found so is asked again
  every 15 minutes, and as soon as somebody signs in. A step or a review that ends in an error
  asks it too, and nothing the run printed or exited with decides the answer. Only a CLI that does not start then makes it the
  machine's fault, with the attempt refunded; one that starts, or that did not answer within 20 seconds,
  leaves the failure with the run. One limit: a wrapper that must read a file under `~/.claude`, or the
  Keychain, in order to start fails the check, though a step would start it (**BP-1309**).
- **`~/.claude` and `~/.claude.json` may be links**, as in a dotfiles repository. The sandbox opens the folder
  or file behind them, and nothing beside it or beside a link on the way. Codex needs nothing opened: the
  worker reads `~/.codex`, linked or not, and a run gets a copy of the login. A link *inside* `~/.claude`
  that leads out of it is not followed (**BP-1310**).
- **The worker renews claude's login, because a run cannot.** The sandbox keeps a run from writing the
  Keychain, and a `claude` that cannot store a new token does not ask for one: on a Mac where nobody
  uses `claude` by hand the login used to run out within hours and every run ended in a 401. Before
  each step and each review on Claude Code the worker runs `claude -p /usage` once, outside the
  sandbox, with fixed arguments, no tools and nothing of the task in it. It asks no model, and the CLI
  renews a login that is about to end first. What it answers is not read; a login that is really over
  still ends as the bullet above says. The CLI renews only in a login's last minutes, so a run longer than
  what is left still ends in a 401: the task goes back with its attempt refunded, no claims are held,
  and the next run starts on a renewed login. The second time on the same task it is an ordinary failure (**BP-1239**).
- **Codex's login is renewed by the worker too, and a run is not handed what renews it.** Codex's refresh token works
  once: a run that renewed its copy of the login would leave your own `~/.codex` signed out. So the copy a
  run gets has no refresh token, and before each step and each review on Codex the worker runs `codex debug
  models` once, outside the sandbox, with fixed arguments. It asks no model, and Codex renews a token that
  has expired or does within five minutes. It is never stopped halfway, which could lose the new token: a
  run that has waited 8 seconds for it goes back with its attempt refunded, and the next one starts on what it ended with. A login that runs out during a run is handled as Claude Code's is:
  the attempt is refunded once per task and the next run starts on a renewed login. A login that could not be
  renewed holds only Codex: the machine takes no Codex task for 15 minutes, or until the login changes, as
  `codex login` does, goes on with Claude Code, and its `codex` row says why. `codex login status` cannot show this,
  because it reads the file and asks nobody (**BP-1095**).
- **A usage limit on Claude Code holds Claude Code.** The task goes back with its attempt refunded, and the machine
  takes no task that runs on Claude Code until the limit resets, when the CLI reports the time, and never longer than
  an hour: somebody may have added credits or signed in to another account. When it reports none,
  as after a review, the hold is 15 minutes. Tasks that run on Codex go on, and the `claude` row says why. A restart lifts it (**BP-1244**).
- **A usage limit on Codex is a limit, not a failure.** A step or a review that ends on Codex's own "You’ve hit
  your usage limit", "out of credits", "spend cap" or "Quota exceeded" message gives the task back with its attempt
  refunded and holds Codex in the same way, so the machine does not run into it again at once. The wording is
  Codex 0.167.0's (**BP-1095**).
- **A review on Codex takes no skill.** The reviewer is started with Codex's list of skills, its own skills and
  every skill it would find switched off, and its clean checkout has no `.agents` or `.codex` folder; the
  review is told which of the two was taken out. A Codex that does not know those settings ignores them and
  goes on (**BP-1297**).
- **A board that cannot claim says so.** A run needs four roles — `approved` to take work from,
  `active` to move it into, `review` and `done` to deliver it to. A board missing any of them is
  refused at the claim with a 409 naming the role, rather than the 204 an empty queue gets; the
  worker logs it once per reason rather than every poll, and the menubar shows it against the
  project (BP-512). Refused at the claim rather than at run start, because a task claimed onto such
  a board and handed back was claimed again on the very next pass, without a poll interval. The
  board's settings refuse to remove the last `active` or `done` column in the first place; a run
  that still finds a role missing — the columns edited between the claim and the run — hands the
  task back with the attempt charged, so three such runs park it for a person.
- **An unreviewed merge is shown, never forbidden.** A Merge step with no Reviewed gate after the
  last step that writes is graded *risky* in the agent editor and runs exactly as composed: whether
  to merge unreviewed is the operator's call. Where a Reviewed gate is present it is a separate
  Claude with no memory of writing the code: it is given the task and the diff, and can read, never
  write, a clean checkout of the commit. The shipped Default agent
  merges nothing; it stops at the pull request.
- **Nothing executes before the static gates have read the diff.** `protected-paths` refuses
  changes to `package.json`, lockfiles, `.npmrc`, `.husky/` and workflows *before* the build gate
  runs npm on the worktree, and installs run with `--ignore-scripts`. Cost ordering alone would have
  executed agent-written lifecycle scripts first. Not real git hooks — reaching one needs a path
  with a `.git` component in the name, which the ordinary staging path (`commitAll`'s `git add`)
  refuses; the low-level plumbing that could build one anyway needs Bash, which the agent does not
  have (BP-310).
- **Nothing is checked out of a poisoned clone, and a poisoned clone is not tried twice.** The
  first thing a run does is read the shared checkout's own git config and refuse it if it carries a
  key git would run — a `filter.<name>.smudge`, an `ext::` transport, an `include.path` this cannot
  vouch for. That has to come first because `git worktree add` **checks files out**, and a checkout
  is where a smudge filter runs: a key an earlier run's agent planted in `<main>/.git/config`
  otherwise executes inside the call that creates the worktree, before any gate on that attempt has
  seen anything. Measured on git 2.50.1.

  The scan reads the repository's own scopes, so the calls that make the checkout also drop
  `~/.gitconfig` — without that a filter defined there ran on a checkout with **nothing planted in
  the repository at all**, and no scan of the repository could ever have seen it. Measured. Since
  BP-516 that is true of every git call this worker makes but one — the read of the commit identity
  before the agent starts, which is the whole of what that file is still asked for — and not only of
  the calls that create a worktree, which is what lets the scan and the call it guards read the same
  config.

  The same scan runs at **bind time**, against the shared checkout, before anything is claimed
  (BP-517). It used to be a narrower list of its own: `--local --list`, which cannot see a
  per-worktree config, judged by a rule that did not refuse `include.path`. A checkout carrying
  either bound cleanly and was refused by the first run instead — which quarantines the project and
  every sibling on that path. Judging it once, with one function, is what keeps the two answers the
  same as the rules change.

  Refusing alone would only hand the same clone to the next attempt, so the checkout is
  **quarantined**: this machine stops claiming for every project bound to it — the poison is in the
  path's config, not in a project — and the task is handed back with its attempt refunded, because
  it did nothing wrong. The worker's log names the key, and so does the menubar app on that
  project's row; an instance admin also sees it as a failed check in Settings → Workers. The
  quarantine is deliberately not lifted by the next rebind,
  because a re-scan reading clean thirty seconds later is exactly what re-planting produces. Remove
  the key, then restart the worker.

  Two things quarantine a checkout, and both are a file that path's projects share: a key somebody
  planted, and a config that leaves no identity to commit as (BP-516). A config git would not read at
  all — a checkout being re-cloned, a machine under load — still refuses the run, because a config
  this cannot read is one it cannot vouch for, but it does not latch the project off until the
  process restarts.

  The key is **not** cleared for you. Writing to a config an attacker also writes is a race, and it
  destroys the evidence of what was planted.

  Neither is the worktree. A **tampered-checkout** refusal keeps it, with what the agent wrote and
  the planted config still in it, and parks the task rather than requeueing it at the same checkout
  (BP-506) — the comment names the key and the path. A config this cannot *read* is not that: it
  refuses the same staging, but as an ordinary failure, so the task requeues and the comment names
  the path alone, because there is no key to name. Every ordinary commit failure keeps the tree the
  same way — whichever call threw, the agent's work is in it and in no history, and the `finally`
  that tidies up is the only thing between it and the worktree's removal — but only until the
  next attempt rebuilds the worktree. Where it stops: a step that never reaches its commit, on a
  timeout, a usage limit or a block, does not set the flag that keeps it, and the tree goes.
- **The agent's own writes cannot leave its worktree.** Both calls to the CLI — the step that
  writes the change and the review gate — run under `sandbox-exec` with a profile that denies every
  write and allows back exactly one directory: the worktree for the step, the throwaway checkout for
  the reviewer. The kernel refuses, so it holds for `Write`, for `Edit`, for a symlink planted inside
  the worktree and written through, and for a process the CLI spawns writing a file itself.

  **The directory is the one recorded at creation, never the path resolved again** (**BP-804**). The
  profile's allowance covers the worktree itself, so a confined process — a daemon a Test gate left
  running, say — can delete it and put a symlink to `$HOME` in its place, and a path resolved at the
  next spawn would then allow the next step to write your home. The worker records the worktree's
  real path and its device and inode when it creates it, and refuses to confine anything to it once
  it is a symlink, missing, or a different directory; the same check runs before every step, agent
  steps included, as well as before every gate and delivery. Between that check and the spawn, the
  profile names the recorded path literally, and seatbelt checks the resolved path of each write, so
  a symlink put there afterwards permits nothing through it (measured on macOS 26.6.2). Every other
  directory a confinement allows — a gate's scratch directory, the npm cache, the review checkout —
  is resolved through its parent only and refused if it is itself a symlink, so a `CP_NPM_CACHE`
  that is a symlink is refused rather than followed — preflight reads red on it before the machine
  claims anything; point it at the real directory. A worktree found replaced, before a step or gate
  or at its confinement, fails the run and keeps the worktree as evidence; it is not reported as a
  machine that cannot confine, so it neither refunds the attempt nor stops the worker claiming.

  **What the worker itself does to a worktree follows no symlink either.** `git worktree remove`
  deletes by path and resolves it again as it goes, so a worktree swapped for a symlink to a
  directory holding a copy of its `.git` file had git empty that directory; `worktree add` checked
  out through a symlink left at the path. The worker no longer asks git to delete a worktree or a
  review checkout: it renames the entry to a `.discard-*` name beside it — a symlink moves as a
  link, and no sandbox rule names the new path — and removes it there, first clearing `uchg`/`uappnd`
  flags and making writable a tree a step locked. Then it removes the clone's admin entries for
  that task's attempts under its own root and no others — not `git worktree prune`, which would also
  unregister any worktree of yours whose directory is missing at that moment. An entry that still
  will not move is left in place and the next attempt uses a fresh name. Every entry for the task under the root is cleared that way before
  each attempt, registered or not, so a leftover symlink cannot wedge the task. Each attempt's
  worktree has a fresh name, `<taskKey>.<nonce>`, so a process an earlier attempt left running holds
  no rule over it. A decision's settlement checks the recorded directory too before it pushes, and a
  merge refuses a pull request URL it cannot name the repository of, because without `--repo`
  `gh pr merge --delete-branch` checks the base out in the worktree.

  **What it closes.** A step runs with `--permission-mode bypassPermissions`, so `Write` used to take
  any absolute path this user can reach. `$HOME/.claude/settings.json` is the shortest one: a hook
  there runs a shell command on the next `claude` — a later step in the same run, and, with a much
  larger blast radius, **your own interactive `claude`**, the next time you open one. Measured: a
  `SessionStart` hook fires even on a run that never authenticates, so planting one does not need a
  successful run to arm it. Not the review gate, which passes `--safe-mode`. Nothing downstream could
  see any of it: the file is outside the repository, so it never reaches the diff and
  `protected-paths` cannot match a path it is never given. `~/.zshrc`,
  `~/Library/LaunchAgents/*.plist` and `~/.gitconfig` were the same escape with different timing.

  **The npm gates are inside it too** (**BP-608**). `npm ci`, `npm run build` and `npm test` run
  agent-written code — a test file is exactly what an Implement step is asked to write — so a step
  that wrote a test which writes to your home, followed by a Test gate that ran it, reached outside
  in two moves. Each command now gets the worktree and a scratch directory of its own (handed to it
  as `TMPDIR`, so `os.tmpdir()` and `mktemp` find it; on macOS a cache directory beside
  it too, below), and nothing else; the install also gets a
  **per-account npm cache** under the temp directory, or wherever `CP_NPM_CACHE` points, never your
  own `~/.npm` — named for the uid, so two workers you run share it. What that leaves: the cache is shared between runs on this machine, so a package an
  agent could get written into it is one a later run installs — npm verifies tarball integrity
  against the lockfile, which bounds it, and your own cache is out of reach either way. A machine
  that cannot confine refuses the gate rather than running it unconfined.

  **Mockito works in the gates without its agent in the pom** (**BP-1345**). Its default mock maker
  attaches to its own JVM through a file in the temp directory macOS names for the user, which no
  setting of Java's moves, and the write was refused (`Could not initialize inline Byte Buddy mock
  maker`). Each gate command now gets `DIRHELPER_USER_DIR_SUFFIX`, which makes macOS answer with the
  gate's own scratch directory. It moves the user's cache directory as well, which `swiftc` and clang
  modules use, so the gate gets one of its own there (`/var/folders/…/C/cp-gate-…`), removed with the
  scratch directory. The variable is not documented by Apple: an integration test fails if a macOS
  stops honouring it, and a gate there behaves as it did before. It is set only where the worker's
  `TMPDIR` is the directory macOS gives the user; with another one, add Mockito's `-javaagent`.

  **A write a daemon performs on the process's behalf** was the way out that `file-write*` could not
  see (**BP-630**): `(allow default)` leaves `process-exec` and `mach-lookup` open, so a test file
  that spawned `defaults write` had cfprefsd write a plist under `~/Library/Preferences` for it,
  outside the worktree, exit 0. The profile now denies `mach-lookup` on cfprefsd's daemon and agent
  service names, and the same command writes nothing. What that costs was measured rather than
  assumed — `defaults read` still answers, `npm ci`/`npm run build`/`npm test` still pass, git still
  commits, and the agent CLI still runs under both tool lists — because denying a lookup is not a
  write-only deny. What no measurement here covers is a program that reads a preference *only*
  through that daemon: it sees the default instead, which for a run is the answer a fresh account
  would give. Every other daemon reachable the same way is still open, and no list of service
  names closes that; so are reads, which this does not touch at all.

  **The network is loopback-only for `npm run build` and `npm test`** (**BP-720**). Reads stay
  open — the agent has `Read` over the disk anyway, and confining reads would take the CLI's own
  session with it — so a test the agent wrote can read a credential under your home, `~/.npmrc`,
  `~/.config/gh`, `~/.aws`, and the only thing between it and the internet was nothing. Those two
  commands now run with every outbound connection refused except to this machine, and no setting
  turns it back on short of `CP_ALLOW_UNCONFINED_AGENT`, which drops it with the rest of the sandbox
  (the gate's reason then says nothing about the network); `npm ci` keeps the network for the
  registry, and both `claude` spawns keep it for the API. A suite that starts a server on
  `127.0.0.1` or `::1` and talks to it still passes; one that reaches off the machine fails with
  `connect EPERM`, and the gate's reason says the network was loopback-only. Three daemons that
  fetch a URL on a process's behalf, outside the profile, are denied by name in those two commands:
  nsurlsessiond (a background `NSURLSession`), trustd (the AIA and OCSP URLs of a certificate the
  test hands it) and WebKit's networking process — each reached a listener from a process with no
  network at all, trustd only where it still fetches from a private address, which macOS 15.8.2's
  trustd refused. That is a denylist, and it closes those three, not the category. What else this
  does not close: seatbelt's `localhost` is every address this machine holds, so a listener here
  that forwards — an HTTP proxy, an SSH tunnel — is still a way out, and it ignores an IPv6 scope,
  so `fe80::1%en0` or `%utun0` is let through and a packet goes out on that link (narrowing it to
  IPv4 would refuse `::1`, where node binds `localhost` on macOS); unix sockets stay open apart
  from other programs' in the temp and cache directories and the named local services below (BP-1345, BP-810) —
  Docker's usual sockets among them, though one under
  another name would still start a container with the network — and with them name resolution
  through mDNSResponder, so a lookup of a name that encodes
  a secret still reaches a DNS server.

  **npm settings pinned against a project `.npmrc`.** Every npm command runs with `git`, `proxy`,
  `https-proxy`, `node-options`, `strict-ssl` and `umask` pinned in its environment, which npm reads
  ahead of any `.npmrc` — for a non-empty value; `null` clears only a key that is not a string. The
  pins cover those keys as npm spells them, and only those. Measured before the pins: a `git=` naming a script in the worktree ran it for any git
  dependency, `--ignore-scripts` or not; a `proxy=` with an http registry handed the token in your
  `~/.npmrc` to whoever ran the proxy; and a `node-options=--require <file>` ran that file during
  `npm ci`, network open, because npm exports it as `NODE_OPTIONS` and a git dependency with a
  prepare script is prepared by a child `npm install`. The environment rather than a refusal of a
  changed `.npmrc`, because one an earlier gate's code writes is untracked and reaches no diff. The
  cost: a proxy or `node-options` in your own `~/.npmrc` is overridden too.

  **Git dependencies are not installed** (**BP-812**). `allow-git=none` is pinned the same way, so
  `npm ci` refuses any dependency that points at a git repository before cloning it, and the build
  gate fails with `EALLOWGIT` and says the worker does not install git dependencies. That closes the
  child `npm install` npm spawns to prepare one: it ran the dependency's `prepare` script whatever
  `--ignore-scripts` said, and a key spelled otherwise in a project `.npmrc` — upper case or
  underscores, `IGNORE_SCRIPTS=false`, `GIT=`, `HTTPS_PROXY=`, `NODE_OPTIONS=` — reached that child
  over the pins, with the network open. The cost: a project with a git dependency anywhere in its
  lockfile does not build under the worker; publish the package to a registry or vendor it. npm 10
  does not know `allow-git` and ignores it, so the worker needs npm 11 for this to hold (measured on
  11.17.0 and 11.19.0; 10.9.4 still ran the `prepare` script).

  Still open: `ca`, `cafile`, `cert` and `key` cannot be neutralised from the environment, so a project
  `.npmrc` can make npm trust a certificate someone on the path presents; and a registry pointed at
  `http://` sends that registry's token in clear text to the same host.

  **Everything that inherits a confined spawn's sandbox is killed when the spawn ends**
  (**BP-796**). A process group is not enough: a step or a test that runs `setsid`, double-forks or
  backgrounds with `nohup` leaves the group and the session and is reparented to launchd, so it used
  to keep writing into the worktree after the step ended — between the checks the pipeline makes
  and the commit that trusts them. What such a process cannot shed is its sandbox: children inherit
  it and a confined process cannot apply another. So every confined spawn's profile also denies a
  mach service name of its own, and when the spawn exits — normally, on a timeout or on a stop — the
  worker kills every live process whose sandbox denies that name while allowing a sibling nobody
  names, looping until none is left. A second name, stable for this worker's state directory, is
  denied too, and reaped when the worker starts, before preflight and before the first claim: that
  is what reaches a survivor of a worker process that crashed, was killed or was restarted. Two
  workers of one operator have different state directories, so neither kills the other's spawns.
  A survivor of a worker older than this carries no such name, and a restart does not reach it.

  **Not covered: a program the spawn asks another process to start.** It would start outside the
  sandbox and carry no mark, so nothing here sees it. The launch routes measured so far are refused
  instead — LaunchServices and AppleEvents below (**BP-807**), `launchctl submit` by launchd itself;
  every other daemon is the open category above.

  The check is `sandbox_check`, which Node cannot call, so it runs in a small helper. Releases carry
  it built — universal, at `bin/cp-reap` in the tarball and in the app, where it is signed with the
  app and checked against the app's signature before use — and a clone of this repository builds it
  with `/usr/bin/cc` instead (`build-reaper.sh` makes the release one; the tarball's copy is signed
  and notarised on its own by `sign-reaper.sh`). A bundled helper is refused if it was built from
  other source than the worker it ships with, if anyone other than this user, root or the owner of
  the worker's own code could replace it, or if the spawn about to run may write where it lives, and
  it must find and kill a confined probe within five seconds before it is trusted. One whose
  quarantine was never approved (the attribute's flags lack 0x40) is not run at all — except inside
  an app whose signature still verifies, since the app was assessed when it was opened and
  unzipping leaves the attribute on every file in it. A bundled helper that is quarantined or fails any of those checks gives way to
  one built with `/usr/bin/cc` when `xcode-select -p` finds the command-line tools — asked that way
  because `/usr/bin/cc` itself offers to install them — and the worker logs a warning naming why the
  bundled one was not used. **It fails closed**: a helper that
  cannot be built or trusted refuses every confined spawn before it starts, and a process the helper
  cannot kill, or one that keeps reappearing, makes that run a **machine fault** and refuses every
  later confined spawn until a retry finds nothing left. The preflight sandbox row reports only what
  is known when the worker starts — the helper, and the startup reap. Under
  `CP_ALLOW_UNCONFINED_AGENT=1` there is no sandbox to mark, so none of this applies, and what the
  worker can find is less (**BP-1312**).

  **A command outside the sandbox**, which is every one under `CP_ALLOW_UNCONFINED_AGENT=1` and on any
  worker its own `git`, `gh` and CLI checks, takes its child processes with it when it is stopped or runs
  into its time limit (**BP-1312**). The worker kills its process group, once more after the command has
  exited, and every process that descends from it, in a session of its own too. It knows descendants by
  their parents, from `/bin/ps`, and by their start time, so a later process given the same pid is left
  alone. The group is signalled by its number, with no such check: a number is not given out again while
  the group has a member, and the last signal follows the exit within a fraction of a second. Left running,
  because nothing ties it to the command and the worker does not guess: a process outside the group whose
  parent had already exited (`nohup … &` from a shell that ended, a double fork), and any process outside
  the group where `/bin/ps` is missing, does not answer or cannot print start times, as in Alpine. What a
  command that ended by itself leaves in the background is not looked for. A command under `sandbox-exec`
  has its group killed in the same way, and then the reaper above looks for the rest.

  **A program launched on the process's behalf** was the same shape with a worse outcome
  (**BP-807**): `open -g -j <bundle>` returned 0 under the profile and LaunchServices started the
  bundle's program with ppid 1, outside the sandbox, where it wrote a file a direct write could not.
  That is arbitrary code as you, from any step or gate. The profile now also denies `mach-lookup` on
  the four services those routes go through, measured on macOS 26.6.2:
  `com.apple.coreservices.quarantine-resolver` (CoreServicesUIAgent, which performs the launch) and
  `com.apple.runningboard` (what LaunchServices falls back to for a bundle it already knows), so
  `open` and NSWorkspace launch nothing; `com.apple.lsd.modifydb`, so a bundle in the worktree
  cannot be registered as the handler a later click on a link would start; and
  `com.apple.coreservices.appleevents`, so an AppleEvent to another app — `tell application
  "Terminal" to do script …` — fails before it is sent, with no consent prompt. A job handed to
  launchd (`launchctl submit`, `bootstrap`) was already refused by launchd itself, and a setuid
  `crontab` is refused its exec. What it cost: `npm ci`, `npm run build`, `npm test`, git and the
  executor's real `claude -p` invocation all still succeed under it.

  **A local daemon reached over a unix socket** was the other half of that category (**BP-810**):
  the Docker socket answered, and a bind mount gives a container write access anywhere in your home;
  a tmux server you already run ran a command outside the sandbox; watchman answered, and its
  triggers run commands; and `launchctl enable`/`disable`/`bootout gui/<uid>/…` worked from inside
  and persists. The profile now refuses a connection to:
  - Docker: any `docker.sock`, anything under a `.docker` directory, Docker Desktop's own sockets
    under `~/Library/Containers/com.docker.docker`, colima's under `.colima` or `.config/colima`,
    OrbStack's under `.orbstack`, and podman's under `.local/share/containers/podman` or in your
    temp directory's `podman` (`/private/var/folders/…/T/podman`);
  - tmux under any `tmux-<uid>` directory, wherever it is: tmux always puts its sockets in one, and
    a `$TMUX_TMPDIR` set only in your shell is invisible to a LaunchAgent, so the worker does not
    try to resolve it — relative, not yet created or unset, the pattern covers it;
  - screen's socket directories (`.screen`, `screens/S-<user>`); macOS's own screen listens on a
    FIFO, which the write deny already refuses;
  - watchman's (`watchman/<user>-state`).

  Most patterns are matched wherever the path is, not against your home, so a relocated home is
  still caught, and seatbelt matches the resolved path, so a symlink to one of them does not get
  round it. The price of that: `docker.sock`, `.docker/`, `Library/Containers/com.docker.docker/`,
  `.colima/`, `.config/colima/`, `.orbstack/`, `.local/share/containers/podman/`, `.screen/`,
  `screens/S-<user>/`, `tmux-<digits>/` and `watchman/<name>-state/` are **unanchored**, so an
  honest project socket under a directory named like that is refused too. Podman's temp directory
  is anchored where podman puts it, so a `podman/` or `colima/` directory of your own is not.
  These denies are always the last rules of the profile, because a later rule allowing unix sockets
  was measured to reopen them. The profile also refuses to run `/bin/launchctl`, read-only
  subcommands included.

  **Other programs' sockets in the directories macOS gives you** are refused as a whole
  (**BP-1345**): a step reaches no socket under `/private/var/folders/…/T/` (temp),
  `C/` (cache) or `0/` unless it is in a directory the step may write. Every confined spawn has the
  rule: the agent's, the gates' and preflight's. A socket a test makes under its `TMPDIR` or in the
  worktree still connects.

  **The rest is a denylist**, and what it leaves is worth naming. **launchd itself is not refused**, only
  that binary: a copy re-signed ad hoc inside the worktree runs (measured, and pinned by a test named
  as a known gap), as does any program that speaks to launchd directly. A Docker context, `tmux -S`
  or `WATCHMAN_SOCK` pointing at a socket elsewhere is
  reachable, and so is every other local daemon — ssh-agent through `SSH_AUTH_SOCK`, an SSH
  ControlMaster socket (an open connection to another machine), Rancher Desktop's lima `ssh.sock`,
  and anything not listed above. A project whose tests need Docker (testcontainers, say) cannot
  reach it from a gate. What it cost was measured: an ordinary unix socket outside those directories still connects; `npm ci`,
  `npm run build` and `npm test` (with a test that serves its own socket), git and `claude
  --version` still succeed; and the executor's real `claude -p` (haiku, an edit step writing one
  file) completed and wrote it. The CLI does call `launchctl` itself, to install and start its own
  background daemon; that run did not need it. Reachable but untested: SMAppService and login items,
  an existing Shortcut that runs a shell script (`shortcuts run`), and a bundle the system registers
  on its own (Spotlight indexing a worktree) becoming the handler for a URL you open yourself. And,
  as above, every service not named. Preflight tries an `open` at boot, so a macOS that moves *that*
  launch elsewhere shows up as a red sandbox row rather than as an escape.

  **jest, and anything else that uses watchman, runs without it** (**BP-813**). With its socket and
  state directory refused, `watchman get-sockname` fails with an exit code, and jest does not fall
  back from that: jest 29 crashed before running a test, and jest 30 waited on a watchman command
  that never answered and **exited 0 having run no test**, so a failing suite passed the Test gate.
  The profile now also refuses to run any executable named `watchman`, wherever it is installed —
  unanchored, so a program of your own by that name is refused too. A spawn refused `EPERM` ends every
  client without watchman: jest 30's jest-haste-map treats `EACCES`, `ENOENT`, `ENOTDIR` and
  `EPERM` as "not installed", jest 29 and metro fall back on any error from their probe, and
  fb-watchman reports the error to its caller rather than hanging. jest and metro then crawl the
  file system instead. Measured on macOS with watchman 2026.07.27 running: jest 29 and 30 now run the suite and
  report a failing test as a failure, with no watchman message; vitest, `node --test`, `npm ci` and
  `npm run build` are unchanged. `CI=true` and a `WATCHMAN_SOCK` pointing nowhere were measured
  too and fix neither version: jest has no environment setting that turns watchman off, only
  `--watchman=false` or `watchman: false` in its config. Your own shell is untouched; this holds
  only inside the sandbox, for the agent's spawns and the gates alike.

  **A signal to a process outside the spawn** (**BP-809**): `(allow default)` let a step or a test
  `kill -STOP` or `kill -KILL` any process of yours — the worker itself, so it stops claiming or dies
  before it reaps; the reaper helper and its probe; your editor or shell. The profile now ends with
  `(deny signal)` and `(allow signal (target same-sandbox))`, so a confined process can signal itself,
  its children and anything they `setsid`, and nothing else: measured, `kill` from inside answers
  `Operation not permitted` for a process you started, for the worker, and for another confined
  spawn even under the same profile, so a daemon an earlier gate left cannot signal a later one. It
  holds in the gates' loopback-only mode too, and these are the profile's last rules because a later
  `(allow signal)` was measured to reopen it. Signals *into* the sandbox are untouched: the worker's
  timeout, its SIGKILL after the grace period, a stop and the reaper still kill a confined process.
  What it cost was measured: `npm ci`, `npm run build` and `npm test` with a vitest forks pool and a
  two-worker jest pool, each test spawning and killing a child; git; `claude --version`; and the
  executor's real `claude -p` (haiku, an edit step writing one file) all still succeed. A program
  that probes whether a process outside is alive with signal 0 now gets `EPERM` rather than an
  answer.

  **A file git will not print** (**BP-603**). Four things take a file's contents out of a patch: a
  bare `-diff` attribute, a `diff=<name>` driver declared binary in the config, a file git decides
  is binary on its own, and a submodule pointer. The **submodule pointer is refused** by
  `protected-paths`: its whole change is two object ids, in a repository these gates never fetch,
  so neither a reviewer nor a person reading the pull request can say what it now brings in. By
  that gate and only that gate — gates are the blocks an agent names (`gates/from-entry.ts`), so a
  sequence without a **Protected files** step has no such refusal, which is BP-626. The
  other three are **allowed and named**: a binary fixture or an image is ordinary work, and a gate
  refusing every one of them would be switched off — so the review gate is told, in the prompt,
  which files it is not being shown and that it should decline if their contents would matter.

  **macOS only.** Seatbelt is what this uses. **A machine that cannot confine takes no work at
  all**: the loop stops claiming, says why once, and keeps heartbeating, so the fleet screen and the
  menubar still show it and the kill switch still reaches it. Draining what it already owes carries
  on. That covers a Mac whose probe failed as much as a Linux box, because the gate reads
  preflight's answer for this machine rather than the platform.

  The step-level refusal is still there underneath: it is what stops an unconfined agent running.
  A task it does refuse is released with its attempt refunded rather than failed, so nothing walks
  the queue into the escalation column. The run is recorded as **machineFault**, not `released`
  (**BP-609**): the board action is the same as a usage limit's, and the outcome is the only place
  the difference survives — a released run repairs itself on a clock, a machine fault is one
  somebody has to go and look at. The menubar raises its own notification for it — once per project
  per run of consecutive faults, not once per poll, because the fault repeats every cycle for as
  long as it lasts — and reads `.faulted` rather than idle.

  Preflight answers the question at boot by confining a probe and watching it fail to escape, so a
  machine where `sandbox-exec` is missing or the profile stopped compiling reads red rather than
  green. To run unconfined anyway, set `CP_ALLOW_UNCONFINED_AGENT=1` in the worker's own
  environment; it is never a worker policy field, because policy comes down from the server and the
  agent reaches the server.

  **What it costs.** The implementer step does not pass `--safe-mode`, which would also close the
  checkout's own `CLAUDE.md`. It passes an empty `--setting-sources` instead (**BP-1123**,
  **BP-1241**), so no settings file applies to a run: not your `~/.claude/settings.json`, and not the
  checkout's `.claude/settings.json`. Hooks, `env`, permissions and helpers belong in neither if a run is
  meant to use them. Your `~/.claude/CLAUDE.md` stays out as well, so a personal instruction such as the
  language you chat in does not reach another team's pull request. At the checkout's
  root, `CLAUDE.md`, `.claude/CLAUDE.md`, their imports and the rules in `.claude/rules/` that have no
  `paths` still reach the step, through `--add-dir .` and `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD`.
  Rules with `paths`, the same files in a subdirectory, and an `AGENTS.md` with no `CLAUDE.md` beside it
  are not loaded; the step is told to read those itself.

  **Skills.** A step that runs a model is told which skills the repository has in `.claude/skills` and
  `.agents/skills`, the same on Claude Code and on Codex (**BP-1261**): the worker reads them from the
  base commit, also where a run continues an earlier one's work, writes them to a directory of that step's own, which the sandbox lets it read and not
  write, and lists each one's name, description, folder and path after its own rules. So a skill changed by
  one step is not what the next one reads. The directory is removed when the step ends, and one left by a
  worker that was killed is usually removed when a worker next starts here. A skill is a folder directly in
  one of the two with a `SKILL.md`. Only text files are taken, up to 256 KB a file, and 80 files and 2 MB a
  skill; a link is followed inside the repository and nowhere else. A run takes at most 50 skills, 16 MB of
  them and 64 KB of names and descriptions from its repositories, and looks at 200 entries a skill and 2000 a folder. A skill whose
  header says `disable-model-invocation: true` (or `yes`, or `on`) was kept for people by its author and is
  not handed over, nor is any skill of that repository with the same name or folder name; of these only one
  that is not its copy is named on the task. A skill called `board-rules` is left out too, since the board's own
  rules go by that name (**BP-1277**). One whose header the
  worker cannot read, because it is indented as a whole, written as `{…}` or never closed, is left out too; a
  `SKILL.md` over 1 MB is not opened at all. Whatever is left out is said once on the task, and so is a skill
  this machine could not write: the step goes on without it. In a run over several repositories the list says
  which one each skill is from.
  The skills people chose for the agent in the board's library are handed over in the same way and under the
  same limits, 4 MB for all of them together (**BP-1263**). They come with the claim, as they are at that
  moment, and a worker gets them because it says `skills` in `X-CP-Capabilities`. They are counted first, so a
  repository's skills never take their place. A chosen skill and a repository's with the same name are both
  listed, each with where it is from. The run's record names every skill its steps had: the version of a
  chosen one, the folder and commit of a repository's. The worker itself runs no script of a skill.
  The copies are not executable, so a step runs a skill's script through its interpreter, as in
  `sh path/to/script.sh`. With `CP_ALLOW_UNCONFINED_AGENT=1` nothing stops a step from writing to its own
  copy; the next step still gets a new one.
  Neither CLI's own skill system is used: Claude Code has no `Skill` tool here, and Codex is started with its
  list off and with every skill it would find switched off by its path: in `.agents/skills` and
  `.codex/skills` of the checkout and the folders above it, in `~/.agents/skills` and in `/etc/codex/skills`.
  So nothing in a step's text loads one, and those that were only there for Codex are no longer listed. With
  over 5000 folders in one of these places, or 50 KB of paths, or a link there that leads out of the checkout,
  nothing runs on Codex and the run says why: it is the checkout's own folders that cost the task an attempt,
  and the machine's that count as its fault and hold Codex for 15 minutes, as a usage limit does (`node_modules` counts, hidden folders do not).
  The reviewer gets none of these, skills included. Before BP-1123 a step loaded
  `~/.claude/settings.json` — and every hook there that writes anything failed. Measured on CLI
  2.1.269: `SessionStart` hooks returning `Failed to run: EPERM … mkdir
  '~/.claude/session-env/<session>'`. They exit 1, which is non-blocking, and the run completed
  normally; a `PreToolUse` hook that exits 2 when its own write fails would instead block every tool
  call of every run on that machine. A run also leaves no `~/.claude/projects/**.jsonl` transcript
  any more — the worker keeps its own stream-json, so nothing the run needs is lost, but a debugging
  surface is gone.

  A note on the evidence, because the method has a blind spot: the measurements above read the CLI's
  exit code, stderr and `permission_denials`, and all three are blind to a single *tool* failing —
  the model routes around one and still reports success. With Bash in the list, every Bash call fails
  `EPERM` under the profile (its scratch root is outside the worktree and not derived from `TMPDIR`)
  while the run still exits 0. Neither spawn gives the agent Bash, so nothing is broken; a capability
  that adds one has to be re-measured at the tool level. One test runs the real CLI,
  `src/agents/claude-settings.integration.test.ts`: it checks what a checkout may bring, with a made-up
  login and a stand-in for the API, and is skipped where `claude` is not installed, CI included.

  **Not a per-run `HOME`**, which is the cheaper thing this looks like: measured, a fresh home
  answers `Not logged in`, there is no credential file under `~/.claude` to copy into one, and moving
  `HOME` would not stop `/Users/<you>/.claude/settings.json` being written by name anyway.

- **No subprocess inherits the worker's secrets through its environment.** The child environment is
  an allowlist, so the worker's credential reaches neither the agent nor any dependency's install
  script. Only delivery carries what `git` and `gh` need for the remote — and it runs inside the
  worktree the agent just wrote, so running "our own commands" there is not by itself a guarantee.
  Every key git treats as *run this program* — hooks, `credential.helper`, `core.askPass`,
  `core.sshCommand`, `core.pager`, `core.fsmonitor`, `receivepack`, `core.gitProxy` — is overridden
  on those calls, `/etc/gitconfig` and `~/.gitconfig` are taken out of the picture, and the push
  adds `--no-verify`. It travels in `GIT_CONFIG_*` rather than `-c` so it also reaches the `git`
  that `gh` shells out to.

  Two of those keys cannot be won in the config at all, because git keeps the **first** value it is
  given for them rather than the last: `receivepack` is passed on the command line and
  `core.gitProxy` is emptied in the environment. Each was measured losing as an ordinary override
  first. Enumerating this list is not a converging exercise — three passes over the same code each
  found another key — which is why **BP-330**, pushing from a checkout the agent never touched, is
  the fix that ends the question rather than answering it again.

  The transport is fixed on those calls too, because the way in was not always a program named in
  the config: `ext::` hands the URL to one, and a local push runs `git-receive-pack` as delivery's
  own child, so the destination's `post-receive` would hold the credentials. Both are refused.

  What this does **not** claim: the allowlist includes `HOME`, because the CLI authenticates from
  its logged-in session there. The agent's steps and the reviewer read with that home shut (BP-307,
  the seal described under a project's own commands): `~/.boardplanner/worker.json`,
  `~/.config/gh/hosts.yml`, `~/.npmrc`, `~/.ssh` and `~/.aws` answer ENOENT, and only the CLI's own
  session (`sessionReadable`) and the keychain stay open. The npm gates do not get the seal: a test
  the agent wrote can read all of them at this process's own uid, and what stops it is their
  loopback-only network. "A subprocess cannot inherit this worker's secrets" is true of what travels
  in `env`, not of what a gate's filesystem access can reach (BP-310).

  **What it costs.** `~/.gitconfig` is not read on those calls, so anything an operator keeps there
  no longer applies to delivery: a deploy key set through `core.sshCommand`, a `url.*.insteadOf`
  rewrite pointing at a mirror, or an https credential helper other than `gh`'s. Delivery
  authenticates over ssh with the agent socket, or over https through `gh auth git-credential` —
  named by the absolute path preflight resolved for gh, like every spawn of git, gh, `claude` and
  `npm`, so nothing earlier on the worker's PATH answers instead; a machine where gh was not found
  has no https helper at all (BP-641, BP-733).

  Since BP-516 that cost is the same on the local calls, and two lines of it are worth naming.

  **Git-LFS is out, both ways round.** `git lfs install --local` writes `filter.lfs.clean` into the
  checkout's config, which is a program git runs, so `bindRepository` refuses that checkout and names
  the key. `git lfs install` on its own — the ordinary setup — writes the same keys into
  `~/.gitconfig`, which nothing refuses and which the worker no longer reads: the checkout produces
  pointer text and the commit puts working-tree bytes where a pointer belongs, quietly. Neither is a
  repository this worker can serve.

  **The ignore list is the repository's own.** `core.excludesFile` no longer decides what gets
  staged — and neither does `~/.config/git/ignore`, which git reads with no config file at all and
  which `SAFE_CONFIG` pins to `/dev/null` for that reason. What that stages is wider than a
  `.DS_Store`: the gates run `npm ci` and the build inside the worktree, so a `node_modules` or a
  `dist` the repository's own `.gitignore` does not name is committed by the next edit step, where
  the diff-size gates are what make it loud. `.git/info/exclude` has no key that turns it off, so
  before staging, after every edit step and before every gate the worker asks whether each ignored
  path would be ignored by the base commit's own `.gitignore` files alone, and refuses the run —
  naming the rule's file and line from `git check-ignore -v` — for any path that would not. That
  covers `info/exclude`, a new nested `.gitignore` (which can ignore itself), and a rule added to,
  reordered in or deleted from a tracked one; an edit to a `.gitignore` leaves its base rules
  trusted (BP-640). **An entry in the main clone's own `.git/info/exclude` now fails every run that
  leaves a matching file in the worktree**, so move such entries into the repository's `.gitignore`.
  What the base `.gitignore` itself ignores still reaches no diff, so from 1.3.0 the worker also
  lists every ignored file, one by one with its inode, size and timestamps, when the run starts and
  again after every gate passes. Before the next gate, whatever differs from that listing was
  written by a step. A **new** file is removed before the gate runs: a `dist/evil.test.js` under a
  base `dist/`, an `x.log/evil.test.js` under a base `*.log`, or the `node_modules` a step's own
  `npm install` left, which the Build gate then installs again. The task gets a comment saying how
  many entries were removed before which gate, naming them with the rule that ignores each. A
  nested repository under an ignored directory, which git lists as one `dir/` entry and never
  enters, is walked file by file without following symlinks. A file the worker cannot stat is
  never taken as unchanged, and a directory git cannot open, which git skips with only a warning,
  refuses the run. Only
  paths git listed are removed, each resolved under the worktree through real directories: a
  symlink is unlinked, never followed, and a path with `..`, an absolute path, a path through a
  symlinked directory or anything inside a `.git` is refused, and so is the run. A **rewritten**
  file, one a gate built that a step changed, refuses the run, because removing it would break the
  next gate and nothing can restore it. A step that runs the suite over a tree a gate installed
  can rewrite a cache in it, such as vitest's under `node_modules/.vite`, and that refuses the run
  too. What a gate installs or builds is in the
  listing taken after that gate, and an ignored file that was in the worktree before the run is in
  the first listing, so neither one is touched (BP-795). What a gate writes is still trusted, and
  the Build and Test gates run the agent's own build script and tests, so an ignored file those
  write for a later gate to run is still a way past every reviewer.

  **The worktree's `.git` file is not trusted once the agent starts.** In a linked worktree it is a
  file inside the worktree, and a confined step can rewrite it to name a git dir of its own, with
  its own remote, ignore rules and index. So the git dir is recorded when the worktree is created,
  and every git and `gh` call the worker makes in the worktree names it through
  `GIT_DIR`/`GIT_WORK_TREE` — derived from the main clone's own record of the worktree, never from
  the worktree's `.git` file. Before
  each step, each commit, each gate and each push, pull request or merge, the worker also compares the `.git`
  file with what git wrote and lists the index for `skip-worktree`/`assume-unchanged` flags the
  checkout did not start with; either one refuses the run and says what changed (BP-794). A sparse
  checkout's own flags are recorded at creation and pass. A worktree refused this way is kept until
  the next attempt on the task, which discards it like any other.

  **A nested repository fails the run.** git checks a submodule for changes by running itself
  inside it, under that repository's own config — so a clean filter in a `.git/config` the Test
  gate's code left in the worktree used to run outside the sandbox on the worker's next `git status`
  or `git add`. At the same checkpoints as the ignore check, and before a push or a pull request,
  the worker now refuses an untracked repository anywhere outside an ignored directory, and a
  submodule path that has a `.git` in it. **Running `git submodule update --init` fails the run**,
  from a gate or from an Implement step — the step's commit refuses it as a tampered checkout — and
  so does **a test suite that leaves scratch git repositories in a directory the repository does
  not ignore**. A repository's submodules are otherwise untouched, since a worktree leaves them
  empty, and a change to a submodule pointer is still committed and refused by protected-paths.
  Delivery also pins `push.recurseSubmodules=no` and `fetch.recurseSubmodules=false` (BP-803).
  **A process a gate leaves running can still win the race**: it can populate a `.git` between the
  check and the `git add` or `gh`'s own `git status` that follows — one win is enough where the base
  already has a submodule — and only killing what a gate leaves behind (BP-796) closes that.

  **Nothing this worker commits is signed.** `commit.gpgSign=false` and `push.gpgSign=false` ride on
  every call, because signing runs a program the checkout names (`gpg.program`, or ssh's key
  command) and that is the sink the scan exists to guard. A repository whose branch protection
  requires signed commits will reject what a worker pushes.

  **An ownership refusal reads as an unreadable config.** `GIT_CONFIG_NOSYSTEM` and the null global
  file take `safe.directory` with them, so a checkout whose `.git` belongs to another uid answers
  `fatal: detected dubious ownership`, which this reports as "could not read git config in <path>".
  `bindRepository`'s own uid check catches the ordinary case first; the message is worth knowing for
  the one it does not.

  The worker's own commits are made in the same environment since BP-516, and the one thing they
  genuinely need from that file — who the commits are by — is asked of git itself before the agent
  runs (`git var GIT_AUTHOR_IDENT`, in the shared checkout, which is the local config a linked
  worktree reads) and carried in `GIT_AUTHOR_*`/`GIT_COMMITTER_*`. Asked before the fetch and before
  `worktree add`, because the answer is the same for every task, finding it out at the commit costs
  the whole run, and asking after the fetch and the checkout spends both on a question that could
  have been asked first.

  Asked in two parts, and the second is not decoration: `git var` answers with a *guess* when nothing
  is configured — `<unix user>@<hostname>` — and refuses that guess only where the hostname has no
  dot in it. So the same empty configuration says "Author identity unknown" on a laptop and
  `runner@fv-az…cloudapp.net` on a CI box, where the worker would push commits authored by somebody
  who does not exist. The address has to be one somebody configured (`config --get user.email`); the
  name is not held to that, because git fills it from the account and a name routes nowhere. CI is
  what found this, and no machine of ours could have.

  Two faults, one settlement and two blast radii. Both release the run with its attempt refunded and
  end the pass — the task did nothing and nothing it could do would help. What differs is what is
  latched off and how it is cleared. **The machine** names nobody, or its config file will not
  parse: nothing is quarantined, the reason carries git's own whole answer — or, where git would
  have guessed, the two commands to run and the address it would have used — and the next poll tries
  again, so a machine that is still broken says so again. **The checkout** leaves no identity while the machine is fine — a `user.name = ""` in the
  shared `.git/config` does it, well-formed and carrying no program, so no scan refuses it: that
  checkout is quarantined, exactly as a planted key quarantines it and for the same reason, because
  the file belongs to the path and every project bound to it shares it. Charging the attempt instead
  was tried and is worse than doing nothing: the loop claims the next task immediately, so the
  approved column of every project on that checkout empties into escalation one attempt at a time.

  What that identity is worth is worth stating too: an earlier run's agent running unconfined
  (`CP_ALLOW_UNCONFINED_AGENT=1`) can write `user.email` into that file or into the shared
  `.git/config`, since a confined one writes nowhere but its worktree. Neither is a key git *runs*,
  so no scan refuses it. A commit's author is as trustworthy as the machine's own configuration. The account a
  push acts as is pinned separately (BP-373), and that one is not writable from the checkout. A
  pinned account (above, BP-779) takes this question away from git config altogether: git is not
  asked, and the commit carries the account's own name and noreply address.
- **Nothing the server sends becomes a path or an option.** Everything below arrives over HTTP from
  whichever server this worker is enrolled with, and everything past that boundary runs on somebody's
  laptop at their uid. Two of these were live: a `workerId` of `../../../../Users/owner/Library/LaunchAgents`
  relocated the worktree root outside the `repos.json` allowlist, and a `baseBranch` of
  `--output=/tmp/pwned` was read by `git diff` as an option rather than a revision — measured on git
  2.50.1, exit 0, file created. Both are fixed; the rest of the table is the sweep that found them
  (BP-327), including the values judged not to need a check.

  | Value | Comes from | Ends up as | What holds it |
  | --- | --- | --- | --- |
  | `workerId` | register response | `<repo parent>/cp-worktrees/<workerId>`, and every API path | a 24-character ObjectId, checked on the wire *and* on the way back off disk; `bindRepository` then refuses a root that has left `cp-worktrees/` |
  | `credential` | register response | an `Authorization` header | never argv, never a path; `fetch` itself refuses a header value carrying a newline |
  | `heartbeatMs` | register response | `setTimeout` | a positive number or the bootstrap retry |
  | `command` | heartbeat, SSE, socket | a handler name | matched against a closed list |
  | `waiting[].key`, `.title` | heartbeat | `GET /config` on the local socket, and a link in the app | `parseWaiting` — a task key's shape, a title of one line without control characters, nothing else of the entry. The agent can read the socket, so a question's text is not on it, in an outcome either |
  | `project`, `taskId`, `runId` | assignment, claim | path segments in a URL on this worker's own server | deliberately unchecked: whatever they contain, the request still goes to the server that sent them, and a server addressing itself is not a boundary |
  | `remote` | assignment | compared for equality against `repos.json` | never a path — the checkout is found by lookup, and the server never names a directory |
  | `baseBranch` | project policy | `git ls-remote -- <url> refs/heads/<baseBranch>`, `git fetch --no-tags -- <url> <baseBranch>`, `gh pr create --base` | a git ref name, refused where an admin sets it and again in `applyPolicy`; delivery re-checks it and drops `--base` rather than pass a value that is not one, and the two remote calls keep it behind `--`. It no longer reaches `git diff` at all: since BP-382 the gates diff against the resolved base **sha**, and that sink refuses anything that is not `[0-9a-f]{7,64}` |
  | `model`, `fallbackModel`, `reviewModel` | project policy, a step, a review gate's params | `claude --model` | a model name, at `modelOr` — the one place all three overrides meet |
  | limits and timeouts | policy, gate params | numbers | parsed as numbers; a value that is not one is the default, never zero |
  | `installCommand`, `buildCommand`, `testCommand` | project policy | a program and its arguments, with no shell | words split on spaces and refused where an admin sets it and again in `applyPolicy` if a shell would act on them; the program is a bare name resolved on this worker's `PATH`, or `./path` from the working directory |
  | `workingDirectory` | project policy | the `cwd` of the gates' commands | a relative path with no leading dot in any part, same two places; each part is checked to be a real directory before each command, so a symlink is refused |
  | `taskKey` | the project's key and the task number | a directory under the worktree root (`<taskKey>.<nonce>`, a new name on every attempt), and a git branch | `^[A-Za-z0-9][A-Za-z0-9_-]*-\d+$`, `pathFor` refuses a path that leaves the root, and `push` refuses a branch that is not a git ref name before building `<commit>:refs/heads/<branch>` out of it — git splits a push refspec at its *last* colon |
  | `capability`, `gateKind` | agent snapshot | a tool list, a gate | closed maps this side, so a server cannot widen what a step may do |
  | `title`, `description`, `prompt`, `focus`, summaries | claim, agent snapshot | prompt text, the PR title and body | option *values*, never positionals, and scrubbed before they reach a pull request. Prompt injection is a different problem and nothing here claims to solve it |

  Every git call also separates its options from its positionals with `--`, and most of them go
  through `gitArgs`, which refuses an argument after that separator beginning with a dash — so a
  call site inherits the rule instead of having to remember it. Two do not. Delivery's `push`
  hardens through the environment rather than through `gitArgs` (so that the hardening also reaches
  the git `gh` shells out to), and calls the same refusal, `refuseOptionShapedPositionals`, itself.
  The base lookup's `git ls-remote` and `git fetch` compose their environment the same way and are
  held by `--` alone: their positional is a remote URL, which is not a shape that refusal can
  describe. `gate-integrity.integration.test.ts` runs a real git against a `--upload-pack=` URL to
  show the separator is what holds there.

  **The menubar app is swept separately**, in [`menubar/README.md`](../menubar/README.md). It had
  the same two shapes — the server's `repositoryUrl` as a bare positional to `git clone`, and the
  destination built from the server's project key — and one this package does not: a transport that
  runs a program can be reached from a well-formed `https://` remote, because the operator's own
  `url.*.insteadOf` rewrites it (BP-399).
- **The executor runs with `bypassPermissions` inside the worktree**, so the worktree is checked
  for uncommitted files before the gates run — an agent cannot hide a change from the gates by
  never staging it.
- **A rejected branch is pushed** before its worktree is discarded, unless the run made no commit
  at all or its history fails the provenance check below; if the push fails the worktree is kept
  and the comment says where it is. The push names the commit (`<sha>:refs/heads/<branch>`) rather
  than the branch, so the shared ref store cannot decide what is sent — which also means the
  pushed branch gets no upstream in that kept worktree, because git ignores `-u` for a refspec
  whose source is an object id.
- **A push replaces only what this machine pushed itself (BP-1292).** The commit it puts on a branch is
  recorded in `<CP_STATE_DIR>/pushed-commits.json`, by repository and branch, before the push and again
  after it; the file is outside everything a run may write. A rerun reads the branch from the remote and
  pushes with `--force-with-lease=<ref>:<that commit>`, or with an empty expectation when the branch does
  not exist, so neither a `git fetch` in the checkout nor a push in the last second can make it overwrite
  somebody else's commit. If the branch holds anything else, it is left as it is and the run's commit goes
  to `<branch>-2`, or the next number that is free or this machine's own. The run ends there: no pull
  request is opened or updated, the worktree is kept, and the comment names the commits' authors and the
  branch with the work. That number still links to the task, because the key is at its start.
  What counts as somebody else's: a commit a person added, GitHub's "Update branch" merge, a branch
  another machine pushed, and a branch pushed before the worker kept this record or after the file was
  lost. The worker uses the branch again once everything on it is in the base branch, as after a merge
  commit. After a squash or a rebase merge the base holds other commits, so the branch still has to be
  deleted on the remote.
  Beside each commit the record keeps the base it was built on. If that base is no longer in the base of
  the next run, as after a force push to the base branch or a change of it in the project's settings, the
  worker leaves its own commit alone too, because replacing it would also drop what is under it.
  The branch is read at the address the push goes to, so a checkout with a `pushurl` of its own is judged
  by the repository it pushes to.
- **A run can continue from a commit instead of starting over (BP-1293).** The run that gets the answer to
  a question does (BP-1268), in one repository. `startFrom` in `pipeline.ts`, and the field of the same name
  for each repository of a run in several, is where any other caller names the commit by its full id. Two values then stand where a run from base
  has one. The **merge base**, where the commit left the base branch, is what the gates, the diff size,
  the review and a held decision judge the change from, the earlier commits included. The **start** is
  what the history check counts this run's own commits from. The worktree is a new one, so nothing an
  earlier run left uncommitted, ignored or in its git config is in it.
  What no agent may push, such as a workflow edit, is judged from the newest commit under the start that
  this machine did not make, and only while the branch the push goes to holds that commit. That is asked
  again right before the push; otherwise, or without an answer, the whole change is judged.
  A continued run never pushes with force. If the branch no longer leads to the start, the work goes to
  `<branch>-2`, this machine's own earlier pushes included. What it pushes is recorded as built on the
  newest commit under it that this machine did not make, so a later run from base does not replace
  somebody's commits along with it.
  A commit under the work that is not on the branch now was taken off it. Work on such a commit is pushed
  nowhere: it stays in the clone on `<task key>/kept-<commit>`, and the comment says how to go on. Not taken
  off are the worker's own commits that never left this machine, a commit that the base branch or the branch
  the run was started from has, and one whose exact patch the branch or base has under another id, as after
  a rebase (BP-1335).

  | Case | The work |
  |---|---|
  | Several commits merged as one squashed commit, and the branch deleted | stays in the clone |
  | The worker's branch deleted, and a new run started from the same branch of a person | is pushed |
  | A merge commit dropped by a rebase | stays in the clone |
  | The kept branch pushed under its own name | stays in the clone until it is pushed to the task's branch |

  A remote that cannot be asked means no push.
  A run stopped before it has a worktree puts the commit it was to continue from on such a branch too, unless
  the remote has it.
  A start the worker cannot use ends the run before any step, and the base branch never takes its place:
  one that neither the clone nor the remote has, a commit with no history in common with
  the base branch or more than one merge base, and any start in a shallow clone. The task goes to review
  with the reason and its attempt back, and the caller gets `start-unavailable`. A remote that cannot be
  asked about the start is this machine's fault, as with the base branch: the task is released.
- **Work sent back with remarks is corrected on the same pull request (BP-1269).** The claim carries
  `sentBack`, the pull request's address, and a worker says it can do this with `continue-pull-request`; a
  board hands such a task to no machine that does not. Before anything else the worker asks GitHub
  for the pull request. Merged or closed, the run ends before any step, and the next one starts from base
  and is told the same remarks. From a fork, into another base branch, in another repository, or where the
  project's own address cannot be read, it is refused.
  - **Auto-merge** is turned off on that pull request alone before the agent starts; if that fails nothing
    runs. Right before every push to the pull request, a refused or stopped run's included, the worker asks
    again and turns it off again, and a comment says so. Where it cannot, the work goes to `<branch>-2`.
  - **Files an agent takes as instructions** (`CLAUDE.md`, `AGENTS.md`, `.mcp.json`, `.claude/`, `.codex/`,
    `.agents/`, what links to them, and a file they import with `@`) have to be as they are in the base
    branch, whatever gates the agent has. Otherwise no agent starts and the task says which file it is. The
    one exception is content a person accepted on this task: the claim carries the commits accepted on a
    machine of the same owner, and the worker compares the file's content with them. An imported file may
    also hold what this worker wrote in runs that were told no remarks of a send-back: `pushed-commits.json`
    marks the commits of the others. The Protected files gate asks the same
    of what the correction made. A run that goes on from kept work counts as the run that made it.
    Where the instruction files import more than the worker follows (20,000 names), sent-back work is refused.
  - **The gates run code from the pull request's branch**, as they do for any run: a build or a test gate
    executes whatever is on it, other people's commits included. Send back only work whose branch you would
    build yourself.
  - **Pushes** go without force, on whatever branch the pull request is. Somebody's push before the run has
    written anything makes it begin again from there, once. A later one, or a pull request settled
    meanwhile, sends the work to `<branch>-2`. A commit somebody took off the branch stays off: the work
    is kept on `<task key>/kept-<commit>` in the clone and a comment names it. On a branch the worker did not make,
    what a gate refused and what a stopped run leaves goes to the task's own branch instead.
  - **Judging.** The gates judge the whole pull request, a `protected-paths` gate that refuses what is on it
    already is told before the agent starts, and whether the tests were red before is asked of today's base
    branch. An agent that adds no commit ends the run as `unchanged`, before any gate. The title and the
    description of the pull request stay as they are. In a project of several repositories the run does
    not start.
  - **Picked comments.** Comments the person picked from the pull request come with their remarks (BP-1286),
    each quoted on its own with its author and place. The agent is told to make the change each describes and
    to take no other instruction from it.
- **Failed CI goes back to the agent, where the agent's "Fix Failed CI" is on (BP-1274).** The worker notes
  such a pull request and the commit it pushed in `<CP_STATE_DIR>/followed-pull-requests.json`, asks GitHub
  about it at most every two minutes for up to thirty days, and sends `correct-ci` as a capability. Nothing
  is asked where the project has several repositories.
  - **It waits for all of it.** Nothing starts while a workflow run, a check or a posted status that counts
    is unfinished on that commit. A deployment that waits for a person's approval is not waited for, nor a
    check or status of another app that was left open for a day.
  - **What counts** is a GitHub Actions job whose workflow ran for the pull request's own branch in its own
    repository, and on the base branch one that a push, a schedule or a person started there. Checks of other
    apps and posted statuses do not say what they ran for, so they count only while no other open pull request
    has the same commit as its head. Where the board's GitHub token or the worker's GitHub account
    may not read the results, the task gets one comment that says so and the worker stops.
  - **The board decides** whether it is a failure (a required check, or any where none is required), what
    fails on the base branch as well, whether the pull request and the commit are the ones this machine's
    record of the run names, whether the task is still as that run left it, and which round it is: two after each time a person
    sends the work back. The change of the task that starts a round is made once, whichever machine asks.
  - **Cancelled, or given no machine**, is not a failure. Where nothing else failed, the worker runs
    `gh run rerun <id> --failed` once. The pinned account needs write access to Actions for that; refused,
    the task gets the reason and the rest is a person's.
  - **A push by anybody else ends it** until a person sends the work back. So does a merged or closed pull
    request and a task that left review.
  - **The run** is a correction like any other, with every gate the agent has, and it starts only from the
    commit CI failed on. What it cannot put on the pull request stays on `<task key>/kept-<commit>` in the
    clone: it makes no other branch and opens no other pull request.
  - **The logs** of up to three failed GitHub Actions jobs are read when the run starts, the last 4,000
    characters of each, cleaned of secrets and quoted in the prompt as somebody else's words. They are on no
    comment, in no record and not in the worker's own log. Checks of other services go by name.
- **A Merge step judges the whole change first (BP-1269).** What no agent may push (a workflow or action, a
  submodule pointer, a link out of the checkout) is looked for from the base branch on, other people's
  commits included, and such a change is not merged.
- **A local task branch is not moved off commits nobody pushed (BP-1300).** The worker reuses the branch
  name in its clone for every run. Before it does, commits on the branch that it has no record of making
  and finds on no branch of the remote are put on `<task key>/kept-<commit>` in the same clone, and a
  comment on the task names that branch once. The record in `pushed-commits.json` is what tells its own
  commits apart, so one made before the worker kept that record and never pushed is kept too. So are a
  commit somebody made in the worktree during a run and what the run put on top of it, and everything in
  question when the remote does not answer. A kept branch is removed
  once the base branch has everything on it. If the commits cannot be kept, the branch is not moved.
- **The base a run is judged against comes off the wire, every run.** Before the agent starts, the
  worker asks the project's own remote for `refs/heads/<baseBranch>`, keeps the sha that answer
  carried, fetches the branch, and then requires that exact object to be present locally; the
  worktree is created at it and every gate diffs against it. The local ref is never read, because
  an agent of any earlier run on this checkout can write it and that writing outlives the run — a
  poisoned base would put a payload *underneath* an innocent run's own change, where no gate looks.
  The lookup runs in a fresh directory the worker creates, with `GIT_DIR` set so git skips
  repository discovery entirely: a repository-local `url.<x>.insteadOf` rewrites even a URL given
  literally on the command line, no `GIT_CONFIG_*` variable turns that off, and `$TMPDIR` is not a
  safe place to run it either — the agent is given `TMPDIR` and what it writes there persists.
- **A base that cannot be established releases the task and pauses the worker**, rather than
  falling back to the local ref: a machine that cannot reach the remote is a machine that cannot
  gate anything, and an agent able to break the fetch would otherwise choose which of the two paths
  the next run takes. The failure is charged to the machine, not the task — the attempt is
  refunded, the task returns to its column, and the worker stops claiming for the rest of the pass
  and waits out its poll interval. It says why in three places: the board comment, the worker's own
  stderr, and the run record. `bindingError` is **not** one of them; that field is about repository
  binding and stays empty for this. A worker whose credentials do not cover the transport the
  server recorded for a project will do this on every pass until that is fixed.
- **The worktree is based on `<baseBranch>`, not on whatever the checkout has checked out.** A
  clone parked on a feature branch used to hand the agent that branch while the gates diffed
  against the base; runs on such a checkout now start from the base instead.
- **Worktrees left by a killed worker are reaped**, the first time this process binds each
  project's repository, but only under that project's own derived worktree root (`<repo
  parent>/cp-worktrees/<workerId>`) — the repository checkout and any worktree of your own are
  left alone. **One exception:** a worktree holding a change somebody is being asked to accept is
  kept, named by a marker under `<CP_STATE_DIR>/decisions/`. That marker has no expiry, unlike a
  run's two-hour lease, so an unanswered decision pins a worktree until somebody answers it.
  Accepting, declining and giving up all release it — provided this machine still serves that
  project, because both removing a worktree and reaping one resolve through the binding. Lose the
  assignment while a decision is open and the marker is kept rather than dropped, since dropping it
  would hand the directory to a reaper equally unable to run. After seven days the hold is released
  anyway and the path is logged: the worktree is then yours to remove, and a later rebind collects
  anything left.
- **Unticking a project in the menubar honours the same "worktree of your own" boundary the
  reaper above does**, independently: a worktree outside `cp-worktrees` blocks the checkout's
  removal rather than being taken with it, and a submodule's working directory is left alone too
  rather than deleted out from under its superproject. The decision marker above is the reaper's
  own mechanism; this removal reads none — it refuses on nothing more than a lock, a dirty
  worktree or one it does not recognise as the worker's own (BP-507).
- **Accepting a refused change is the one report that does not go through the outbox.** Everything
  else this worker says is queued and retried until it lands; a decision settlement is not, because
  it can become *permanently* invalid — the decision superseded by a second claim, or given up on —
  and a 409 that can never succeed would be retried for twenty polls, holding back every report
  queued behind it for that task. Instead, a settlement the board did not take leaves the worktree
  and the record as they were, counts the attempt on the marker, and is tried again after one, two,
  four and eight minutes. After five attempts the record is settled failed with the count in its
  reason, for a person to accept again once they have looked. Retrying is safe because it is
  idempotent: the same commit to the same branch is already there, and the pull
  request that exists is the one reported.
- **A report that cannot be delivered is not lost.** Merging to `main` redeploys the app, so the
  report right after a merge is the one most likely to fail — and a lost one would leave the task
  sitting in the active column where nothing can claim it again. Undelivered reports persist to
  `<CP_STATE_DIR>/outbox.jsonl` and go out before the next task is claimed. A failure holds back
  only what it names — for a 409 that one task, for a project that no longer has this machine,
  that project — and anything else, a network failure or a redeploy, stops the flush, so an outage
  costs one attempt rather than one per task.
- **A person can stop one run from its task** (**BP-1278**), with **Stop This Run**: the task's assignee,
  the machine's owner or whoever manages the board's workers, signed in to the app; a token is refused.
  The stop names the run, never the task, so one that arrives late cannot touch the next run. It comes on
  the worker's open stream, and again with each phase report and heartbeat, so it takes a minute at most
  to arrive when the stream is down. The worker ends the process groups the run started, commits nothing
  of the step under way, pushes what earlier steps committed by the same rules as any other push, and
  moves the task to review with the branch named and the attempt given back. Where the push fails or is
  refused, the worktree is kept and the comment says where. A push, a pull request or a merge already
  under way is finished first, and a run that merged is recorded as merged. A worker that restarted since
  the run began settles the stop too, and one that never comes back leaves it to the two-hour lease. The
  server offers the button only for a worker that says it can do this.
- **A task abandoned by a dead worker comes back.** The claim endpoint frees anything whose lease
  has outlived it, without refunding the attempt, so a task that repeatedly outlives its worker
  runs out of attempts and reaches a human.

## What a run tells the task as it goes

Besides its phase, a run sends a **journal** (**BP-1288**), which the task shows: a step started and how
it ended, a check and its verdict, a file read or written, and a command.

- **What is sent** of a file is its path inside the worktree, cleaned and at most 200 characters; of a
  command, the program's name. A file outside every worktree of the run is sent as just that, and a
  command whose first word is not plainly a program is sent without a name.
- **What is never sent**: an absolute path, a command's arguments, what a file holds, what a command
  printed, or a word the model wrote. `src/journal.ts` decides it here and the board checks it again.
- A file is listed once the agent's call for it has succeeded. Codex reports the files it writes and its
  commands, and not the files it reads. Searches are not listed.
- Entries go in batches every 3 seconds, by a request of their own, and nothing in the run waits for it.
  While the board cannot be reached they are kept and sent later, in order, until 10 minutes after the
  run has ended. They are kept in memory only, so **a worker that is restarted loses what it had not sent**.
- A run sends at most 2,000 entries. Past 1,800 it says so once and lists steps and checks only.
- A board from before BP-1288 answers 404, and the worker sends no more for that run.

## Accepting a refused change

The `protected-paths` gate says a human has to read the change, and the pipeline deliberately does
not push it — what the branch carries is exactly what the gate refused. Before BP-381 that left the
work as a commit in a worktree on whichever machine claimed the task, reachable only from a shell
on that machine.

Now the run also writes a record on the task: the gate, every file the change touches, the commit
it was judged at, and the patch itself. The task screen renders it, and the machine's **owner** —
or an instance admin, in an interactive session, never a machine credential — can answer.

| Answer | What the machine does |
|--------|-----------------------|
| Accept | pushes that commit to `<taskKey>/worker` and opens a pull request, or adds it to the one the run was correcting, under that run's rules for a push. Never merges. |
| Decline | removes the worktree and says so. |
| Give up | settles the record so the task stops waiting. The worktree goes on that machine's next poll — so for a machine that really is gone, the checkout stays until somebody removes it. |

Accepting is checked again on this side before anything is pushed: `refs/heads/<branch>` must still
be the accepted commit, and the patch re-derived from the recorded base must still hash to what the
person was shown. A branch that holds somebody else's commits is left alone, and the accepted commit
goes to `<branch>-2` with no pull request. Any of these reports `refused` with the reason, and a refused or failed
decision can be accepted again — a network fault does not cost a second reading.

**Three families can never be accepted here.**

- A change touching a `.yml` under `.github/workflows/`, or anything under `.github/actions/`,
  because for a `push` event GitHub runs the workflow from the pushed ref — accepting one would run
  the agent's own version of CI.
- A change whose patch was too large to carry.
- A change holding a file `git diff` will not print — a binary asset, one something in the
  repository marks as one, or a submodule pointer, whose whole diff is two object ids. For the
  first three `--numstat` reports `-` for both counts and the patch says `Binary files … differ`;
  a gitlink is read from its file mode instead. See `DiffStats.suppressedDiffs`.

The last two are the same rule twice: the record is the reading surface, and nobody can accept what
they were not shown.

Be clear about what accepting spends: on a repository whose CI is `on: push`, the push itself runs
the change's own build configuration on a runner — as whichever GitHub account **that machine**
pushes as, which is the one pinned in its `github.json` or, failing that, whichever `gh` has active
there. Not the account of whoever accepted, who may be an instance admin answering for a machine
that is not theirs. The panel says so before the button does anything.

## Tests

```bash
npm test
```

Every subprocess call — `claude`, `git`, `gh`, `npm` — sits behind the `Runner` interface, so the
suite runs without spawning a model, touching GitHub or creating a worktree.

`wiring.integration.test.ts` goes one layer further than the rest: the api client, the identity on
disk, the telemetry bus, the heartbeat, the local socket and the abort plumbing are all the real
ones, driven against a stub board served over loopback HTTP. The `Runner` is still the only thing
replaced. Nothing leaves the machine.

## Credentials

One, and it cannot lift this worker's kill switch. That is the point: the worker runs the coding
agent at the same uid with `Read` and `bypassPermissions`, so anything on this disk is readable by
the agent, and an unscoped instance-admin token there would let it switch its own `enabled` flag
back on.

**The `cpw_` credential in `worker.json`** — minted at registration, and the only one the worker
uses: claiming, reporting status, commenting, releasing, and all of `/api/workers/**`. No route
outside the worker API accepts it.

**`CP_ENROLMENT_TOKEN` / `CP_ENROLMENT_TOKEN_FILE`** — single-use, one hour to live. Mint one from
Settings → Machines → "Connect a machine" and put it on the machine. The first registration spends it
server-side, the worker deletes the file, and it is never needed again — a worker with an identity
in `worker.json` does not re-register. Optional by design: an enrolled worker must keep booting
after you remove it, so a token file that is gone is not an error. One that is there but readable
by group or others is ignored by a registered worker; a worker with no identity yet stays
unregistered and logs the reason, with `chmod 600` in it.

**`CP_API_TOKEN` / `CP_API_TOKEN_FILE`** — **no longer used**, and not a credential this worker
holds. The worker's own `cpw_` credential
does the claiming and the reporting, and its scope is re-derived on every call from the projects
this machine is actually assigned to, so it cannot drift the way a minted list does. The kill switch
still holds: `PATCH /api/workers/:id` refuses every machine credential, worker credentials included.

## Which repositories this machine will run

`repos.json` in `CP_STATE_DIR` is the only thing that decides where anything runs:

```json
{ "repos": ["/Users/you/code/the-repo"] }
```

Mode 0600, absolute paths only. On every refresh the worker resolves each entry's `origin` and
reports `{remote, path}` upward — whether or not the server answered its own request on that
refresh, so a checkout added while the worker runs is reported without a restart (BP-776). The server matches those remotes against each project's configured
repository and answers with the projects this machine may serve — **as remotes, never as paths.**

That direction matters. The server cannot name a directory on this machine: it says "this project is
enabled and its repository is X", and the worker looks X up in its own inventory. A project whose
repository is not in `repos.json` here is simply reported unbound, and no amount of server-side
configuration changes that.

A checkout the worker refuses — under a system or temporary directory such as `/private/tmp`,
writable by others, not its own git toplevel — is reported as the machine's binding error for that
project. The board then counts the machine as not live for that project: the assignee's own task
says why and what to do, and Project settings → Workers lists the machine as unable to use its
checkout (BP-777).

An entry that has gone missing, or has no `origin`, is skipped rather than failing the whole list —
one stale line must not cost this machine every other checkout it could serve.

## A project's own gate commands

By default the Builds gate runs `npm ci --ignore-scripts` and `npm run build`, and the Tests gate runs
`npm test`, at the repository's root. From 1.10.0 a project's owner can replace them in Settings →
Workers with an install command, a build command, a test command and a working directory (**BP-985**).
The values travel in the assignment like the rest of the project's policy; nothing is read from the
checkout, and a machine credential cannot set them. A worker says `gate-commands` in
`X-CP-Capabilities`, and one that does not is neither offered nor given such a project, because it
would run npm and report that as the project's check.

- **The opposite trade from the npm gates.** Those keep reads open and shut the network. These are
  chosen by a person who may not own the machine, and development needs the network, so they keep the
  network and shut the home: `sealedHomes` in `sandbox.ts` makes a read under the real home answer
  ENOENT, but for the worktree, the run's home, the clone's `.git`, the worker's `PATH` directories and
  the program's own directory, whose parents answer their metadata and nothing else. So does each link
  on the way to the program or to a `PATH` directory (**BP-1308**): Claude Code 2.1.358 installs behind
  two, and without the middle one `sandbox-exec` exits 71. Metadata is all it takes to follow a link, so
  the rule opens nothing beside one, nor what it points at. The links are read at every start, because
  the CLI updates itself; a loop, or more than the 32 the kernel follows, is refused in words. A `./`
  program opens nothing beyond the worktree, so a `./` command that is a link to a script elsewhere in the
  home does not run (exit 127). A `PATH` entry that is a file is ignored.
  ENOENT and not a refusal, because `cp-worktrees` usually sits under the home and a tool walks up from
  it: yarn opens a `.yarnrc` in every parent with no `stat` first and stops on anything but ENOENT.
  Existence is shut by name, for the 64 shortest files in each parent of a writable directory, listed
  when the step starts: yarn 1 stops on a parent's `package.json` that exists and will not read, and a
  name costs the profile more the more there are (2,000 took 7 s, on every spawn). A file past those, one
  that appears later, or a parent that cannot be listed stays visible, so yarn stops on it. Elsewhere
  `access` and `mkdir` confirm a guessed name, and whether it is a directory, with no content, size or
  listing: shut for the whole home, `mkdir` answers ENOENT under a parent that exists and node's
  recursive `mkdir` loops for ever. It still does on the path of a named file, where it could only have
  failed. Exact directories:
  `~/.cargo/bin` must not open `~/.cargo/credentials.toml`. It also denies the login keychain's daemon,
  sockets under the home but for the writable directories' own, and launchd's ssh-agent socket. Measured
  on macOS 26.7: a planted file, `stat` of it, `ls ~/.ssh` and `security show-keychain-info` get nothing,
  while the network, git, go, python3, pip3, uv, yarn, mvn, gradle, ruby and a node under `~/.nvm` run.
  `(with errno …)` is not documented, so a macOS that dropped it would fail to compile the profile and
  refuse the step, which is the safe way to find out. What it leaves open: files outside the home, such
  as `/tmp` and the per-user temp directory, the clipboard, other processes' command lines, and services
  on this machine. With the network on, what it can read it can send, so every
  branch in the clone and its git config are exposed. `CP_ALLOW_UNCONFINED_AGENT` drops all of it.
- **The agent and the reviewer get the same seal, on every project** (BP-307), because otherwise a
  steered `Read` puts a key in a test file for the next gate to send, or in the diff itself. Each CLI's adapter says what its session
  needs (`sessionReadable`). Measured with the real CLIs: Claude Code answers "Not logged in" without
  `~/Library/Keychains`, and reads and edits with `~/.claude`, `~/.claude.json` and the keychain open;
  Codex needs only its run's own home. It keeps the keychain's daemon, which a gate command does not.
  A project on the npm gates seals the agent and the reviewer the same way; its gates keep the real
  home and the loopback-only network.
- **No shell.** A command is words split on spaces. Anything a shell would act on, `*` and `?` among
  them but not the `[` and `]` of `pip install -e .[dev]`, which nothing expands, is refused where it is
  saved and again in `applyPolicy`, and so is a password in a URL, since a command reaches the
  agent's prompt, the pull request and the audit log. The program is a bare name found on the worker's
  own `PATH`, or `./path` from the working directory. A pipeline belongs in a script.
- **Any command set means the project has left npm.** An empty install is then no install. A working
  directory on its own keeps npm, in that directory; it is resolved in the worktree, checked again
  before each command, and refused if any part of it is a symlink.
- **A home of the run's own**, `<worktree>.home`: `HOME`, with `CFFIXED_USER_HOME` and
  `JAVA_TOOL_OPTIONS=-Djava.io.tmpdir=…` because the JVM reads neither `HOME` nor `TMPDIR` on macOS,
  which also prints a "Picked up JAVA_TOOL_OPTIONS" line on stderr. Beside the worktree, under a root no
  confined process can write. Kept from install to test, replaced after any step that commits so that
  what one gate left cannot steer the gate after the change, and removed with the worktree, which a
  failed run keeps. The Tests gate runs the install first when none has passed in this home, which is
  a sequence with no Builds gate or a Tests gate after a later commit. Remembered by the worker and not
  read off the home, which a venv in the worktree leaves empty.
  Not a shared cache: code one project's install ran could poison another's, and pip checks no lockfile
  hash the way npm does. So every run downloads again, which is why the gate's time limit here is the
  project's step timeout rather than 10 minutes, whichever is longer.
- **What it runs stays out of the agent's reach.** On npm, `package.json` and `scripts/` are protected
  so that an agent cannot change what `npm test` executes. On a project's own commands
  `OWN_COMMANDS_FILE` does the same for `gradlew`, `mvnw`, `justfile`, `conftest.py`, `GNUmakefile`,
  `go.work` and the like, and the Protected-paths gate refuses a file a command names: as a word, after
  `=` or a short option, or as the module of `-m`, in any case, because macOS runs `bin/test` for
  `./bin/Test`. The agent is told the commands. A list closes names and not the category: `go run
  ./cmd/check` names a directory, and a test can gut a suite from inside a test file.
- **What a passed gate left is the gate's.** pytest's cache and a venv each carry a `.gitignore` of `*`,
  which is how a hidden file looks, so `hiddenFromGit` takes the baseline after a passed gate as read,
  at the next gate, the next commit and delivery. A step that writes the same thing is still refused.
- **Before anybody pays.** A program a command names that is not on this machine's `PATH` makes the
  project unusable here, with the reason. `gateConfigFault` fails the task before the first step, for a
  gate with no command, or a `./path` that is missing or not executable as the first command the
  sequence runs: only that one, since an install makes what a later one names. In a run across several
  repositories it takes all of them, because a gate runs only where something changed. The task goes
  to review rather than back to the queue, where it would stay at the head with the tasks behind it
  waiting, and `PATCH .../status` gives its attempt back in the write that moves it (`refundAttempt`,
  a worker's own run only). The machine then holds the agent (`settings-hold.ts`): each claim names it
  in `heldAgents`, and the server steps over it while its gates are the ones the machine saw, so the
  rest of the project's work flows. The hold goes when the project's commands, repositories or base
  branch change, or the agent's gates do. It is kept in memory and lasts a day, because a commit that
  adds the program changes no setting: a wrong setting left standing costs a task a day per agent and
  machine. The claim's answer says which holds the board still honours (`x-agents-held`, a JSON list),
  and the machine drops the rest, so a gate taken out of the agent lifts the hold with no task waiting.
  While one stands, the heartbeat carries a passing `agent held` row in amber naming the project, the
  agent, how it lifts and the fault, and the socket lists it per project as `held`, which the menubar
  shows under the project (**BP-1119**). A working directory the checkout lacks is left to the gate: the task may be the one that
  creates it. Without npm, a task on a project on the npm gates is claimed only when its agent has no build or
  test gate; the worker itself no longer needs it.
- **Test-presence** recognises other ecosystems' test files on these projects only: on the npm gates a
  `foo_test.py` is a file `npm test` never runs. Rust tests inline in `src/` are not recognised.
- **Whose command it is.** It runs on the machine of whoever the task is assigned to, chosen by the
  project's owner, who can change it at any time. Run a worker only on projects whose owner you trust.

## A project that lists several repositories

From 1.10.0 the worker runs a task in every repository of a project that lists more than one. Every
task of such a project inherits all of them; there is no per-task choice.

- **Who takes it.** Only a machine with a usable checkout in `repos.json` of **every** repository,
  each one a different directory, and a worker that says so: it sends `X-CP-Capabilities:
  multi-repository` on every request, and the server hands such a project to no worker that does not.
  A worker up to 1.9.x never claims one. A repository this machine lacks leaves the project unbound
  here, and the binding error names the repository by its remote.
- **One worktree per repository.** Each gets its own branch `<KEY>/worker`, under that checkout's own
  `cp-worktrees/<workerId>` — two checkouts in one parent directory share it, and each sweeps only its
  own entries. The agent starts in the first repository, is told where the others are, may write in all
  of them, and is confined to exactly those worktrees.
- **Every check, on every worktree.** After every step the tamper, commit-scan, unfinished-work and
  ignored-file checks run on all of them, including one the agent was not meant to touch. Gates run in
  each repository the agent changed, one gate at a time across the repositories, each with the time
  that is left of the run's ceiling.
- **All or none.** Nothing is delivered until every changed repository has passed every gate before the
  push. A change that is refused in one, and not repaired, is pushed for inspection in every repository it
  touched, with no pull request, or in none when one of them must not be pushed or the Protected files gate
  refused it. The comment says where the work of each is. A repository the agent left unchanged
  gets no gate, no push and no pull request. A run that changed none is refused. When the branch holds
  somebody else's commits in one of them, the work of every changed repository goes to a branch with
  another name and no pull request is opened in any.
- **One pull request per changed repository**, opened by the Pull request step. The worker first asks
  GitHub whether each repository of the run is private — every one, the unchanged ones included,
  because the agent has read them all — using the remote the server named, and only while the
  checkout's `origin` is still that address. A repository whose visibility cannot be read counts as
  not known to be public. The agent's summary goes into a pull request's description only when its
  repository is private or every other repository of the run is public; otherwise the description
  says it is limited to its repository's own part. Each pull request lists the others only when that
  cannot put a repository that is not known to be public into the description of one that is not
  known to be private.
- **Merge** follows the project's order and stops at the first refusal; the comment names what merged and
  what did not, and nothing is rolled back.

What it does not do yet: a refusal in a run across several repositories offers no decision to accept
(after the Protected files gate the worktrees are kept and the change is in the comment), the Review gate reads one repository's diff,
and one base branch, one set of diff limits, one set of gate commands and one working directory apply
to all of them.

## What a worker's credential grants

**Exactly what its owner can reach, and nothing else.** A worker is offered a project when three
things hold at once: the project is enabled for workers, the machine's **owner** can reach it, and
that machine reports a checkout whose remote matches the project's repository.

The owner's reach is resolved from their own grants on every heartbeat, every assignment list and
every claim — not stored on the worker. A grant revoked from the person is revoked from their
machine on its next poll, with nothing to remember to un-tick.

Reporting a remote it does not really have gains a worker nothing it could run: it resolves the
checkout from `repos.json` on its own disk, so a false remote earns an assignment it then fails to
bind.

Until BP-358 this was instance-wide, and an instance admin had to approve every enrolment. That was
the right shape while a machine took work assigned to a project-wide nominee — anyone's work — so
admitting a machine was an instance-level decision. A machine now runs only its owner's own work, on
its owner's own hardware, entirely inside permissions that person already holds, so the approval
signed off on something already permitted. **Enrolling is self-service:** whoever connects the
machine owns it. An instance admin keeps the fleet console and the kill switch (`enabled`) and is
no longer a required step.

A machine with **no owner** — every worker enrolled before BP-358 — reaches nothing: no assignments,
no claim, refused by the middleware. That is deliberate rather than a fallback to the old behaviour,
which would keep the race this replaces alive indefinitely. The fleet console's Owner column says
so; the fix is to enrol the machine again from the machine.

## Where settings live

**On the agent** (Agents): what the run actually does — the steps, the gates, their limits and the
models each block calls. `autoMerge` and `reviewGate` used to be project settings and are retired:
an agent merges because its sequence ends with a **Merge** step, and a change is reviewed because a
**Reviewed** gate stands after the last step that writes. The diff limits and the models moved onto
the blocks that use them.

**On the project** (Settings → Workers, the project owner; an instance admin can lock it off, and
the lock wins): whether workers may run it at all, `baseBranch`, `taskTimeoutMs`, `runCeilingMs` and the gate commands (`installCommand`, `buildCommand`, `testCommand`, `workingDirectory`). These describe the repository, so every machine
serving that project runs under the same values.

**On the worker** (Settings → Workers, the fleet console): what this machine is called, whether it
may run, the instance kill switch, and `pollIntervalMs`. These describe the laptop.

Only fields an operator actually set travel to the worker; everything else resolves against the
defaults compiled into it, so raising a default reaches every machine that never pinned it. The
worker still carries `maxDiffLines` and `maxDiffFiles`: they are the fallback a Size gate uses when
its own block names no limit.

**Nothing merges unless the agent says so.** A task running the shipped **Default** agent gets a
branch pushed and a pull request opened, and the task moves to review — nothing lands on the base
branch. Give it an agent whose sequence ends with **Merge** and it merges its own work.
