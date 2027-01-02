import { capabilityHeaders, reportAgents } from "./capabilities.js";
import { CLAUDE_SIGNED_OUT, claudeAgent } from "./agents/claude.js";
import { codexAgent, codexLoginStamp, codexUsable, sweepRunHomes } from "./agents/codex.js";
import { saysCannotStart, startConfined } from "./agents/start.js";
import { sweepSkillCopies } from "./skills.js";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { hostname } from "os";
import { basename, dirname, isAbsolute, join } from "path";
import { ApiClient, ClaimRefused, COMMAND_GATES, createApiClient } from "./api.js";
import { createCommandHandlers, createRunGuard, SHUTDOWN_SIGNAL } from "./commands.js";
import {
  applyPolicy,
  Assignment,
  RepoInventory,
  ProjectOffer,
  ProjectCatalogueEntry,
  Bootstrap,
  DEFAULT_POLICY,
  EffectiveConfig,
  loadBootstrap,
  localSocketPath,
  socketMovedOutOfStateDir,
  parseAssignments,
  parseOffers,
  parseCatalogue,
  WorkerConfig,
} from "./config.js";
import { connectControl, ControlDeps } from "./control.js";
import { createDelivery, hardenedGitConfig, repositoryOf } from "./delivery.js";
import { pinGit } from "./worktree-pin.js";
import {
  createMarkerStore,
  DecisionContext,
  heldTaskKeys,
  openDecision,
  parseDecisions,
  ServerDecision,
  settleDecisions,
} from "./decisions.js";
import { collectDiff } from "./diff.js";
import {
  accountCommitIdentity,
  configuredCommitIdentity,
  pinnedAccount,
  resolveGhToken,
} from "./github-account.js";
import type { CommitIdentity } from "./commit.js";
import { gateFromEntry } from "./gates/from-entry.js";
import { gateCommandsOf, usesOwnCommands } from "./gates/gate-commands.js";
import { createRunner, Runner } from "./exec.js";
import { childEnv, codexSourceHome } from "./env.js";
import { firstOnPath, GateNode } from "./node-engines.js";
import { createExecutor } from "./executor.js";
import { LocalServer, LocalServerDeps, startLocalServer } from "./local-server.js";
import { createJournals, NO_JOURNAL } from "./journal.js";
import { createLoop } from "./loop.js";
import { createRunStops, RunStop } from "./run-stops.js";
import { WaitingTask } from "./waiting.js";
import { createOutbox, Store } from "./outbox.js";
import { createKeptWorks, withKeptWork } from "./kept-work.js";
import { createPushedCommits } from "./pushed-commits.js";
import { wasSentBack } from "./sent-back.js";
import { failedCiNote } from "./ci-output.js";
import { anyToFollow, createFollowedPullRequests, followPullRequests } from "./follow-up.js";
import { createGithubCi } from "./github-ci.js";
import { anyMergeDue, createQueuedMerges, watchQueuedMerges } from "./queued-merges.js";
import { pictureSource, sweepPictures } from "./pictures.js";
import { gateCapFor, PipelineDeps, RunDisposition, runTask } from "./pipeline.js";
import {
  asReported,
  withCodexHeld,
  checkGateCommands,
  checkRepo,
  CLAUDE_LOGIN_REFUSED,
  commandGatesRow,
  commandGatesReason,
  CLAUDE_MISSING,
  npmMissingForProject,
  pathWithTools,
  PreflightCheck,
  PreflightDeps,
  PreflightReport,
  markClaudeLimitReached,
  markClaudeLoginRefused,
  claudeCannotStart,
  markClaudeCannotStart,
  refreshClaudeSession,
  refreshCodexSession,
  runPreflight,
  SANDBOX_CHECK,
  SESSION_HOLD_MS,
  withClaudeSession,
} from "./preflight.js";
import { createReporter, ReleaseMemory } from "./reporter.js";
import { BaseHold, createSettingsHolds, describeHold } from "./settings-hold.js";
import { createBaseTests, inFull } from "./base-tests.js";
import { createBaseWatch, HeldOnBase } from "./base-watch.js";
import { holdsAgent, redOnBaseDetail } from "./red-on-base.js";
import { abortableSleep } from "./sleep.js";
import { GatesRefused, HeartbeatDeps, loadIdentity, PROTOCOL_VERSION, startHeartbeat } from "./registration.js";
import { bindRepository, createAllowlistReader, repoInventory } from "./repos.js";
import { bindAssignment, type BoundRepository } from "./assignment-binding.js";
import { runTaskInRepositories, type SeveralRepositoriesDeps } from "./pipeline-several.js";
import {
  createTelemetry,
  dropWhenBusy,
  isOutcome,
  isQuota,
  Progress,
  Telemetry,
  TelemetryUpdate,
} from "./telemetry.js";
import { scrub, scrubPatch } from "./scrub.js";
import { ResolvedTool } from "./tool-path.js";
import { ClaimedTask } from "./types.js";
import { BaseAccess, createWorkspace, reapOrphans } from "./workspace.js";
import { entryDirectory, workerVersion } from "./version.js";

const MIN_REFRESH_INTERVAL_MS = 30_000;
const LIMIT_HOLD_MAX_MS = 60 * 60_000;

// Every ambient thing the wiring used to reach for directly. main.ts is the one place that supplies
// none of them; a test supplies whichever it needs to watch. The point of the split is that the
// joins between components are now assertable — in part A every whole-branch defect lived in a seam
// that only this file's untested predecessor ever closed.
export interface WorkerDeps {
  env: Record<string, string | undefined>;
  runner: Runner;
  hostname: () => string;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  log: (message: string) => void;
  logError: (message: string) => void;
  uid: number;
  realpath: (path: string) => string;
  stat: (path: string) => { uid: number; mode: number };
  fetchImpl: typeof fetch;
  createStore: (path: string) => Store;
  // null for "not there", so a missing manifest is not confused with an unreadable one
  readFile: (path: string) => string | null;
  execPath: string;
  // The release this worker was built from, as stamped into the package.json it ships with
  version: string;
  isExecutable: (path: string) => boolean;
  runPreflight: (deps: PreflightDeps) => Promise<PreflightReport>;
  // childEnv() copies PATH from this process, so repairing the worker's own is what reaches every
  // child — and, through `claude -p`, every grandchild. Named as a dependency rather than done by
  // assignment because that coupling is the whole point of the check.
  setPath: (value: string) => void;
  createApi: (bootstrap: Bootstrap) => ApiClient;
  createTelemetry: () => Telemetry;
  startHeartbeat: typeof startHeartbeat;
  connectControl: (deps: ControlDeps) => { close(): void };
  startLocalServer: (deps: LocalServerDeps) => LocalServer;
}

export interface WorkerRuntime {
  run(): Promise<void>;
  shutdown(): void;
}

// The workspace freshens its base with the same pinned credential delivery pushes with, composed
// here rather than in workspace.ts: that module resolves task keys into filesystem paths and must
// not also learn what an operator's GitHub identity is.
function remoteFetchEnv(githubToken: string, ghPath: string): () => NodeJS.ProcessEnv {
  return () => ({
    ...hardenedGitConfig(ghPath),
    ...(githubToken ? { GH_TOKEN: githubToken, GITHUB_TOKEN: githubToken } : {}),
  });
}

function fileStore(path: string): Store {
  return {
    read: () => (existsSync(path) ? readFileSync(path, "utf8") : ""),
    write: (text) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, { mode: 0o600 });
    },
  };
}

