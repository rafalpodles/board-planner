# Board Planner Worker, the menu bar app

The operator's cockpit for the Board Planner execution worker: a menu bar app that shows whether a
run is stuck or working, raises a notification when one ends, and manages the repository allowlist.

## What it talks to, and what it does not

Day to day its I/O is the worker's unix socket at `${CP_STATE_DIR}/worker.sock` (default
`~/.boardplanner/worker.sock`; under `/tmp/cp-worker-<uid>-<digest>/` when that path is longer than
the 104 bytes macOS allows a socket, derived the same way the worker derives it) and the allowlist
at `${CP_STATE_DIR}/repos.json`.

**It talks to the board only to connect this machine, and keeps no credential of its own.**
Connecting is the device flow in `DeviceEnrolment.swift`: requests to
`/api/workers/enrolment/device` and `/api/workers/enrolment/device/token` on the board you named,
while you approve in the browser. The credential that comes back is the worker's, and the app
writes it straight to the worker's identity file (`IdentityFile.swift`, mode 0600) — the file
registration writes — and does not use it itself. The other network traffic it starts is git: the
clone of each repository you add, or a fetch when its checkout is already there, and the push probe
that checks you may push to it. Past that,
policy and registration live on the worker and in the web console; the Connection tab and the project list on the Projects tab
are read-only views of what the worker reports over `GET /config`.

## What the server sends, and where each value lands

Past connecting, the app talks to the board only through the worker's socket, which relays values
that originated on the board, and two of them used to decide what ran and where. This is the menubar half of the sweep in
[`worker/README.md`](../worker/README.md) (BP-327, BP-399); the worker half covers everything that
arrives over HTTP.

| Value | Comes from | Ends up as | What holds it |
| --- | --- | --- | --- |
| `repositoryUrl` | the catalogue and offers, over `/config` | `git clone`'s source | `CloneInputs.isRemote` — https, http and ssh only, no whitespace, no leading dash — and `--` after the subcommand |
| project `key` | the same | `<parent>/<key>`, and then a line in `repos.json` | `CloneInputs.isProjectKey` — one directory name, the same shape the worker demands of a task key — plus `isContained`, because `appendingPathComponent` does not normalise `..` |
| checkout paths | `repos.json`, written by the step above | `git -C <path> …` | option values, never positionals; contained once the key above is |
| `apiURL`, `workerName`, `toolPath` | the operator, through onboarding | the worker's environment | not the server's to set |
| `toolPaths` | `--preflight`, through onboarding | the executable every git and gh the app spawns runs as | `ToolCommand.make` — an absolute path that is still there, or no spawn at all, never a name looked up on `PATH`; a stale one is looked for again at launch (BP-733) |
| task `key` | an outcome and the `waiting` list, over the socket | the address a click on a notification or a row opens | `BoardURL.task` — `PROJECT-NUMBER` or no link |
| status, config, telemetry | the worker's socket | rendered | display only |

**Two transports run a program, and neither is refused by looking at the URL.** `ext::` hands the
URL to one, and `git://` reaches `core.gitProxy`. A shape check does not see them arriving, because
`url.<base>.insteadOf` in the operator's own `~/.gitconfig` rewrites a well-formed `https://` remote
into either — measured on git 2.50.1 through the app's own spawn path, and it ran the program. So
the transports are closed twice: `protocol.ext.allow=never` and `protocol.file.allow=never` on the
command line, where `-c` outranks a global setting, and `GIT_PROXY_COMMAND=""` in the environment,
where it does not.

**What this costs.** Cloning from a local path or a `file://` URL is refused, both by the URL shape
and by `protocol.file.allow`. That was a development case — a local bare repository — and it is the
same case the push probe already said it could not really check.

**What it does not claim.** `~/.gitconfig` is still read, unlike every git call the worker makes. This
runs during onboarding, and dropping it would take the operator's credential helper and any
`core.sshCommand` deploy key with it, at the moment a failure is hardest to tell from a typo.

## Build

```
make test      # swift test
make app       # test, build the worker, assemble the app through bundle.sh, ad-hoc sign
make clean
```

`make app` produces `.build/Board Planner Worker.app`, signed ad hoc, which opens on this Mac only. The
signed and notarised build people download is made by CI on a version tag — see
[RELEASING.md](RELEASING.md). `LSUIElement` keeps it out of the Dock and ⌘-Tab, so
the menu bar icon and ⌘, from the panel are the only ways in.

