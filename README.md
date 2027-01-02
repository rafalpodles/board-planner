<div align="center">

<img src="public/logo.svg" width="72" alt="Board Planner">

# Board Planner

**Hand the task to your coding agent. Get back a pull request that passed your gates.**

Assign a task and pick an agent. A worker on your own Mac runs it in a sandbox, then the gates you
chose — diff size, a written test, the build, the test suite, a second agent's review, protected
files. Fail one and the task comes back to the board with the reason; pass them all and the pull
request lists every check. Underneath is a Kanban board with an MCP server and a REST API, so people
and agents work the same tasks under the same rules.

<a href="https://board-planner.com"><img src="https://img.shields.io/badge/%F0%9F%8C%90_board--planner.com-see_it_move-5b8cff?style=for-the-badge" alt="Website"></a>
<a href="https://board-planner.com/docs"><img src="https://img.shields.io/badge/%F0%9F%93%96_Documentation-33_pages-1f2937?style=for-the-badge" alt="Documentation"></a>
<a href="https://board-planner.com/docs/getting-started/quick-start/"><img src="https://img.shields.io/badge/%E2%9A%A1_Quick_start-5_minutes-22c55e?style=for-the-badge" alt="Quick start"></a>

<img src="https://img.shields.io/badge/Next.js-16-000?logo=nextdotjs&logoColor=white" alt="Next.js 16">
<img src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white" alt="TypeScript">
<img src="https://img.shields.io/badge/MongoDB-4.4%2B-47A248?logo=mongodb&logoColor=white" alt="MongoDB 4.4+">
<img src="https://img.shields.io/badge/MCP-87%20tools-5b8cff" alt="MCP: 87 tools">
<img src="https://img.shields.io/badge/self--hosted-docker%20compose-2496ED?logo=docker&logoColor=white" alt="Self-hosted">

<br><br>

<a href="https://board-planner.com/demo/"><img src="docs/images/demo.png" alt="Watch it in 35 seconds: a coding agent edited the CI workflow and the worker refused to push it" width="100%"></a>

<br><br>

<img src="docs/images/board.gif" alt="The board, a task opened from it, and two acceptance criteria ticked off" width="100%">

</div>

---

Most trackers bolt automation on: a bot posts a comment, a script moves a card, and the real state
of the work lives somewhere the board cannot see. Board Planner starts from the other end. The
board, the REST API and the MCP server are three doors into one model, with the same permission
checks behind each. An agent moving a task to *In Review* passes the same status rules as a person
dragging the card, and leaves the same trail in the same history.

## Cloud or self-hosted