function readFileOrNull(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

export function defaultWorkerDeps(): WorkerDeps {
  return {
    env: process.env,
    runner: createRunner(),
    hostname,
    sleep: abortableSleep,
    log: (message) => console.log(message),
    logError: (message) => console.error(message),
    uid: process.getuid ? process.getuid() : 0,
    realpath: realpathSync,
    stat: (path) => {
      const info = statSync(path);
      return { uid: info.uid, mode: info.mode };
    },
    fetchImpl: (...args) => fetch(...args),
    createStore: fileStore,
    readFile: readFileOrNull,
    execPath: process.execPath,
    version: workerVersion(readFileOrNull, entryDirectory()),
    isExecutable: (path) => {
      try {
        accessSync(path, constants.X_OK);
        return true;
      } catch {
        return false;
      }
    },
    runPreflight,
    setPath: (value) => {
      process.env.PATH = value;
    },
    createApi: (bootstrap) => createApiClient(bootstrap),
    createTelemetry,
    startHeartbeat,
    connectControl,
    startLocalServer,
  };
}

export function createWorker(overrides: Partial<WorkerDeps> = {}): WorkerRuntime {
  const deps: WorkerDeps = { ...defaultWorkerDeps(), ...overrides };
  const bootstrap = loadBootstrap(deps.env);
  const api = deps.createApi(bootstrap);

  const identityStore = deps.createStore(join(bootstrap.stateDir, "worker.json"));
  const outbox = createOutbox(deps.createStore(join(bootstrap.stateDir, "outbox.jsonl")));
  // On disk for the outbox's reason: a pull request GitHub merges overnight is reported by the
  // process running in the morning, whichever one that is (BP-1128).
  const queuedMerges = createQueuedMerges(deps.createStore(join(bootstrap.stateDir, "queued-merges.json")), deps.logError);
  // In the state directory because nothing a run may write reaches it: what is listed here is what a
  // later run may replace on a remote (BP-1292).
  const pushedTo = createPushedCommits(deps.createStore(join(bootstrap.stateDir, "pushed-commits.json")), deps.logError);
  const pushedCommitsOf = (remote: string | undefined, by?: ClaimedTask) => (remote ? pushedTo(repositoryOf(remote) ?? remote, by && wasSentBack(by)) : undefined);
  const followed = createFollowedPullRequests(deps.createStore(join(bootstrap.stateDir, "followed-pull-requests.json")), deps.logError);
  const keptWorks = createKeptWorks(deps.createStore(join(bootstrap.stateDir, "kept-work.json")), deps.logError);
  // Beside the outbox and for the same reason: what a refused change is waiting on has to outlive
  // the process. This one is on disk rather than in memory because the reaper reads it on a pass
  // that may be the first thing a restarted worker does.
  const markers = createMarkerStore(bootstrap.stateDir);
  // What the server last said is waiting on this machine, with when it said it — a marker written
  // since is not yet in the list, and must not be mistaken for one nothing answers to.
  let decisions: ServerDecision[] = [];
  let decisionsAsOf = 0;
  let waiting: WaitingTask[] = [];
  // Outlives the run, unlike the reporter it is handed to — see ReleaseMemory. Same lesson as the
  // once-per-binding log below: a machine parked next to a repository it cannot resolve a base in
  // would otherwise write the same board comment, and fire the same notification, every poll.
  const releaseComments: ReleaseMemory = new Map();
  // Outlives the run for the same reason. In memory, because a restart costing one more failed task
  // and no attempt is also the way out for a fix that lands in the repository.
  const settingsHolds = createSettingsHolds(deps.logError);
  let settingsFaultReason = "";
  let redBase: { reason: string; base: BaseHold } | null = null;
  const baseTests = createBaseTests(deps.logError, () => Date.now(), {
    green: settingsHolds.basePassed,
    passedWithChange: (remote, commands) => baseWatch.askSoon(remote, commands),
  });
  const readAllowlist = createAllowlistReader(bootstrap.stateDir);

  // Everything below is worker-wide policy and the assignment list, both server-controlled and
  // both revisable without a restart — see refreshServerState(). Bound repositories are re-derived
  // from the assignment list every refresh; reapedProjects makes sure a live worktree is force-
  // removed at most once per project, the first time this process starts working with it.
  let policy: EffectiveConfig = DEFAULT_POLICY;
  let assignments: Assignment[] = [];
  let inventory: RepoInventory[] = [];
  // Projects this machine could serve but has no checkout of. Read only by the socket, so the app
  // can offer them; nothing in the claim loop iterates this.
  let offers: ProjectOffer[] = [];
  // Every project the owner can reach, with what the operator picked. The app reconciles against
  // this: clone what is wanted and missing, remove what is present and no longer wanted.
  let catalogue: ProjectCatalogueEntry[] = [];
  // Why the inventory could not be read, surfaced on the heartbeat so a broken repos.json shows up
  // in the console instead of looking like a machine that simply has nothing.
  let inventoryError = "";
  // The path, worktree root and remote are the PRIMARY repository's, which is what every single-
  // repository path reads. `repositories` is every checkout of the project, the primary first: one for
  // a project that lists one repository, several for one that lists several.
  let bound = new Map<
    string,
    {
      path: string;
      worktreeRoot: string;
      config: EffectiveConfig;
      remote: string;
      key: string;
      name: string;
      repositories: BoundRepository[];
    }
  >();
  const reapedProjects = new Set<string>();

  // What this machine can actually do, established at startup, with only claude's row asked again
  // later. Null until then, and reported as undefined while it is, so a worker mid-startup never
  // claims to be broken.
  let preflight: PreflightReport | null = null;
  let preflightFailed = false;
  let preflightError = "";
  let leftovers = "";
  let probedSandboxRow: PreflightCheck | undefined;
  let sessionHold: { until: number; row: PreflightCheck; account: string } | null = null;
  let codexHold: { until: number; login: number; reason: string } | null = null;
  let lostCodexAskedAt: number | null = null;

  function showLeftovers(): void {
    if (!preflight) return;
    const report = preflight;
    probedSandboxRow ??= report.checks.find((check) => check.name === SANDBOX_CHECK);
    report.checks = report.checks.map((check) =>
      check.name !== SANDBOX_CHECK
        ? check
        : leftovers
          ? { ...check, ok: false, warn: false, detail: leftovers }
          : (probedSandboxRow ?? check)
    );
    report.ok = report.checks.every((check) => check.ok);
  }

  // Once per poll while it is blocking claims: a startup reap that failed for a transient reason,
  // such as a slow first run of the helper, should not need a restart to clear
  async function retryLeftovers(): Promise<void> {
    if (!leftovers) return;
    leftovers = (await deps.runner.reapLeftovers?.(bootstrap.stateDir)) ?? "";
    if (!leftovers) deps.log("what an earlier run of this worker left behind is gone; claiming again");
    showLeftovers();
  }
  // The gates' own requirements, which only exist relative to a bound repository, so they are
  // recomputed on every rebind rather than once at startup
  let repoChecks: PreflightCheck[] = [];
  // Projects whose bound checkout already fails the gates' checks, with the reason. The machine knows
  // this before a task is claimed — the checks run at every rebind — and spending an agent's run to
  // rediscover it at the build gate is the cost this map exists to stop (BP-379). Only an agent with
  // a build or test gate runs anything there, so the claim steps over those and no other (BP-1164).
  const unusable = new Map<string, string>();
  // What was last said about each unusable project. Survives rebind, unlike `unusable`, because
  // that map is rebuilt from scratch every refresh and cannot remember what has already been
  // reported. An entry is dropped once the project binds cleanly, so a reason that comes back is
  // said again.
  const reportedUnusable = new Map<string, string>();
  // Boards whose claim answer did not say they stepped over the gates: older than BP-1164, they hand
  // out an agent with a build or test gate regardless, so such a project is not claimed from at all,
  // as before, until this worker restarts
  const boardsIgnoringGates = new Set<string>();
  const COMMAND_GATE_AGENTS = "Every agent with a build or test gate";
  const COMMAND_GATES_LIFT = "It lifts once the checkout is fixed, without a restart; the project's other tasks are still taken.";
  // What was last said about a broken repos.json — said once per reason rather than once per
  // refresh, the same shape as reportedUnusable above (BP-688).
  let lastInventoryError = "";
  /**
   * Projects this machine has stopped offering because their checkout itself is the problem — a
   * git config carrying a key git runs on checkout, found by the run that refused to make one
   * (BP-504).
   *
   * Deliberately not cleared on rebind, unlike `unusable` above. That map is recomputed from a
   * static check and may legitimately change; this one records that something planted an
   * executable key in a checkout this machine binds, and a re-scan reading clean thirty seconds
   * later is exactly what re-planting produces. Refusing each attempt without this is the old
   * requeue-against-an-unchanged-clone with the charge taken off: the loop claims again on the
   * next pass, for ever. An operator removes the key and restarts the worker.
   */
  // Keyed on the CHECKOUT, not the project: `rebind` resolves a project's repository by remote, so
  // several projects can share one path — and the poison is in that path's config, not in any
  // project. Keyed per project, each sibling paid its own claim, its own refusal and its own
  // window against a clone the machine already knew was poisoned.
  const quarantined = new Map<string, string>();

  const checkoutOf = (projectId: string): string =>
    bound.get(projectId)?.path ?? `project:${projectId}`;

  // Every checkout the project runs in: one, or one per repository it lists. A poisoned one stops the
  // whole project, since a run needs all of them.
  const checkoutsOf = (projectId: string): string[] =>
    bound.get(projectId)?.repositories.map((r) => r.path) ?? [`project:${projectId}`];

  const REMOVE_THE_KEY = "Remove the key";

  const quarantineReasonFor = (projectId: string): string | undefined =>
    checkoutsOf(projectId)
      .map((checkout) => quarantined.get(checkout))
      .find((reason) => reason !== undefined);

  // `checkout` names the one that is poisoned when the caller knows it; without it the primary's is,
  // which is the only checkout a single-repository project has.
  function quarantineProject(
    projectId: string,
    reason: string,
    repair = REMOVE_THE_KEY,
    checkout: string = checkoutOf(projectId)
  ): void {
    if (quarantined.has(checkout)) return;
    // Stored as the sentence, not as the bare finding. This map answers the cockpit's `blocked`
    // field as well as the preflight check, and next to the gates' detail sentences and the
    // board's own refusal a bare `filter.z.smudge (local)` says neither that the machine stopped
    // on purpose nor what to do about it.
    //
    // The repair is the caller's because the finding is: "remove the key" is the answer for a key
    // somebody planted and the wrong one for a config that names no identity at all, where there is
    // nothing to remove and something to set (BP-516 review).
    const instruction = `${repair}, then restart this worker.`;
    quarantined.set(checkout, `${checkout}: its git config ${reason}. ${instruction}`);
    deps.logError(
      `quarantining ${checkout}: its git config ${reason}. Nothing on this machine will claim for ` +
        `any project on that checkout again. ${instruction}`
    );
  }

  // A failing check per quarantined checkout, composed where preflight is asked rather than at
  // rebind: a quarantine happens mid-pass, and the report is the only place a person looking at
  // Settings → Workers can learn that this machine has stopped serving a project on purpose.
  // Without it the console reads `ready`, the menubar reads idle, and the sole account of it is a
  // line on the worker's own stderr.
  const quarantineChecks = (): PreflightCheck[] =>
    [...quarantined.entries()].map(([checkout, detail]) => ({
      name: "checkout quarantined",
      ok: false,
      detail,
    }));

  // Passed, since the machine still claims every other agent's tasks, but in amber: otherwise it reads
  // as idle while that agent's approved tasks wait, to whoever did not see the one task's comment
  const heldChecks = (): PreflightCheck[] =>
    [...bound.entries()].flatMap(([projectId, repo]) =>
      standingHolds(projectId).map((hold) => ({
        name: "agent held",
        ok: true,
        warn: true,
        detail: describeHold(repo.key || projectId, hold),
      }))
    );

  // `index` picks which of the project's checkouts the config is about; the primary by default, which
  // is the only one a single-repository project has.
  function configFor(projectId: string, index = 0): WorkerConfig | null {
    const identity = loadIdentity(identityStore);
    const repo = bound.get(projectId);
    const checkout = repo?.repositories[index];
    if (!identity || !repo || !checkout) return null;
    return {
      apiBaseUrl: bootstrap.apiBaseUrl,
      apiToken: bootstrap.apiToken,
      stateDir: bootstrap.stateDir,
      repoPath: checkout.path,
      worktreeRoot: checkout.worktreeRoot,
      workerId: identity.workerId,
      baseBranch: repo.config.baseBranch,
      pollIntervalMs: repo.config.pollIntervalMs,
      taskTimeoutMs: repo.config.taskTimeoutMs,
      runCeilingMs: repo.config.runCeilingMs,
      maxDiffLines: repo.config.maxDiffLines,
      maxDiffFiles: repo.config.maxDiffFiles,
      model: repo.config.model,
      fallbackModel: repo.config.fallbackModel,
      reviewModel: repo.config.reviewModel,
      ...gateCommandsOf(repo.config),
    };
  }

  // Resolving the binaries is only half of it. childEnv() copies PATH from this process, and a
  // worker started by launchd — or by an app launched from Finder — has one with no Homebrew and no
  // nvm on it. So the resolved directories go onto the worker's own PATH, which is what every child
  // and, through `claude -p`, every grandchild then inherits. Without this the check passes and
  // every task still fails.
  async function establishPreflight(): Promise<void> {
    const retrying = preflightFailed;
    try {
      preflight = await deps.runPreflight({
        runner: deps.runner,
        env: deps.env,
        execPath: deps.execPath,
        isExecutable: deps.isExecutable,
        pinnedGithubAccount: pinnedAccount(deps.readFile, bootstrap.stateDir),
        configuredCommitIdentity: configuredCommitIdentity(deps.readFile, bootstrap.stateDir),
      });
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).trim() || "no reason given";
      if (!preflightFailed || reason !== preflightError) deps.logError(`preflight could not run: ${reason}`);
      preflightFailed = true;
      preflightError = reason;
      return;
    }
    preflightFailed = false;
    preflightError = "";
    if (retrying) deps.log("preflight ran this time; its report replaces the failure");

    const repaired = pathWithTools(preflight.paths, deps.env.PATH ?? "");
    if (repaired !== deps.env.PATH) {
      deps.setPath(repaired);
      deps.log("PATH extended with the directories the required tools were found in");
    }

    showLeftovers();

    reportRunnableAgents(preflight);
    // A Codex run home carries the login; one a killed worker left behind goes before the next run
    sweepRunHomes(undefined, deps.logError);
    sweepPictures(undefined, deps.logError);
    sweepSkillCopies(undefined, deps.logError);

    for (const check of preflight.checks) {
      if (!check.ok) deps.logError(`preflight: ${check.name}: ${check.detail}`);
    }
  }

  // What this machine can run, said to the server on every request from here on
  function reportRunnableAgents(report: PreflightReport): void {
    const found = report.paths;
    reportAgents(report.agents ?? [], (agent) =>
      // Asked on every request: signing out of Codex, or removing it, takes it back at once
      agent !== "codex" || codexReady(found.codex)
    );
  }

  function codexReady(path: string | undefined): boolean {
    return codexUsable(path, codexSourceHome(deps.env)) && !codexHeld();
  }

  // A new login lifts it at once; otherwise one run is let through when the time is up
  function codexHoldIsOver(): boolean {
    return !codexHold || Date.now() >= codexHold.until || codexLoginStamp(codexSourceHome(deps.env)) !== codexHold.login;
  }

  // This one stands until the CLI was asked again, which needs no run to find out
  function codexHeldForNotStarting(): boolean {
    return !!codexHold && saysCannotStart("codex", codexHold.reason);
  }

  function codexHeld(): string {
    return codexHold && (codexHeldForNotStarting() || !codexHoldIsOver()) ? codexHold.reason : "";
  }

  async function askWhetherCodexStarts(): Promise<void> {
    if (!codexHeldForNotStarting() || !codexHoldIsOver()) return;
    const path = preflight?.paths.codex;
    const start = path ? await startConfined(codexAgent(path), deps.runner) : undefined;
    if (start && !start.started) return holdCodex(start.reason, codexLoginStamp(codexSourceHome(deps.env)));
    codexHold = null;
    deps.log("the hold on codex is up");
  }

  function holdCodex(reason: string, login: number): void {
    codexHold = { until: Date.now() + SESSION_HOLD_MS, login, reason };
    deps.logError(`taking no task that runs on Codex for up to ${SESSION_HOLD_MS / 60_000} minutes: ${reason}`);
  }

  function codexRunnable(): boolean {
    return !!preflight?.agents.includes("codex") && codexReady(preflight.paths.codex);
  }

  function claudeRow(): PreflightCheck | undefined {
    return preflight?.checks.find((check) => check.name === "claude");
  }

  function claudeSignedOut(): boolean {
    return claudeRow()?.detail === CLAUDE_SIGNED_OUT;
  }

  function claudeDown(): boolean {
    return claudeSignedOut() || claudeCannotStart(preflight);
  }

  // A new version of the CLI can end it, so it is asked again on every poll, like a signed-out one
  function stopClaimsForClaudeStart(reason: string): void {
    if (!preflight) return;
    preflight = markClaudeCannotStart(preflight, reason);
    reportRunnableAgents(preflight);
    deps.logError(`taking no task that runs on Claude Code: ${reason}`);
  }

  // Once per poll while claude says it is signed out or does not start, and after a run found it so, which
  // is how a session that ended under a running worker first shows: `claude auth login` needs no restart
  async function askClaudeAgain(): Promise<void> {
    if (!preflight) return;
    const wasSignedOut = claudeSignedOut();
    const wasNotStarting = claudeCannotStart(preflight);
    try {
      preflight = await refreshClaudeSession({ runner: deps.runner, env: deps.env }, preflight);
    } catch (error) {
      deps.logError(`could not ask claude whether it is signed in: ${String(error)}`);
      return;
    }
    reportRunnableAgents(preflight);
    if (wasSignedOut && !claudeDown()) deps.log("claude is signed in again");
    if (wasNotStarting && !claudeDown()) deps.log("claude starts inside the sandbox again");
  }

  // `auth status` reads the stored token and never asks the server, so an expired or revoked one reads
  // as signed in while every run is refused. Only a run can tell, so one is let through per hold, and
  // the row goes back to what it was first: a CLI that cannot answer must not keep a machine held.
  async function holdClaimsForSession(): Promise<void> {
    await askClaudeAgain();
    const row = claudeRow();
    if (!preflight || !row || claudeDown()) return;
    sessionHold = { until: Date.now() + SESSION_HOLD_MS, row, account: preflight.account };
    preflight = markClaudeLoginRefused(preflight);
    reportRunnableAgents(preflight);
  }

  // Never for longer than LIMIT_HOLD_MAX_MS, however far off the reset is: somebody may add credits or
  // sign in to another account, and a run that meets the limit again costs nothing
  function holdClaudeForLimit(resetsAt: number | undefined): void {
    const row = claudeRow();
    if (!preflight || !row || sessionHold) return;
    const untilReset = (resetsAt ?? 0) * 1000 - Date.now();
    const lasts = untilReset > 0 ? Math.min(untilReset, LIMIT_HOLD_MAX_MS) : SESSION_HOLD_MS;
    sessionHold = { until: Date.now() + lasts, row, account: preflight.account };
    preflight = markClaudeLimitReached(preflight, Math.ceil(lasts / 60_000));
    reportRunnableAgents(preflight);
    deps.logError(`taking no task that runs on Claude Code: ${claudeRow()?.detail}`);
  }

  // Once per poll while claude cannot run and Codex is not usable either, so that `codex login`, like
  // `claude auth login`, needs no restart. While claude runs, only a Codex that an earlier ask lost is
  // asked, and seldom: it may have been removed on purpose
  async function askCodexAgain(): Promise<void> {
    if (!preflight || codexRunnable()) return;
    if (!claudeUnusable() && (lostCodexAskedAt === null || Date.now() < lostCodexAskedAt + SESSION_HOLD_MS)) return;
    // A refresh forgets where a Codex that does not start is, and the end of its hold has to ask it. One
    // that is no longer there has to be looked for
    if (codexHeldForNotStarting() && existsSync(preflight.paths.codex ?? "")) return;
    if (lostCodexAskedAt !== null || preflight.agents.includes("codex")) lostCodexAskedAt = Date.now();
    try {
      preflight = await refreshCodexSession({ runner: deps.runner, env: deps.env, isExecutable: deps.isExecutable }, preflight);
    } catch (error) {
      deps.logError(`could not ask codex whether it is signed in: ${String(error)}`);
      return;
    }
    if (preflight.agents.includes("codex")) lostCodexAskedAt = null;
    reportRunnableAgents(preflight);
    // An npm-installed codex is `env node`, so a directory found only now goes on the PATH as at boot
    const repaired = pathWithTools(preflight.paths, deps.env.PATH ?? "");
    if (repaired !== deps.env.PATH) deps.setPath(repaired);
    if (codexRunnable()) deps.log("codex is signed in: taking the tasks that run on Codex");
  }

  async function retryClaudeSession(): Promise<void> {
    if (sessionHold) {
      if (Date.now() < sessionHold.until || !preflight) return;
      preflight = withClaudeSession(preflight, sessionHold.row, sessionHold.account);
      reportRunnableAgents(preflight);
      sessionHold = null;
      deps.log("the hold on claude is up");
      await askClaudeAgain();
    } else if (claudeDown()) {
      await askClaudeAgain();
    }
  }

  // Once per poll while preflight could not run, like retryLeftovers: the machine claims nothing
  // until it has, and a transient failure should not need a restart to clear (BP-793)
  async function retryPreflight(): Promise<void> {
    if (!preflightFailed) return;
    await establishPreflight();
    // The inventory read before this had no git to scan with
    if (!preflightFailed) lastRefresh = 0;
  }

  // What a project's gates need of this machine depends on which gates they are: npm and the
  // checkout's own npm scripts, or the programs its commands start
  function gateChecks(config: EffectiveConfig, repoPath: string, gateNode: GateNode | null): PreflightCheck[] {
    const commands = gateCommandsOf(config);
    if (usesOwnCommands(commands)) return checkGateCommands(commands, childEnv().PATH ?? "");
    return [
      ...(preflight && !isAbsolute(preflight.paths.npm ?? "") ? [npmMissingForProject(repoPath)] : []),
      ...checkRepo(deps.readFile, repoPath, gateNode, commands.workingDirectory),
    ];
  }

  // Where every spawn of a preflight-resolved tool reads its path from (BP-641, BP-733). `establishPreflight` runs
  // at the top of `run()`, and again from drain only until it first succeeds, and sets the outer `preflight` this reads — a live read of that variable
  // rather than a value snapshotted into a second one, so every caller shares the one place the
  // resolution lives instead of each being handed its own copy (BP-641). Empty before that first
  // preflight completes, or if the tool was never found; every reader downstream refuses on empty
  // rather than falling back to the bare name on PATH.
  function resolvedToolPath(tool: ResolvedTool): string {
    return preflight?.paths[tool] ?? "";
  }

  function resolvedGitPath(): string {
    return resolvedToolPath("git");
  }

  // A failure keeps the previous inventory rather than reporting an empty one: the server would
  // otherwise overwrite what it knows, and this machine would silently stop being offered anything.
  async function refreshInventory(): Promise<void> {
    let result;
    try {
      result = await repoInventory({ runner: deps.runner, gitPath: resolvedGitPath(), readAllowlist });
    } catch (error) {
      result = { ok: false as const, reason: `could not read repos.json: ${String(error)}` };
    }
    if (result.ok) {
      inventory = result.repos;
      inventoryError = "";
      lastInventoryError = "";
      return;
    }
    // Said once per reason rather than once per refresh: a repos.json that stays broken (a
    // permissions problem, say) would otherwise write the same line every ~30s forever (BP-688).
    if (result.reason !== lastInventoryError) {
      deps.logError(result.reason);
      lastInventoryError = result.reason;
    }
    inventoryError = result.reason;
  }

  // A refusal here must not crash the worker or touch any other assignment: it is recorded and
  // surfaced on the next heartbeat as bindingError, and that one project is simply left unbound —
  // absent from bound, so the loop never attempts to claim from it.
  async function rebind(): Promise<void> {
    const identity = loadIdentity(identityStore);
    const nextBound = new Map<
      string,
      {
        path: string;
        worktreeRoot: string;
        config: EffectiveConfig;
        remote: string;
        key: string;
        name: string;
        repositories: BoundRepository[];
      }
    >();
    const errors: string[] = [];

    if (identity) {
      for (const assignment of assignments) {
        // Every repository of the project, or none of them: see bindAssignment.
        const result = await bindAssignment(assignment, inventory, (path) =>
          bindRepository(
            {
              runner: deps.runner,
              gitPath: resolvedGitPath(),
              readAllowlist,
              realpath: deps.realpath,
              stat: deps.stat,
              uid: deps.uid,
              workerId: identity.workerId,
            },
            path
          )
        );
        if (result.ok) {
          const [primary] = result.repositories;
          // Each project resolves its own policy against this worker's defaults, so two projects on
          // one machine can want different models, limits and merge behaviour.
          nextBound.set(assignment.project, {
            path: primary.path,
            worktreeRoot: primary.worktreeRoot,
            config: applyPolicy(policy, assignment.policy),
            remote: assignment.remote,
            key: assignment.key ?? "",
            name: assignment.name ?? "",
            repositories: result.repositories,
          });
        } else {
          errors.push(`${assignment.project}: ${result.reason}`);
        }
      }
    }

    bound = nextBound;
    // Kept per project as well as flat: the flat list is what the fleet console renders, and the
    // per-project one is what decides which gates a claim on that project steps over.
    unusable.clear();
    const gatesRefused: GatesRefused[] = [];
    const gateNode = await resolveGateNode(deps);
    repoChecks = [...bound.entries()].flatMap(([projectId, project]) => {
      const several = project.repositories.length > 1;
      const checked = project.repositories.map((repository) => ({
        repository,
        checks: gateChecks(project.config, repository.path, gateNode),
      }));
      // One failing checkout keeps the gates off the project, since a run needs every one of them;
      // the reason names the repository once there is more than one to tell apart.
      const failing = checked.flatMap(({ repository, checks }) =>
        checks
          .filter((check) => !check.ok)
          .map((check) => (several ? `${repository.remote}: ${check.detail}` : check.detail))
      );
      if (failing.length) unusable.set(projectId, failing.join("; "));
      const workingDirectory = gateCommandsOf(project.config).workingDirectory;
      const said = checked.flatMap(({ repository, checks }) => {
        const failed = checks.filter((check) => !check.ok);
        if (!failed.length) return [];
        const reason = commandGatesReason(basename(repository.path), repository.path, failed, workingDirectory);
        return [several ? `${repository.remote}: ${reason}` : reason];
      });
      if (said.length) gatesRefused.push({ project: projectId, reason: said.join("; ") });
      return checked.flatMap(({ repository, checks }) => {
        const failed = checks.filter((check) => !check.ok);
        if (!failed.length) return checks;
        const label = basename(repository.path);
        return [...checks.filter((check) => check.ok), commandGatesRow(label, repository.path, failed, workingDirectory)];
      });
    });
    heartbeat.reportGatesRefused(gatesRefused);

    // Said once per reason rather than once per poll: a machine sitting next to a repository the
    // gates will refuse would otherwise write the same line every thirty seconds forever.
    for (const [projectId, reason] of unusable) {
      if (reportedUnusable.get(projectId) === reason) continue;
      reportedUnusable.set(projectId, reason);
      deps.logError(
        `not claiming tasks with a build or test gate for project ${projectId}: its checkout cannot pass them (${reason})`
      );
    }
    for (const projectId of [...reportedUnusable.keys()]) {
      if (!unusable.has(projectId)) reportedUnusable.delete(projectId);
    }
    heartbeat.reportBindingError([inventoryError, ...errors].filter(Boolean).join("; "));

    for (const [projectId, project] of bound.entries()) {
      // One per checkout: each repository of a project keeps its own worktree root
      for (const [index, repository] of project.repositories.entries()) {
        const reapKey = `${projectId}#${index}`;
        if (reapedProjects.has(reapKey)) continue;
        reapedProjects.add(reapKey);
        const taskConfig = configFor(projectId, index);
        if (!taskConfig) continue;
        // reapOrphans only lists and destroys — it never calls create() — so the fetch parameters
        // stay absent here, same as Ruling 2 intends for any caller that has no use for them.
        const reaped = await reapOrphans(
          createWorkspace(taskConfig, deps.runner, resolvedGitPath()),
          taskConfig.worktreeRoot,
          // The one exception: a worktree somebody is being asked about. Keyed on the root rather
          // than on the project, because rebind resolves several projects onto one checkout.
          heldTaskKeys(markers, taskConfig.worktreeRoot)
        ).catch(() => 0);
        if (reaped > 0) {
          deps.log(
            `reaped ${reaped} worktree(s) left by an earlier run for project ${projectId}${
              project.repositories.length > 1 ? ` (${repository.remote})` : ""
            }`
          );
        }
      }
    }
  }

  // The single source of current policy and assignments, whether this run just registered, is
  // reusing a stored identity from a previous run (Task 5's GET, since no register() response
  // exists to read this from in that case), or is picking up a change made after startup.
  let lastRefresh = 0;
  // What was last said about a server this worker could not reach — said once per reason rather
  // than once per refresh, the same shape as reportedUnusable above (BP-688).
  let lastPolicyRefreshError = "";
  async function refreshServerState(): Promise<void> {
    if (Date.now() - lastRefresh < MIN_REFRESH_INTERVAL_MS) return;
    lastRefresh = Date.now();

    const identity = loadIdentity(identityStore);
    if (!identity) return;

    await refreshPolicy(identity);
    // Whatever the server answered: repos.json is this machine's, and a refused or failed GET must
    // not freeze what the next heartbeat reports (BP-776).
    await refreshInventory();
    await rebind();
  }

  async function refreshPolicy(identity: { workerId: string; credential: string }): Promise<void> {
    try {
      const response = await deps.fetchImpl(`${bootstrap.apiBaseUrl}/api/workers/${identity.workerId}`, {
        headers: {
          Authorization: `Bearer ${identity.credential}`,
          "X-Worker-Id": identity.workerId,
          "X-CP-Protocol": String(PROTOCOL_VERSION),
          ...capabilityHeaders(),
        },
      });
      // A locked or disabled machine is refused here with 403, and the previous list must not
      // survive that: `drain()` runs while paused, so a stale `accepted` would go on being pushed
      // every poll with the kill switch on — the badge true and the machine still working.
      if (!response.ok) {
        decisions = [];
        decisionsAsOf = 0;
        // The server answered, so it is reachable — a 403 is not the "could not refresh worker
        // policy" condition the dedupe above guards, and leaving it set would silence a genuine
        // reconnection failure that happens to produce the same message after this clears (BP-688).
        lastPolicyRefreshError = "";
        return;
      }
      const body = (await response.json()) as {
        policy?: unknown;
        assignments?: unknown;
        offers?: unknown;
        catalogue?: unknown;
        decisions?: unknown;
      };
      policy = applyPolicy(policy, body.policy);
      assignments = parseAssignments(body.assignments);
      offers = parseOffers(body.offers);
      catalogue = parseCatalogue(body.catalogue);
      decisions = parseDecisions(body.decisions);
      decisionsAsOf = Date.now();
      lastPolicyRefreshError = "";
    } catch (error) {
      // Said once per reason rather than once per refresh: a server that stays unreachable would
      // otherwise write the same line every ~30s forever (BP-688).
      const reason = `could not refresh worker policy: ${String(error)}`;
      if (reason !== lastPolicyRefreshError) {
        deps.logError(reason);
        lastPolicyRefreshError = reason;
      }
    }
  }

  const runs = createRunGuard();
  let shuttingDown = false;
  const stops = createRunStops({ runs, settleLost: settleLostRun, log: deps.logError });

  // Nothing here can say where its work is. Waits for what is left in the outbox about the task, which
  // may be this very run's own ending
  async function settleLostRun(stop: RunStop, unanswered: boolean): Promise<void> {
    if (outbox.pending(stop.taskId) > 0) return;
    await api.release(stop.projectId, stop.taskId, { stoppedRun: stop.runId });
    const why = unanswered
      ? "The answer that gave this worker the run never reached it, so it had done nothing."
      : "This worker had restarted since the run began, so the run had already ended; what it had not pushed is lost.";
    const body = `The run was stopped by ${stop.by}. ${why}`;
    await api.comment(stop.projectId, stop.taskId, body).catch(() =>
      outbox.add({ kind: "comment", projectId: stop.projectId, taskId: stop.taskId, body })
    );
  }

  // One bus, two sinks, and this is the only place either is attached. The socket subscribes to the
  // whole bounded Progress; the server gets the phase alone, since PhaseEvent has nowhere to put
  // anything else. Both read what the run emits — nothing here reads the run's output itself.
  const telemetry = deps.createTelemetry();

  // Which task the updates on the bus belong to. The server authorizes an event against the run
  // recorded on the task, so a phase emitted once the run is over — a late stdout chunk, a sink
  // still draining — is a write against a task this worker no longer holds. Refused here rather
  // than relying on the server to notice.
  let currentRun: { taskId: string; runId: string } | null = null;

  // An outcome is durable and already has a route: reporter.ts writes it to the board through the
  // outbox, which survives a restart. This feed is the volatile one and carries phases only.
  const isPhase = (update: TelemetryUpdate): update is Progress =>
    !isQuota(update) && !isOutcome(update);

  // The run this worker has already been told it lost. The phases still in flight while that run
  // unwinds would otherwise re-abort it and repeat the message once each.
  let lostRun: { taskId: string; runId: string } | null = null;

  const postPhase = dropWhenBusy(async (update: TelemetryUpdate) => {
    const run = currentRun;
    if (!run || !isPhase(update)) return;

    const { applied, stops: asked } = await api.postEvent({
      taskId: run.taskId,
      runId: run.runId,
      phase: update.phase,
    });
    for (const stop of asked ?? []) stops.ask(stop);
    if (applied) return;

    // applied:false is the server having written nothing, and recordTaskPhase writes nothing for
    // two reasons: the run no longer holds the task — someone moved it with force, which is what
    // this reacts to — or the event was overtaken by one carrying a higher seq. Only the first can
    // reach a run of this worker's that is still live: api.ts stamps seq from a counter that only
    // ever rises, dropWhenBusy keeps a single post in flight so two of ours never race, and the
    // claim unsets phaseSeq, so nothing this run sends can land behind something newer. The
    // refusal a healthy worker really does produce is the post that settles after its own run has
    // ended — told apart by identity here, since by then the run in flight is different work and
    // aborting would kill it.
    if (currentRun !== run || lostRun === run) return;
    lostRun = run;
    deps.logError(
      `task ${run.taskId}: the server no longer has run ${run.runId} holding it; stopping the run`
    );
    runs.abort();
  });

  const journals = createJournals((batch, signal) => api.postJournal(batch, signal));

  telemetry.subscribe((update) => {
    // Filtered before dropWhenBusy, not inside it: an update with nowhere to go must not spend the
    // single in-flight slot that the next real phase needs.
    if (!isPhase(update) || !currentRun) return;
    postPhase(update);
  });

  // Read per run, not captured at startup: an operator who picks a different account in the app
  // gets it on the next task rather than on the next launch, the same way policy changes land.
  // Empty leaves gh to resolve its own identity, which is what every machine did before BP-373.
  async function githubIdentityToken(): Promise<string> {
    const account = pinnedAccount(deps.readFile, bootstrap.stateDir);
    if (!account) return "";

    const ghPath = resolvedToolPath("gh");
    const token = await resolveGhToken(deps.runner, ghPath, account, childEnv([], deps.env));
    if (!token) {
      // Loud, and then out of the way: falling back to gh's active account is what happens next,
      // and a run that pushes as the wrong name is the thing this message has to make findable.
      deps.logError(
        `could not resolve a token for the pinned GitHub account ${account}; delivery falls back to whichever account gh has active`
      );
    }
    return token;
  }

  // Read per run like the token: github.json's own name and address first, then the pinned
  // account's noreply address. Neither touches the checkout's config (BP-779).
  async function pinnedCommitIdentity(githubToken: string): Promise<CommitIdentity | undefined> {
    const configured = configuredCommitIdentity(deps.readFile, bootstrap.stateDir);
    if (configured) return configured;
    const account = pinnedAccount(deps.readFile, bootstrap.stateDir);
    if (!account || !githubToken) return undefined;
    const identity = await accountCommitIdentity(
      deps.runner,
      resolvedToolPath("gh"),
      githubToken,
      childEnv([], deps.env)
    );
    if (!identity) {
      deps.logError(
        `could not read the pinned GitHub account ${account}'s name from GitHub; commits fall back to this machine's git config`
      );
    }
    return identity ?? undefined;
  }

  // Refunded once per task and agent: a 401 that comes back on every run would run the task for ever
  const loginRanOutOn = new Set<string>();

  async function execute(claimed: ClaimedTask): Promise<RunDisposition> {
    const task = withKeptWork(claimed, keptWorks.of(claimed.taskId), Date.now());
    const taskConfig = configFor(task.projectId);
    if (!taskConfig) {
      // The assignment was reassigned or lost its binding between claim and here — release
      // rather than strand a task this worker can no longer act on. Not a machine fault: the next
      // task's project may still be bound fine, so the loop should keep claiming.
      await api.release(task.projectId, task.taskId).catch(() => {});
      return;
    }

    const githubToken = await githubIdentityToken();
    const commitIdentity = await pinnedCommitIdentity(githubToken);
    const gitPath = resolvedGitPath();
    const ghPath = resolvedToolPath("gh");
    const forgiveLogin = (agent: string) => {
      const key = `${agent} ${task.taskId}`;
      if (loginRanOutOn.has(key)) return false;
      loginRanOutOn.add(key);
      return true;
    };
    const claude = claudeAgent(resolvedToolPath("claude"), deps.runner, () => forgiveLogin("claude"), holdClaudeForLimit, stopClaimsForClaudeStart);
    // Empty where Codex is not installed and signed in, which is what both users below read as absent
    const codexPath = resolvedToolPath("codex") || undefined;
    const codex =
      codexPath &&
      codexAgent(codexPath, {
        sourceHome: codexSourceHome(deps.env),
        runner: deps.runner,
        logError: deps.logError,
        forgive: () => forgiveLogin("codex"),
        hold: holdCodex,
      });
    const pictures = pictureSource((held, fileId, signal) => api.picture(held, fileId, signal), { logError: deps.logError });
    const executor = createExecutor(taskConfig, deps.runner, claude, codex, pictures);
    const npmPath = resolvedToolPath("npm");
    const gateFor: PipelineDeps["gateFor"] = (entry, runner, timeoutMs, fallbacks) =>
      gateFromEntry(entry, runner, { git: gitPath, npm: npmPath, claude, codex }, timeoutMs, fallbacks, gateCommandsOf(taskConfig));
    // The same value rebind() matched this project's checkout against — the server's own record
    // of the project's repository, never re-read from repoPath/.git at execution time.
    const remoteUrl = bound.get(task.projectId)?.remote;
    const several = bound.get(task.projectId)?.repositories ?? [];

    currentRun = { taskId: task.taskId, runId: task.runId };
    let journal = NO_JOURNAL;
    // A task claimed again is this run's to report; a merge an earlier run queued must not move it
    queuedMerges.remove(task.taskId);
    waiting = waiting.filter(({ key }) => key !== task.taskKey);
    followed.remove(task.taskId);
    try {
      if (several.length > 1) {
        // One run, one worktree in each repository of the project (BP-1072). Each keeps its own
        // checkout's config, worktree root and workspace; the policy is the project's.
        const repositoriesUnder = (signal: AbortSignal) => several.map((repository, index) => {
          const repositoryConfig = configFor(task.projectId, index);
          if (!repositoryConfig) throw new Error(`no checkout is bound for repository ${index} of project ${task.projectId}`);
          const workspace = createWorkspace(
            repositoryConfig,
            stoppableFetch(deps.runner, signal),
            gitPath,
            remoteFetchEnv(githubToken, ghPath),
            repository.remote,
            commitIdentity,
            undefined,
            undefined,
            pushedCommitsOf(repository.remote, task)
          );
          return {
            id: repository.id,
            name: repository.name,
            remote: repository.remote,
            config: repositoryConfig,
            workspace,
            base: workspace,
            createDelivery: (runner: Runner, baseBranch?: string) =>
              createDelivery(runner, gitPath, ghPath, baseBranch, githubToken, pushedCommitsOf(repository.remote, task)),
          };
        });
        return await runs.under((signal) => {
          stops.started(task.runId);
          journal = journals.begin(task, signal);
          const pipeline: SeveralRepositoriesDeps = {
            config: taskConfig,
            api,
            boardColumns: (projectId) => api.boardColumns(projectId),
            createReporter: reporterFor,
            repositories: repositoriesUnder(signal),
            baseTests,
            executor,
            collectDiff: (runner, worktreePath, baseSha) => collectDiff(runner, gitPath, worktreePath, baseSha, wasSentBack(task)),
            gateFor,
            gitPath,
            recordRun: (project, record) => outbox.add({ kind: "run", projectId: project, record }),
            logError: deps.logError,
            quarantineCheckout: (projectId, index, reason, repair) =>
              quarantineProject(projectId, reason, repair, bound.get(projectId)?.repositories[index]?.path),
            runner: deps.runner,
            signal,
            telemetry,
            journal,
          };
          return runTaskInRepositories(pipeline, task);
        });
      }
      return await runs.under((signal) => {
        stops.started(task.runId);
        journal = journals.begin(task, signal);
        const workspace = createWorkspace(
          taskConfig,
          stoppableFetch(deps.runner, signal),
          gitPath,
          remoteFetchEnv(githubToken, ghPath),
          remoteUrl,
          commitIdentity,
          undefined,
          undefined,
          pushedCommitsOf(remoteUrl, task)
        );
        const pipeline: PipelineDeps = {
          config: taskConfig,
          api,
          boardColumns: (projectId) => api.boardColumns(projectId),
          createReporter: reporterFor,
          createDelivery: (runner, baseBranch) =>
            createDelivery(runner, gitPath, ghPath, baseBranch, githubToken, pushedCommitsOf(remoteUrl, task)),
          workspace,
          base: workspace,
          baseTests,
          keptWorks,
          madeHere: (branch) => pushedCommitsOf(remoteUrl)?.made(branch) ?? [],
          failedCi: (prUrl, round) => failedCiNote(createGithubCi(deps.runner, ghPath, githubToken), bootstrap.stateDir, prUrl, round),
          follow: ({ prUrl, head }) =>
            followed.add({ projectId: task.projectId, taskId: task.taskId, taskKey: task.taskKey, runId: task.runId, prUrl, head, queuedAt: new Date().toISOString() }),
          executor,
          collectDiff: (runner, worktreePath, baseSha) => collectDiff(runner, gitPath, worktreePath, baseSha, wasSentBack(task)),
          gateFor,
          gitPath,
          recordRun: (project, record) => outbox.add({ kind: "run", projectId: project, record }),
          logError: deps.logError,
          openDecision: (input) => openDecision({ markers, api, scrub: scrubPatch }, { ...input, baseBranch: taskConfig.baseBranch }),
          quarantineProject,
          runner: deps.runner,
          signal,
          telemetry,
          journal,
        };
        return runTask(pipeline, task);
      });
    } finally {
      currentRun = null;
      journal.end();
    }
  }

  function reporterFor(...[client, statusIds]: Parameters<PipelineDeps["createReporter"]>) {
    const reporter = createReporter(client, statusIds, (message) => deps.logError(message), outbox, releaseComments, queuedMerges);
    return {
      ...reporter,
      async settingsFault(task: ClaimedTask, reason: string) {
        settingsFaultReason = reason;
        await reporter.settingsFault(task, reason);
      },
      async redOnBase(...told: Parameters<typeof reporter.redOnBase>) {
        const [task, red, branch] = told;
        if (holdsAgent(red)) {
          redBase = { reason: redOnBaseDetail(red), base: { remote: red.remote, branch, sha: red.baseSha, task, entries: red.entries } };
        }
        await reporter.redOnBase(...told);
      },
    };
  }

  function oldBoardReason(projectId: string): string | null {
    if (!unusable.has(projectId) || !boardsIgnoringGates.has(projectId)) return null;
    return `its checkout cannot pass the build or test gate (${unusable.get(projectId)}), and the board does not step over agents that have one; upgrade it and restart this worker`;
  }

  function standingHolds(projectId: string) {
    const settings = gateSettingsOf(projectId);
    return settings ? settingsHolds.standing(projectId, settings) : [];
  }

  function gateSettingsOf(projectId: string) {
    const config = configFor(projectId);
    return config && { ...config, remotes: bound.get(projectId)?.repositories.map((repository) => repository.remote) ?? [] };
  }

  // Its own function, since the compiler takes what `execute` assigns to be the null before it
  function holdForRedBase(task: ClaimedTask, settings: ReturnType<typeof gateSettingsOf>): void {
    if (redBase && settings) settingsHolds.hold(task, settings, redBase.reason, redBase.base);
  }

  function repositoryOn(projectId: string, remote: string): WorkerConfig {
    const index = bound.get(projectId)?.repositories.findIndex((repository) => repository.remote === remote) ?? -1;
    const config = configFor(projectId, index);
    if (!config) throw new Error("its checkout is no longer bound");
    return config;
  }

  async function baseOf(config: WorkerConfig, remote: string): Promise<BaseAccess> {
    const env = remoteFetchEnv(await githubIdentityToken(), resolvedToolPath("gh"));
    return createWorkspace(config, deps.runner, resolvedGitPath(), env, remote);
  }

  function heldOnBase(): HeldOnBase[] {
    return [...bound.keys()]
      .filter((projectId) => !quarantineReasonFor(projectId) && !unusable.has(projectId))
      .flatMap((projectId) =>
        standingHolds(projectId).flatMap(({ base }) => {
          const config = base && configFor(projectId);
          return config ? [{ projectId, base, commands: gateCommandsOf(config) }] : [];
        })
      );
  }

  const baseWatch = createBaseWatch({
    held: heldOnBase,
    headOf: async (projectId, remote) => (await baseOf(repositoryOn(projectId, remote), remote)).baseHead(),
    runOnBase: async (projectId, { remote, branch, task, entries }, signal) => {
      const config = repositoryOn(projectId, remote);
      const commands = gateCommandsOf(config);
      const base = await baseOf(config, remote);
      const sha = await base.fetchBase();
      // A pause lets a run that has begun end, and this one has not
      if (signal.aborted || loop.paused()) return { answer: { kind: "undecided", reason: "stopped", why: "the worker was stopped or paused" } };
      const tools = { git: resolvedGitPath(), npm: resolvedToolPath("npm"), claude: resolvedToolPath("claude") };
      const fallbacks = { maxDiffLines: config.maxDiffLines, maxDiffFiles: config.maxDiffFiles, reviewModel: config.reviewModel ?? "" };
      const answer = await baseTests.runOnBase({
        task,
        base,
        baseSha: sha,
        commands,
        entries,
        gateFor: (entry, timeoutMs) => gateFromEntry(entry, deps.runner, tools, timeoutMs, fallbacks, commands),
        timeoutFor: () => gateCapFor(config),
        signal,
      });
      const said = typeof answer === "string" ? answer : `undecided, ${scrub(inFull(answer))}`;
      deps.logError(`project ${projectId}: ran the tests on ${branch} at ${sha.slice(0, 10)} again, since they hold an agent: ${said}`);
      return { sha, answer };
    },
    log: deps.logError,
  });

  // The signal covers the questions to git before the tests too, so that a stop during one reaches them
  async function lookWhetherBasesPass(): Promise<void> {
    if (shuttingDown || loop.paused() || claimBlocked()) return;
    await runs.under((signal) => baseWatch.look(signal));
  }

  async function executeHolding(task: ClaimedTask): Promise<RunDisposition> {
    // Before the run, so that the hold is on the settings the run read
    const settings = gateSettingsOf(task.projectId);
    settingsHolds.release(task);
    settingsFaultReason = "";
    redBase = null;
    const disposition = await execute(task).finally(() => stops.ended(task.runId));
    holdForRedBase(task, settings);
    if (disposition === "settings-fault" && settings) settingsHolds.hold(task, settings, settingsFaultReason);
    if (disposition === "session-fault") await holdClaimsForSession();
    return disposition;
  }

  /**
   * Everything a decision needs that only exists relative to a bound checkout. Null when the
   * project is no longer bound here, which is what a lost assignment looks like from this side.
   */
  async function decisionContext(projectId: string): Promise<DecisionContext | null> {
    const taskConfig = configFor(projectId);
    if (!taskConfig) return null;
    const githubToken = await githubIdentityToken();
    const gitPath = resolvedGitPath();
    const remote = bound.get(projectId)?.remote;
    const workspace = createWorkspace(taskConfig, deps.runner, gitPath, remoteFetchEnv(githubToken, resolvedToolPath("gh")), remote);
    const pins = markers.list().flatMap((marker) => (marker.pin ? [marker.pin] : []));
    const runner = pinGit(deps.runner, () => pins);
    return {
      worktreeRoot: taskConfig.worktreeRoot,
      destroyWorktree: (taskKey) => workspace.destroy(taskKey),
      delivery: createDelivery(
        runner,
        gitPath,
        resolvedToolPath("gh"),
        taskConfig.baseBranch,
        githubToken,
        pushedCommitsOf(remote)
      ),
      base: workspace,
      runner,
      gitPath,
      collectDiff: (runner, worktreePath, baseSha) => collectDiff(runner, gitPath, worktreePath, baseSha),
    };
  }

  async function watchMerges(): Promise<void> {
    const ghPath = resolvedToolPath("gh");
    if (!ghPath || !anyMergeDue(queuedMerges, Date.now())) return;
    const delivery = createDelivery(deps.runner, resolvedGitPath(), ghPath, undefined, await githubIdentityToken());
    await watchQueuedMerges({
      merges: queuedMerges,
      pullRequestState: (prUrl) => delivery.pullRequestState(bootstrap.stateDir, prUrl),
      outbox,
      now: () => Date.now(),
      log: deps.logError,
    });
  }

  async function followCi(): Promise<void> {
    const ghPath = resolvedToolPath("gh");
    if (!ghPath || !anyToFollow(followed, Date.now())) return;
    await followPullRequests({
      followed,
      api,
      ci: createGithubCi(deps.runner, ghPath, await githubIdentityToken()),
      cwd: bootstrap.stateDir,
      outbox,
      now: () => Date.now(),
      log: deps.logError,
    });
    if (outbox.pending() > 0) await sendReports();
  }

  async function drain(): Promise<void> {
    await retryLeftovers().catch((error) => deps.logError(`reaping what an earlier run left failed: ${String(error)}`));
    await retryPreflight();
    await retryClaudeSession();
    await askWhetherCodexStarts();
    await askCodexAgain();
    await refreshServerState();
    // Before the flush, so a settlement this pass produces goes out with it rather than waiting a
    // whole poll interval. Drained here rather than in the claim loop because `drain` runs even
    // while the worker is paused: pause stops a machine taking NEW work, and has never stopped it
    // finishing work it already holds.
    await settleDecisions(
      {
        markers,
        contextFor: decisionContext,
        // Not queued on failure — see SettleDecisionsDeps.settle for why this one report is the
        // exception. The caller keeps the worktree and the marker, and the next pass does the
        // whole settlement again.
        settle: async (settlement) => {
          try {
            await api.settleDecision(settlement);
            return true;
          } catch (error) {
            deps.logError(`could not settle a decision: ${String(error)}`);
            return false;
          }
        },
        note: ({ projectId, taskId }, body) => outbox.add({ kind: "comment", projectId, taskId, body }),
        log: deps.logError,
      },
      decisions,
      decisionsAsOf
    ).catch((error) => deps.logError(`settling decisions failed: ${String(error)}`));
    await watchMerges().catch((error) => deps.logError(`watching queued merges failed: ${String(error)}`));
    await sendReports();
    await followCi().catch((error) => deps.logError(`following CI of pull requests failed: ${String(error)}`));
    // Last, since it can take as long as the tests do
    await lookWhetherBasesPass();
  }

  async function sendReports(): Promise<void> {
    const { delivered, pending, dropped } = await outbox.flush(api);
    if (delivered || pending || dropped) {
      deps.log(`outbox: delivered ${delivered}, still pending ${pending}, dropped ${dropped}`);
    }
  }

  /**
   * Why this machine takes no work at all (BP-349). Machine-wide, unlike the per-project reasons
   * beside it: a worker that cannot confine the agent cannot run any step of any task.
   *
   * Read off the preflight row rather than asking the platform, because the row is the answer for
   * this machine — it confined a probe and watched it fail to escape.
   *
   * So is claude, if preflight never resolved it (BP-733) or it is not signed in (BP-1077), unless
   * Codex can run: the server is then told only Codex, and offers nothing else (BP-1125). Otherwise
   * the step is refused as a machine fault with the attempt refunded, so without this every poll would
   * claim the same task again. gh is
   * not here: without it delivery fails through the ordinary, charged path, so it ends. npm is a
   * project's need and not the machine's, which `gateChecks` holds it to.
   */
  function claimBlocked(): string {
    if (leftovers) return leftovers;
    const row = preflight?.checks.find((check) => check.name === SANDBOX_CHECK);
    if (row && !row.ok) return row.detail;
    if (!preflight) return preflightFailed ? `preflight could not run: ${preflightError}` : "";
    const claude = claudeUnusable();
    return claude && !codexRunnable() ? [claude, codexHeld()].filter(Boolean).join("; ") : "";
  }

  function claudeUnusable(): string {
    if (claudeDown() || sessionHold) return claudeRow()?.detail ?? CLAUDE_LOGIN_REFUSED;
    return isAbsolute(preflight?.paths.claude ?? "") ? "" : `${CLAUDE_MISSING}, and no task can run without it or a signed-in Codex`;
  }

  const loop = createLoop({
    pollIntervalMs: () => policy.pollIntervalMs,
    assignments: () =>
      [...bound.keys()].filter(
        (projectId) => !quarantineReasonFor(projectId) && !(unusable.has(projectId) && boardsIgnoringGates.has(projectId))
      ),
    api: {
      ...api,
      claim: async (projectId, runId, heldAgents) => {
        const unrunnable = unusable.has(projectId)
          ? {
              gates: COMMAND_GATES,
              ignored: () => {
                if (boardsIgnoringGates.has(projectId)) return;
                boardsIgnoringGates.add(projectId);
                deps.logError(
                  `not claiming for project ${projectId}: its checkout cannot pass the build or test gate, and the board does not step over agents that have one; upgrade it and restart this worker`
                );
              },
            }
          : undefined;
        stops.claiming(runId);
        const task = await api
          .claim(projectId, runId, heldAgents, (agentIds) => settingsHolds.keepOnly(projectId, agentIds), unrunnable)
          .catch((error) => {
            if (error instanceof ClaimRefused) stops.notClaimed(runId);
            else stops.claimFailed(runId);
            throw error;
          });
        if (!task) stops.notClaimed(runId);
        const runsCommands = task?.agent.sequence.some((entry) => entry.kind === "gate" && COMMAND_GATES.includes(entry.gateKind ?? ""));
        if (!task || !runsCommands || !boardsIgnoringGates.has(projectId) || !unusable.has(projectId)) return task;
        // Refunded: nothing ran, and while the checkout still fails the project is not claimed from
        // again, so this cannot loop
        await api.release(projectId, task.taskId, { refund: true }).catch((error) =>
          deps.logError(`could not hand ${task.taskKey} back: ${String(error)}; it is held until its lease runs out`)
        );
        stops.ended(runId);
        return null;
      },
    },
    execute: executeHolding,
    heldAgents: (projectId) => {
      const settings = gateSettingsOf(projectId);
      return settings ? settingsHolds.heldAgents(projectId, settings) : [];
    },
    sleep: deps.sleep,
    drain,
    report: sendReports,
    claimBlocked,
    log: deps.logError,
  });

  // One dispatcher behind all three transports — see the commit message for why the heartbeat, not
  // the stream, is the one that has to work. Two entry points, though: the server channels share a
  // recency guard over the server's clock, and the local socket must stay out of it.
  const channels = createCommandHandlers({
    loop,
    runs,
    ack: (command) => heartbeat.ack(command),
    memory: deps.createStore(join(bootstrap.stateDir, "halt.json")),
    workerId: () => loadIdentity(identityStore)?.workerId ?? null,
  });

  const heartbeatDeps: HeartbeatDeps = {
    apiBaseUrl: bootstrap.apiBaseUrl,
    enrolmentToken: bootstrap.enrolmentToken,
    repos: () => (inventoryError ? undefined : inventory),
    // A preflight that could not run is still reported, as a failing sandbox row: absent tells the
    // server to keep the last report, which was green, and the sandbox row is the one it reads as
    // this machine taking no work (BP-793)
    preflight: () => {
      if (!preflight && !preflightFailed) return undefined;
      const held = codexHeld();
      const own = preflight ? asReported(held ? withCodexHeld(preflight.checks, held) : preflight.checks, codexRunnable()) : [{ name: SANDBOX_CHECK, ok: false, detail: claimBlocked() }];
      const checks = [...own, ...repoChecks, ...quarantineChecks(), ...heldChecks()];
      return { ok: checks.every((c) => c.ok), account: preflight?.account ?? "", checks };
    },
    forgetEnrolmentToken: bootstrap.enrolmentTokenFile
      ? () => rmSync(bootstrap.enrolmentTokenFile, { force: true })
      : undefined,
    enrolmentTokenFile: bootstrap.enrolmentTokenFile || undefined,
    enrolmentTokenError: bootstrap.enrolmentTokenError || undefined,
    registration: {
      name: bootstrap.workerName,
      host: deps.hostname(),
      platform: process.platform,
      version: deps.version,
    },
    store: identityStore,
    handlers: channels.remote,
    halt: channels.halt,
    onRegistered: () => channels.registered(),
    onStops: (asked) => asked.forEach((stop) => stops.ask(stop)),
    onWaiting: (named) => (waiting = named),
    fetchImpl: deps.fetchImpl,
    log: deps.logError,
  };
  const heartbeat = deps.startHeartbeat(heartbeatDeps);
  // Deliberately abort-only — see the commit message for why this needs no matching un-pause.
  heartbeat.onAbort(() => runs.abort());

  const control = deps.connectControl({
    apiBaseUrl: bootstrap.apiBaseUrl,
    identitySource: identityStore,
    handlers: channels.remote,
    onStop: (stop) => stops.ask(stop),
    fetchImpl: deps.fetchImpl,
    log: deps.logError,
  });

  // The socket is given the bus, not the right to write to it: its dependency is subscribe/recent.
  const local = deps.startLocalServer({
    socketPath: localSocketPath(bootstrap.stateDir),
    privateDirectory: socketMovedOutOfStateDir(
      bootstrap.stateDir,
      localSocketPath(bootstrap.stateDir)
    ),
    handlers: channels.local,
    telemetry,
    paused: () => loop.paused(),
    config: () => ({
      apiUrl: bootstrap.apiBaseUrl,
      workerName: bootstrap.workerName,
      projectCount: bound.size,
      pollIntervalMs: policy.pollIntervalMs,
      projects: [...bound.entries()].map(([project, repo]) => ({
        project,
        // What the operator recognises the project by, the way an offer already names one — falls
        // back to the id in the pane itself when a server predating this carries neither (BP-377).
        // Captured into `bound` at rebind time, the same as `remote` is, rather than looked up live
        // from `assignments` here: `assignments` is replaced by the next refresh before `rebind`
        // catches up, so a live lookup could momentarily miss a project `bound` still lists.
        key: repo.key,
        name: repo.name,
        // Empty when the project is claimable. Non-empty is the answer to "why is this machine
        // sitting on a project and doing nothing", which otherwise has no answer anywhere — a
        // poisoned checkout, or the board refusing the claim outright. Quarantine first because it
        // is the one that needs a person at this machine, and the only one a rebind does not lift.
        // The board's refusal is still true when it is outranked here — nothing on this machine
        // repairs that board's columns — it is just not the thing to go and do first.
        // The machine-wide one outranks both: a worker that cannot confine the agent is not
        // sitting on this project for a reason this project can fix, and showing a per-project
        // answer would send the operator to the wrong place.
        blocked:
          claimBlocked() ||
          (quarantineReasonFor(project) ?? oldBoardReason(project) ?? loop.unclaimable(project)),
        // Not in `blocked`: the project is still claimed from, for every agent but these. The menubar
        // says "<agent> is held: <reason>", and it is the only place a machine's owner who is not an
        // instance admin reads why a checkout keeps the build and test gates off (BP-1164)
        held: [
          ...standingHolds(project).map(({ agentName, reason, base }) => ({
            agent: agentName,
            reason,
            ...(base ? { lifts: `It lifts once the tests pass on ${base.branch}, which this machine checks by itself, when the project's commands or the agent's gates change, within a day, or when the worker restarts; the project's other tasks are still taken.` } : {}),
          })),
          ...(unusable.has(project) && !boardsIgnoringGates.has(project)
            ? [{ agent: COMMAND_GATE_AGENTS, reason: unusable.get(project) ?? "", lifts: COMMAND_GATES_LIFT }]
            : []),
        ],
        baseBranch: repo.config.baseBranch,
        model: repo.config.model,
        reviewModel: repo.config.reviewModel,
        maxDiffLines: repo.config.maxDiffLines,
        taskTimeoutMs: repo.config.taskTimeoutMs,
      })),
      // Read here rather than taken from the startup report: an operator who picks another account
      // in the app must see the answer change without restarting the worker, which is also exactly
      // when it changes for the next run.
      githubAccount:
        pinnedAccount(deps.readFile, bootstrap.stateDir) || preflight?.githubAccount || "",
      githubAccounts: preflight?.githubAccounts ?? [],
      offers,
      catalogue,
      waiting: waiting.map(({ key, title }) => ({ key, title })),
    }),
    log: deps.logError,
  });
  // A worker that cannot open its socket is a worker without a menubar, not a worker that stops
  // claiming — and an unobserved rejection would take the process down under Node 22.
  local.ready.catch((error) => deps.logError(`local control socket unavailable: ${String(error)}`));

  return {
    async run() {
      // First of all, because it repairs the PATH every later child is spawned with — including
      // the git this run's own inventory scan shells out to.
      // Before preflight's own probe, which is the first confined spawn to carry this worker's mark
      leftovers = (await deps.runner.reapLeftovers?.(bootstrap.stateDir)) ?? "";
      // Nothing is claimed about what this machine has until preflight has looked
      reportAgents([]);
      await establishPreflight();

      // Before the first heartbeat, which is what carries it: the server matches projects against
      // these remotes, so reporting an empty inventory would leave this machine unassigned until
      // the next heartbeat and the next refresh had both come round.
      await refreshInventory();

      await heartbeat.tick();
      // A failure here must not keep the worker from starting its loop — drain() retries this on
      // the worker's normal cadence once running, the same as any later refresh failure.
      await refreshServerState().catch((error) =>
        deps.logError(`initial state refresh failed: ${String(error)}`)
      );

      deps.log(
        `worker ${loadIdentity(identityStore)?.workerId ?? "(unregistered)"} polling ${bootstrap.apiBaseUrl}`
      );
      await loop.start();

      heartbeat.stop();
      control.close();
      await local.close();
      deps.log("worker stopped");
    },

    // Children are in their own session now, so a terminal Ctrl-C no longer reaches the agent —
    // loop.stop() alone is a flag checked between tasks, which would mean waiting out a run that
    // can last the full task timeout. Aborting with SHUTDOWN_SIGNAL requeues the run with its
    // attempt charged, unlike the operator's stop command — see SHUTDOWN_SIGNAL for why.
    shutdown() {
      shuttingDown = true;
      loop.stop();
      runs.abort(SHUTDOWN_SIGNAL);
    },
  };
}

// Making a worktree begins with a fetch that can take its whole time limit. Only that command: what
// clears a worktree away after a stop runs through the same runner
function stoppableFetch(runner: Runner, signal: AbortSignal): Runner {
  return {
    ...runner,
    run: (command, args, options) => runner.run(command, args, args.includes("fetch") ? { ...options, signal } : options),
  };
}

// The Node a gate's npm would run on: the first `node` on the PATH children are given, which is not
// necessarily the one running this worker.
async function resolveGateNode(deps: WorkerDeps): Promise<GateNode | null> {
  const env = childEnv([], deps.env);
  const path = firstOnPath("node", env.PATH ?? "", deps.isExecutable);
  if (!path) return null;
  const result = await deps.runner.run(path, ["--version"], { cwd: "/", timeoutMs: 5_000, env });
  const version = /^v?(\d+\.\d+\.\d+)/.exec(result.stdout.trim())?.[1];
  return result.code === 0 && version ? { version, path } : null;
}