**The worker ships inside the app**, at `Contents/Resources/worker` — about 200 KB of JavaScript
with no runtime dependencies. `bundle.sh` is what puts it there, so an app assembled any other way
launches and onboards and then has nothing to run. That is why `make app` delegates to it rather
than assembling the bundle itself, and why it builds `worker/` first.

The app falls back to `<the folder chosen at onboarding>/worker/dist/main.js` when its own bundle
carries none. That is for running from a Board Planner clone during development — an operator's
folder holds *their* project, which has no `worker/` in it.

## Run

```
open ".build/Board Planner Worker.app"
```

Against a rig whose state directory is not the default, pass it through — the app reads the same
variable the worker does:

```
CP_STATE_DIR=$HOME/cp-rig/state ".build/Board Planner Worker.app/Contents/MacOS/CPMenubar"
```

## Connect from the terminal

The first-run window as one command, for a coding agent setting a Mac up (BP-1153):

```
"/Applications/Board Planner Worker.app/Contents/MacOS/CPMenubar" --connect https://acme.board-planner.com [--folder ~/board-planner]
```

It runs the machine checks, prints the approval link and opens it, waits for a person to approve the
Mac on the board, clones the project they chose into the folder (default `~/board-planner`), and opens
the app, which starts the worker. Every line is meant to be read by an agent: `✓`/`✗` per check, the
link and code, then `✓ Connected.` and exit 0, or a `✗` line saying what to fix and exit 1. A Mac
already connected to that board exits 0 without asking again; one connected to another board is
refused. An open setup window is closed first, because its state would overwrite the command's, and so is
an app opened while the command runs. A copy outside an app bundle shares no settings with the app
and refuses.

The address comes from a prompt rather than a person, so it is held to an origin: https, plain http
only on this machine, nothing after the host, and the approval link must be on the same origin.
Everything the board or git sends is printed with its control characters removed. A command stopped
while waiting picks the same code up when run again; the wait ends after 20 minutes.

## Layout

`CPMenubarCore` is the logic and holds no SwiftUI import, which is what makes it testable:

| File | Responsibility |
|---|---|
| `UnixHTTP.swift` | `Transport` protocol and its `NWConnection` implementation, plus response-head parsing |
| `TelemetryEvent.swift` | The untagged wire union — progress, quota, outcome — and its decoding |
| `SocketClient.swift` | `/status`, `/config`, `/stream` framing, and the three commands |
| `WorkerState.swift` | Reduces events into health, icon, title and stepper rows |
| `ReposFile.swift` | Reads and writes `repos.json` at 0600 |
| `Notifier.swift` | Decides which events deserve a notification, and delivers them |

`CPMenubar` is the SwiftUI shell — `MenuBarExtra`, the panel and the preferences window. It has no
unit tests; it is verified by running it.

## Notifications

Six, and only six: merged, pull request open, gate rejected, needs a human, usage limit, machine
fault. Anything more and the operator turns them off — which is why the machine fault is reported
once per run of consecutive faults, per project, and not once per poll (`FaultStreak`).

The property that makes a notification need that guard is not "no work happened", it is "the task
comes back and the condition holds": the loop claims it again a poll interval later and meets the
same wall. The usage limit has that property too and carries the same guard (BP-618) — machine-wide
rather than per project, because the limit is the account's and the event carries no task key. It
re-arms on a quota reading that is not rejected, on a run that merged or delivered, and when the
socket drops; not on the `released` outcome the limit itself produces.

A click on one opens its task. The task and the board's address travel in the notification itself, so
this also works for one clicked after a restart.

A notification passes, a question does not: the panel lists under **Waiting for You** every task whose
run on this machine ended with a question or a plan the owner can answer, and the icon keeps its
attention badge, until each is answered. The list is the server's (`waiting` in `/config`, key and title
only, as of the worker's last heartbeat), so neither restarting the app nor the worker loses it. A
worker older than BP-1271 sends none, and the list is empty (BP-1271).

The icon has a clock the panel's words do not need. `faulted` is sticky and nothing clears it on an
idle machine, so the wrench outlived the fault by a night; `WorkerState.effectiveHealth(now:)` ages
one out after `faultGrace`, and the headline reads the same function so the two channels cannot
disagree (BP-616). The worker emitting a telemetry tick on a pass that claimed nothing is the
truthful version of this and is still worth doing — it would also let the panel say something about
an idle machine at all.