**In the cloud**, [signing up](https://login.board-planner.com) puts a new organisation on its own
subdomain of board-planner.com. It starts with a 30-day Pro trial, no card, and then becomes **Free**
— up to 10 members, unlimited projects and tasks, the REST API, the MCP server, and workers and
agents on one machine — or **Pro**, which adds more members, any number of machines, a monthly AI
allowance on our key and Superhuman Docs (formerly Coda) sync. Agents, workers and API tokens never count as members.

**On your own server**, `docker compose up` gives you one organisation of your own. The **Community**
edition is AGPL-3.0, has no member or machine limit and runs the AI features on your own key; Pro
self-hosted adds Superhuman Docs (formerly Coda) sync and e-mail support.

AI on your own key is free on every plan, and nothing that ships in Free will move to Pro. Prices and
the full comparison are on [board-planner.com/pricing](https://board-planner.com/pricing/).

## Handing work to a machine

Plenty of tools can now make a machine write code. Board Planner is about everything around it:
**who proposed the work, who approved it, what the machine was allowed to touch, what had to pass
before anything landed, and where it stops and gives the work back.**

<p align="center">
  <img src="docs/images/agent-loop.gif" alt="A task handed to the Default agent from the Assignee and Agent menus, picked up by the worker on a Mac, coded, passed through the gates, and back on the board as a pull request that is then merged" width="480">
</p>

Two agents, at the two ends of that arc: a **PM agent** that proposes and writes things down, and
an **execution worker** that takes an approved task and does it. Neither decides anything you did
not let it decide.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/pipeline-dark.svg">
  <img src="docs/images/pipeline.svg" alt="A run: claim, worktree, agent, gates, push, pull request — then a wall, because the review column is where it stops and hands the task back to you" width="100%">
</picture>

### A PM agent that brings you the decision

The **PM agent** is a project manager that lives in the project. It reads the board, notices what
is stuck, duplicated or missing, and brings you the decision rather than filing a pile of tickets
nobody asked for. It is good at the work nobody enjoys: writing the acceptance criteria a task was
created without, finding the duplicate, saying where a sprint actually stands.

<img src="docs/images/pm-agent.png" alt="The PM agent thread: asked to write acceptance criteria for ORB-9 without moving it, it writes four, explains the one worth arguing about, and says it left the task where it was" width="100%">

In that screenshot, **the badge under the reply is the action** — the message and the write are one
record, so you can see a reply also changed `ORB-9` rather than merely talking about it. And **it
left the task where it was**, because it was told to. Board reviews run with `change_status` and
`create_task` withheld, so the autonomous path can tell you something is wrong without quietly
reorganising your board overnight.

It is off by default, per project, and metered rather than trusted: every call is counted in tokens
per organisation, autonomous turns as well as yours, against an allowance an instance can set, and an instance
administrator can lock it off for a project in a way project settings cannot override. Without
`OPENROUTER_API_KEY` the pages say so and the feature stays inert; AI Assist runs on the same key.

📖 [PM agent](https://board-planner.com/docs/ai/pm-agent/) ·
[Autonomous board reviews](https://board-planner.com/docs/ai/autonomous-board-reviews/)

### You hand it over the way you would hand it to a person

Assign the task, name an agent, drag it into the column you approve from. **That pair is the
hand-over** — nothing runs on a task that names no agent, and there is no falling back to a project
default. A task somebody else assigned to you is a proposal, not a job queued on your machine.

### An agent is a list of steps and gates

An **agent** is an ordered list of blocks, and there are exactly two kinds:

|  | Can it change anything? | Can it stop the run? |
| --- | --- | --- |
| **Step** — Implement, Push, Pull request, Merge | yes | no |
| **Gate** — Size, Protected files, Test written, Builds, Tests pass, Reviewed | no | yes |

A step cannot refuse and a gate cannot write, so every block that could stop the run is a gate, and
you can see all of them at a glance.

Each step is **its own model session**. Two steps in one agent share the task and the worktree and
nothing else, which is why *analyse, then implement* is different from asking one model
to do both: the second step reads what the first wrote, not what it was thinking.

**Merging is a step, not a switch.** There is no "auto-merge" checkbox and no rule that ties it to
a review setting. An agent merges because its sequence ends with a Merge block; leave it out and
the run stops at the pull request.

Three agents ship with it: **Default**, **With security review** and **Merges its own work**. A
project that never opens the editor runs Default.

### The machine is not trusted, by construction

This is the part that took the longest to get right, and it is why the hand-over is safe to use on
a real repository:

| Guarantee | Why it holds |
| --- | --- |
| **The server never sends a path** | An assignment names a task and a git remote. The worker resolves its own checkout from a file on its own machine, so where anything lives stays a local decision. |
| **A read-only step cannot be talked into writing** | `Read only` becomes a tool list the worker builds itself. It is not a thing the board can express, so no prompt typed into a task can grant write access. |
| **A check the machine does not implement stops the run** | A gate naming an unknown kind refuses rather than skipping — a missing check must never look like a check that passed. |
| **Nothing executes the repo's own scripts unreviewed** | The editor refuses a Builds or Tests-pass gate over a change that Protected files has not read first, so a script the agent just wrote cannot run before something checked whether it was allowed to write it. |
| **The worker holds one credential, and never the database** | It talks to the app over REST with a `cpw_` credential registration minted. A box executing agent-written code has no business holding database credentials. |
| **It pushes as an account you named** | `gh auth switch` is global state on a developer machine, so the identity is pinned per worker rather than left to whatever somebody switched to last. |
| **A held task refuses to move** | While a run holds a task, a status change that would leave the column is refused with **409** through every writer — board, edit form, MCP, PM agent. Forcing past it is a person's gesture: any machine credential is refused. |
| **Failure lands in front of a human** | A usage limit returns the task with its attempt refunded; a crash spends one. A repeating failure runs out of retries and stops, instead of cycling forever. |

The whole run reports onto the task as it happens, so **the task's comments are the run log** —
branch, edits, which gate said no, how much model quota is left. No side channel, no CI tab.

📖 The full story: [Agents](https://board-planner.com/docs/ai/agents/) ·
[Execution workers](https://board-planner.com/docs/ai/execution-workers/) ·
[`worker/README.md`](worker/README.md)

## The rest of the board

### It's a board first

Columns you name, in an order you choose. Each one is mapped to a role automation understands
(`backlog`, `approved`, `active`, `review`, `blocked`, `done`), so renaming *Up next* to *Ready*
breaks nothing. Any column with the `review` role is a stop sign for automation, where work
waits for a person. Drag-and-drop board, list view, sprints, dependencies and subtasks, recurring
tasks, and ⌘K search across every task from anywhere in the app.

It follows your system theme, and the whole app is built for both:

<img src="docs/images/board-dark.png" alt="The same board in dark mode" width="100%">

### A task holds everything the work needs

Acceptance criteria that tick off one by one, dependencies, the pull request that closes it, custom
fields you define per project, every comment and every change since it was created. Name a branch
`bp-8/dark-mode` and the pull request finds its task on its own.

<img src="docs/images/task.png" alt="A task with acceptance criteria, a linked pull request, a blocked-by dependency, custom fields and comments" width="100%">

### Your agents work the same board

87 MCP tools over HTTP put the board in your terminal, so Claude Code reads the backlog, claims
a task and moves it — through the same permissions a teammate gets. API tokens can be scoped to
specific projects, and the scope is enforced centrally, so it holds for REST and MCP alike.

### Enough to answer the Monday question

How you are doing, what is piling up, and whether you are finishing as fast as you are starting.
Six charts, no spreadsheet.

<img src="docs/images/dashboard.png" alt="The project dashboard: totals, status breakdown, velocity, and breakdowns by category, assignee and difficulty" width="100%">

### The rest

Notifications in-app, by email, or to Slack and Discord — per user, per project, per event. Project
audit trail. Webhooks, signed. GitHub and GitLab PR linking. Works on a phone.

## Quick start

You need Docker with Compose 2.24 or newer — older Compose rejects the file's `env_file` entry even
without a `.env`. Nothing else: no Node, no MongoDB, not even a clone.

```bash
curl -fsSLO https://raw.githubusercontent.com/rafalpodles/board-planner/main/docker-compose.yml
docker compose up -d
```

That runs the published image, `ghcr.io/rafalpodles/board-planner`, built for `linux/amd64` and
`linux/arm64` on every release from 1.1.0 on — 1.0.x predates it, and 1.12.0 to 1.13.0 were published
without one. `:latest` is the
newest release; pin one with `BOARD_PLANNER_VERSION=1.2.3` in a `.env` next to the compose file. To upgrade,
`docker compose pull && docker compose up -d`.

The compose file on `main` needs an image of **1.1.2 or later**: it passes `COOKIE_ALLOW_INSECURE=auto`,
which 1.1.1 does not know, so a 1.1.1 image served over plain HTTP anywhere but localhost cannot
sign in. To run 1.1.1 with it, put `COOKIE_ALLOW_INSECURE=1` in `.env`.

**From a clone, run `docker compose up -d --build`.** Plain `docker compose up -d` pulls and runs
the last *release*, not the code you have checked out; `--build` builds the checkout and runs that.

Open <http://localhost:3000>. The first account created on the sign-in page becomes the instance
administrator; every account after that is made from **Settings → Users**.

Creating that first account asks for a **setup code**, so whoever reaches a fresh instance before you
cannot claim it. Unless you set `BOOTSTRAP_TOKEN`, the app generates one and prints it to the server
log when it starts with no accounts — `docker compose logs app | grep "setup code"`. The code is
held in memory, so a restart prints a new one, and on more than one replica each prints its own:
set `BOOTSTRAP_TOKEN` there instead.

Stop it with `docker compose down`. The database lives in the `mongo-data` volume and survives that;
`docker compose down -v` deletes it.

### Upgrading from a build before the published image

Rename `NEXT_PUBLIC_APP_URL` in your `.env` to `PUBLIC_ORIGIN`. The app no longer reads the old name
at all; `docker-compose.yml` still passes it on as `PUBLIC_ORIGIN` when `PUBLIC_ORIGIN` is unset, so
an untouched `.env` keeps its links, but that fallback lives in the compose file only — any other
way of running the image needs `PUBLIC_ORIGIN` itself.

### Without Docker

Needs **Node 26.15.1** or later and a **MongoDB 4.4+** you provision yourself.

```bash
npm install
MONGODB_URI=mongodb://localhost:27017/boardplanner npm run build
MONGODB_URI=mongodb://localhost:27017/boardplanner npm start
```

`npm run dev` for the development server. Copy `.env.example` to `.env.local` for a place to keep
the variables below. `npm start` listens on `PORT` — from the environment first, then from
`.env.production.local`, `.env.local`, `.env.production` and `.env`, in that order, as Next reads
them — and on `3000` when none names one.

## Connect an agent

The MCP server is built into the app at `POST /api/mcp` — nothing to clone, nothing to build. Create
a token under **Settings → API Tokens**, scope it to the projects the agent should touch, and point
the client at one URL:

```json
{
  "mcpServers": {
    "boardplanner": {
      "type": "http",
      "url": "https://your-instance.example.com/api/mcp",
      "headers": { "Authorization": "Bearer cp_..." }
    }
  }
}
```

87 tools, in the groups an agent works in — the full list and what each answers is on the
[MCP page](https://board-planner.com/docs/ai/claude-code-and-mcp/):

- **Projects and tasks:** `list_projects`, `get_project`, `create_project` (an instance admin), `update_project`
  (the project owner), `list_tasks`, `get_task`, `create_task`,
  `update_task`, `change_task_status`, `take_task`, `release_task`, `ask_person`, `get_answer`, `reorder_tasks`, `search_tasks`, `my_tasks`,
  `archive_task`, `unarchive_task`, `delete_task` (the board's owner only)
- **Batches:** `create_tasks`, `update_tasks`, `link_task_pairs` (up to 30 or 60 items a call, answered per item)
- **Links and checklists:** `link_tasks`, `unlink_tasks`, `add_checklist_item`, `set_checklist_item`,
  `remove_checklist_item`
- **Sprints:** `list_sprints`, `get_sprint`, `create_sprint`, `update_sprint`, `delete_sprint`
- **Comments and history:** `add_comment`, `list_comments`, `edit_comment`, `delete_comment`, `get_task_activity`,
  `watch_task`, `unwatch_task`
- **People:** `list_members`, `whoami`, `find_people`, `set_member`, `remove_member`, `group_roles` (the project owner
  lowers or removes access; adding somebody, raising a role or mapping a new group is done in the app, because access
  outlives the connection that gave it)
- **Agents:** `list_agents`, `create_agent`, `update_agent`, `list_agent_blocks`, `create_agent_block`,
  `update_agent_block`, `delete_agent_block` (steps and gates: an instance admin)
- **Skills:** `list_skills`, `get_skill` (the library is written in the app)
- **Reporting:** `get_project_stats`, `get_insights`, `list_runs`, `list_notifications`, `mark_notifications_read`,
  `list_my_machines`
- **Board setup:** `add_custom_field`, `update_custom_field`, `add_field_option`, `update_field_option`,
  `add_category`, `update_category`, `save_template` (any member, as in the app); `delete_custom_field`,
  `remove_field_option`, `delete_category`, `delete_template`, `add_column`, `rename_column`, `update_column`,
  `reorder_columns`, `remove_column`, `add_column_rules` (the project owner)
- **AI and the PM agent:** `triage_task`, `find_duplicates`, `generate_task`, `release_notes`, `summarize`,
  `ask_pm`, `pm_messages`, `run_pm_review`, `pm_usage`
- **Repository:** `sync_repository` refreshes a board's pull or merge requests and their CI badges, as the Sync
  button does

Inviting or adding people, raising a role, mapping a new group, enabling workers, moving a board's repositories while
its workers are on, integration tokens, instance settings and exports have no tool: they need a person's session in the
app, which no token or connection is.

Clients that want a connector instead of a pasted token get full **OAuth 2.1 with PKCE** and dynamic
client registration at the same URL — no client secret.

The server tells every client how to work the board when it connects. For the whole workflow — pick,
claim, report, escalate, close — install the agent skill in Claude Code:

```
/plugin install board-planner --marketplace rafalpodles/board-planner
```

See [Agent skill](https://board-planner.com/docs/ai/agent-skill/).

## Configuration

Everything is optional except the database. Put overrides in a `.env` file next to
`docker-compose.yml`; the compose file hands every variable in it to the app, except `NODE_ENV`,
`PORT` and `HOSTNAME`, which it pins to `production`, `3000` and `0.0.0.0`.

| Variable | Default | What it does |
| --- | --- | --- |
| `MONGODB_URI` | `mongodb://mongo:27017/boardplanner` | Point the app at your own MongoDB instead of the bundled one |
| `MONGODB_DB` | the database in `MONGODB_URI`'s path | The database to use, for the app and every script in `scripts/`. Set it when the connection string names none: MongoDB then falls back to one called `test`. Setting it moves no data: copy an existing database first |
| `APP_PORT` | `3000` | Host port the app is published on |
| `APP_ORIGIN` | `http://localhost:${APP_PORT}` | Comma-separated origins the app is served from. Together with `PUBLIC_ORIGIN`, what a write's `Origin` is checked against when the browser sends no `Sec-Fetch-Site` |
| `PUBLIC_ORIGIN` | `NEXT_PUBLIC_APP_URL`, else `http://localhost:${APP_PORT}` (compose); otherwise `APP_ORIGIN` when it names exactly one origin | The one address this instance calls its own, and the base of every link it sends. Required for MCP, PM OAuth and enrolling a worker |
| `BOARD_PLANNER_VERSION` | `latest` | Which published image compose runs |
| `BOOTSTRAP_TOKEN` | generated, printed to the log | The setup code the first account is created with, 16 characters or more. Set it when the log is not where you can read it |
| `COOKIE_ALLOW_INSECURE` | `auto` (compose); off otherwise | `1` issues the session cookie without `Secure` and without the `__Host-` prefix, for an instance served over plain HTTP. `auto` does that only while `PUBLIC_ORIGIN` and every `APP_ORIGIN` are `http://` and the sign-in did not arrive over `https://`. `0`, empty or unset: the secure cookie |
| `TRUSTED_PROXY_HOPS` | `0` | How many proxies append to `X-Forwarded-For` in front of this app |
| `ENCRYPTION_KEY` | — | 32 bytes, hex or standard base64 (not base64url), encrypting stored integration tokens and chat webhook URLs at rest |
| `ENCRYPTION_KEYS_OLD` | — | Comma-separated retired keys, so a rotation can still read what they wrote |
| `WEBHOOK_SIGNING_SECRET` | — | Signs outgoing webhook deliveries |
| `AI_MONTHLY_TOKENS`, `AI_MEMBER_TOKENS`, `AI_TRIAL_TOKENS`, `AI_DAILY_PERCENT` | — | What an organisation may spend of the instance's AI key, in tokens counted on every call: per UTC month (plus `AI_MEMBER_TOKENS` for each active member above ten), per trial, and at most `AI_DAILY_PERCENT` of it in a day. Past it AI answers `429` with the number used and the day it renews. Off unless set; `0` is off. An organisation's own key is counted, never limited. Each person may also start 20 AI Assist generations per 15 minutes, one at a time |
| `OPENROUTER_API_KEY`, `PM_MAX_TOKENS`, `PM_SCHEDULER_TICK_MS` | — | The PM agent and AI Assist (task drafting) both run on `OPENROUTER_API_KEY` and on one model, set in Settings → AI key. `OPENAI_API_KEY` and `PM_MODEL` are no longer read |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | Where PM agent and AI Assist calls go — a proxy, or another OpenAI-compatible endpoint |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` | — | Email notifications |
| `DIGEST_HOUR`, `DIGEST_TIMEZONE`, `DIGEST_TICK_MS` | `7`, `Europe/Warsaw`, `300000` | When the opt-in daily digest goes out |
| `GITHUB_SYNC_TICK_MS` | `300000` | How often projects with a GitHub token are re-synced; `0` turns the background sync off. A project that lists several repositories costs a round of requests for each |
| `JIRA_SYNC_TICK_MS` | `300000` | How often boards connected to Jira (Pro) are synced both ways; `0` turns the background sync off |
| `GITHUB_API_BASE_URL` | `https://api.github.com` | Where GitHub's API is, for GitHub Enterprise Server |

<details>
<summary><strong><code>COOKIE_ALLOW_INSECURE</code> and <code>APP_ORIGIN</code></strong> — behind TLS, set <code>PUBLIC_ORIGIN</code> to the https address</summary>

Both are **runtime** values, read on every request. The compose file passes
`COOKIE_ALLOW_INSECURE=auto` unless `.env` says otherwise, and an empty value counts as unset. `auto`
issues the plain cookie only while `PUBLIC_ORIGIN` and every entry in `APP_ORIGIN` are `http://` —
the compose defaults, `http://localhost` — because a browser silently discards a `Secure` cookie
over plain HTTP anywhere but localhost, and every request after login then fails with a 401. **Once
the instance is behind TLS, set `PUBLIC_ORIGIN` (and `APP_ORIGIN`) to its `https://` address** and
the cookie is `Secure` and `__Host-`-prefixed with nothing else to change. Until you do, `auto`
still issues the secure cookie to a sign-in whose `Origin` is `https://`, so an instance reached over
TLS with its origins left at the defaults is not downgraded. `COOKIE_ALLOW_INSECURE=0` forces the
secure cookie whatever the origins say; `1` forces the plain one. Outside compose the app's own
default is the secure cookie, and only `1` or `auto` turns it off.

`APP_ORIGIN` is **required whenever `COOKIE_ALLOW_INSECURE=1`**, and the app refuses to start
otherwise — as it does when `1` meets an `https://` `APP_ORIGIN` or `PUBLIC_ORIGIN`. Writes are rejected unless the browser proves the request came from the app's own origin,
and over plain HTTP at anything other than `localhost` the browser sends no `Sec-Fetch-Site` header,
so the only remaining proof is `Origin` matching this list or `PUBLIC_ORIGIN`. Set it to the URL
users actually open — `https://board.example.com`, or `http://192.168.1.10:3000` for a LAN
self-host — with no trailing path.

The same fallback applies anywhere a proxy or CDN strips `Sec-Fetch-*` headers: writes, sign-in and
the OAuth authorize step then pass only if `Origin` is one of `APP_ORIGIN` or `PUBLIC_ORIGIN`. The
app logs one warning when it first sees a request that carries `Origin` but no `Sec-Fetch-Site`.

</details>

<details>
<summary><strong><code>TRUSTED_PROXY_HOPS</code></strong> — too low is the worse mistake</summary>

This decides whether `X-Forwarded-For` means anything here. It is the only thing the failed-login
throttle can key on, and the header is a header: with nothing in front of the app, a caller who
varies it gets a fresh counter every request and the throttle never bites. So the default is `0` —
the header is not read at all, and anonymous callers share one bucket at a raised threshold.

**Behind a reverse proxy, set it to the number of proxies that append to that header** — measured,
not guessed; see below. `1` is a single nginx or Caddy in front and nothing else.

Getting the number wrong has consequences in both directions. Set it **too high** and the header is
refused as not matching what you described — the sign-in then shares one bucket, which is bounded but
shared, while the routes whose link is random (password reset, e-mail confirmation), client
registration and machine enrolment count nobody, and the app says so in its log once every ten minutes. Set it **too low** and the address counted is one your proxy chain writes rather
than the client's, so every request on earth may land in the same bucket — and because that bucket
looks to the app like a genuine address, it is metered at the *tight* per-address ceilings rather
than the raised anonymous ones.

**Measure it rather than guess.** At `0`, a request carrying `X-Forwarded-For` to a route that
throttles by address — sign-in, password reset, the OAuth endpoints, machine enrolment, account
changes — makes the app log a warning that names how many entries the header held:

```
A request arrived with X-Forwarded-For carrying 2 entries while TRUSTED_PROXY_HOPS=0, so the
header is ignored and the login throttle has no per-address key. …
```

To produce that line, leave the variable unset and **attempt a sign-in** at the address your users
use. A wrong password is enough. *Loading* the page logs nothing: the header is read when a request
is throttled by address, which on the login route is after the username and password have been
accepted as present. Then read the count from the log, set `TRUSTED_PROXY_HOPS` to it and restart —
the warning stops.

Expect **more than one** entry when a CDN sits in front of a hosting platform that itself proxies,
because each appends one. How many is what the log answers; counting the boxes you pay for is not
counting the hops, which is the whole reason to measure.

**The count is the value only where every proxy appends.** One that *replaces* the header hides
everything before it — Caddy does exactly that unless its
[`trusted_proxies`](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#trusted_proxies)
names the proxy in front of it. Behind a CDN such a proxy makes the log say `1`, and setting `1`
would then key the throttle on the CDN's edge address rather than the visitor's — the "too low"
failure above. Make each proxy append first, then measure.

Read the count off a request **you** made through the whole chain. A caller can send the header too,
and a health check or uptime probe that reaches the app by a shorter path carries fewer entries than
a browser does. That is why the app reports each *new* count rather than only the first: the first four distinct
counts go out at once, and past that a further new one waits out ten minutes. **That bound can be
held open against you.** The app cannot tell your sign-in from a forged header, so a caller sending a
fresh header length every few minutes keeps the slot taken and your own line may never appear. A
**restart** frees the first four, so restart and attempt the sign-in straight afterwards — enough
against slow forged traffic, but a caller sending a few requests a second retakes the slots at once.
Then the reliable path is to stop the exposure: block the source, or read the count from a staging
deployment or a local run behind the same chain. A header carrying no address at all is never reported
and costs none of the four.

**An IPv6 caller is counted by its /64.** One host on a /64 owns 2^64 addresses, so counting by
address would give it a fresh bucket for every request. The throttles key an IPv6 client by the first
64 bits; IPv4 is unchanged, and an IPv4 client written as an IPv4-mapped address or with the
well-known NAT64 prefix (`64:ff9b::/96`) counts as that IPv4 host. An address whose first 64 bits are
all zero (loopback, the unspecified address, the old IPv4-compatible form) is counted whole, since
that range is nobody's subnet. A NAT64 with a prefix of its own cannot be told from any other IPv6
network and is counted by its first 64 bits too: behind a `/64` or `/96` prefix everyone shares one
bucket, while a shorter prefix (`/32` to `/56`) puts part of each IPv4 address inside those 64 bits
and so spreads its clients over several. The address stored with a session and written to the audit
log stays the full one. A host that is handed a /56 or a /48 still spreads over 256 or 65,536 buckets.

</details>

<details>
<summary><strong><code>ENCRYPTION_KEY</code></strong> — how to generate one, and how to rotate it</summary>

It encrypts the GitHub, GitLab, Superhuman Docs and MCP credentials the app stores, and the Slack/Discord
webhook URLs behind a project's team channels and a person's own notifications — an incoming-webhook
URL is a bearer credential, and anyone holding it posts into that room as the integration. Generate
one with `openssl rand -hex 32`. Without it those fields cannot be saved — the app answers
the save with an error rather than writing the secret in cleartext, and says so at startup. **A
board that used team channels before this instance had a key still has those URLs in cleartext,
which are no longer read, so such a channel delivers nothing until its URL is entered again in
the project's settings, or `scripts/migrate-channel-webhooks.ts` from a clone of the `v1.17.0` tag
rewrites them; they are worth rotating in Slack or Discord either way.** A key that is set
but is not 32 bytes of hex or standard base64 **stops the app from starting**: a fumbled variable is
not the same as an absent one and must not be treated as one. That includes base64url and a
passphrase that happens to decode to 32 bytes. If secrets were already saved with such a value, do not
generate a new key — convert the same bytes to hex with
`node -e 'console.log(Buffer.from(process.env.ENCRYPTION_KEY.trim(), "base64").toString("hex"))'`
and set that.

To rotate: put the new key in `ENCRYPTION_KEY` and move the old one to `ENCRYPTION_KEYS_OLD`
(comma-separated, so several generations can coexist). Each stored value names the key that wrote
it, so old and new secrets are readable side by side; anything re-saved is written with the new key.
Drop a retired key from the list only once nothing still refers to it — the app names the missing key
id when it meets one it cannot read.

</details>

<details>
<summary><strong><code>PUBLIC_ORIGIN</code></strong> — set it to the address people use</summary>

Every link the app builds to itself — in mail, in a Slack or Discord message, in a Superhuman Docs row, the
page a worker's machine opens to be approved — starts with `PUBLIC_ORIGIN`. It is read when the app
runs, so one published image serves every instance; nothing about the address is baked in when it is
built.

`PUBLIC_ORIGIN` exists because `APP_ORIGIN` cannot answer "what is this instance's own address": it
is a list, and nothing says which entry is the public one. When it names exactly one origin it is
used; otherwise nothing is guessed.

So **an instance reachable at anything other than the compose default must set `PUBLIC_ORIGIN`.**
When it resolves to nothing:

- the MCP endpoint, both `/.well-known` documents, the PM agent's OAuth `redirect_uri`, enrolling a
  worker and a password reset by email answer **500**;
- changing your email address answers **503**, because the confirmation link cannot be built;
- notification mail, Slack and Discord messages still go out, without their links, and Superhuman Docs rows
  get an empty Link.

Deliberately: the values these used to fall back to were a request header or an address from the
build machine. Adding a second origin to `APP_ORIGIN` without setting `PUBLIC_ORIGIN` lands here
too, because a list cannot say which entry is the instance's own. It must be an `http`/`https` URL; `board.example.com:8443` is not
one, however much it looks like it.

</details>

> [!IMPORTANT]
> MongoDB is pinned to **4.4** and is not published on a host port — only the app container reaches
> it. The aggregations deliberately avoid operators that only exist from 5.0, and pinning the
> version is what keeps that true.

## How it is built

Next.js 16 (App Router) and TypeScript, Tailwind CSS 4, MongoDB with Mongoose. Auth is a session
cookie in the browser and a Bearer token for API clients and OAuth; the browser never holds a
password.

```
src/
  app/api/          REST API — ~150 routes, plus the MCP endpoint at /api/mcp
  app/              board, task detail, sprints, dashboard, search, settings
  components/       kanban/, tasks/, search/, shell/, pm/, settings/, ui/
  lib/              auth, notifications, webhooks, custom fields, PM agent, force guard
  models/           Mongoose schemas
worker/             execution worker — claims tasks, runs an agent, enforces gates
menubar/            macOS menu bar app
e2e/                Playwright specs
```

## Development

```bash
npm test           # unit tests (vitest)
npm run test:e2e   # end-to-end tests (playwright)
npx tsc --noEmit   # types
```

Give an e2e run its own ports and database, since the fixture is not isolated by default:

```bash
E2E_PORT=3200 PM_STUB_PORT=3201 E2E_MONGODB_URI=mongodb://localhost:27017/local_e2e npx playwright test
```

## Website and documentation

**[board-planner.com](https://board-planner.com)** is the product tour — a board you can actually
drag a card on, a worker run you can try to interrupt while it is going, and the gate that refuses.

**[board-planner.com/docs](https://board-planner.com/docs)** is the manual, thirty-three pages of
it, and the single source of truth: it lives in the `board-planner-site` repository and publishes
on merge, so a page there is never behind the product.

| Page | Covers |
| --- | --- |
| [What is Board Planner](https://board-planner.com/docs/getting-started/what-is-board-planner/) | The idea, who it is for, what it is not |
| [Quick start](https://board-planner.com/docs/getting-started/quick-start/) | First project, first task, first agent |
| [PM agent](https://board-planner.com/docs/ai/pm-agent/) | Turning it on, what it may change, the allowance it spends against |
| [Claude Code and MCP](https://board-planner.com/docs/ai/claude-code-and-mcp/) | The 87 tools, scoped tokens, the OAuth connector |
| [Agents](https://board-planner.com/docs/ai/agents/) | Steps, gates, and what a run actually does |
| [Execution workers](https://board-planner.com/docs/ai/execution-workers/) | Enrolling a machine, which tasks get picked up, how to stop one |
| [Installing and running](https://board-planner.com/docs/administration/installing-and-running/) | Every environment variable, build and deploy |
| [REST API](https://board-planner.com/docs/reference/rest-api/) | Endpoints, auth, pagination |

## Licence

Board Planner is free software under the [GNU Affero General Public License v3](LICENSE). One
directory is the exception: [`src/ee/`](src/ee/) is the commercial Enterprise Edition, licensed
under [its own terms](src/ee/LICENSE) and usable with a Board Planner subscription or licence
key. It holds the paid connectors, today the Superhuman Docs (formerly Coda) sync; paid AI features will live there too.
Contributions are welcome to everything else, see [CONTRIBUTING.md](CONTRIBUTING.md).
