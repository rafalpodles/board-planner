import { CLAUDE_LOGIN_RAN_OUT, CLAUDE_SIGNED_OUT } from "./agents/claude.js";
import { BaseTestsAnswer, BaseTestsQuestion } from "./base-tests.js";
import { gateCommandsOf } from "./gates/gate-commands.js";
import { SuiteFailure } from "./gates/suite-failure.js";
import { describe, it, expect, vi, type Mock } from "vitest";
import { ApiClient, StatusIds } from "./api.js";
import { SHUTDOWN_SIGNAL } from "./commands.js";
import { StoppedByPerson } from "./run-stops.js";
import { WorkerConfig } from "./config.js";
import { BranchTakenError, Delivery, STOPPED_BEFORE_MERGE, UnansweredPushError } from "./delivery.js";
import { CommandResult, Runner } from "./exec.js";
import { Executor } from "./executor.js";
import { gitArgs } from "./git-safety.js";
import { STOPPED_WITH_A_QUESTION, STOPPED_WITH_A_PLAN } from "./plan.js";
import { createReporter, Reporter } from "./reporter.js";
import { RunCheck } from "./run-record.js";
import { createTelemetry, isOutcome, isQuota, Progress, TelemetryUpdate } from "./telemetry.js";
import { MissingIdentityError } from "./commit.js";
import { BaseUnavailableError, PoisonedCheckoutError, RemoteUnavailableError, StartUnavailableError, Workspace } from "./workspace.js";
import { UNREADABLE_CONFIG } from "./repos.js";
import { scopedConfigListZ } from "./config-list.fixtures.js";
import { ClaimedTask, DiffStats, ExecutionResult, Gate, GateResult, RunOutcome, SnapshotEntry } from "./types.js";
import { ANSWER_AS_ASKED, ANSWERED, askedReviewer } from "./__fixtures__/asked-reviewer.js";
import { GATE_CAP_MS, gateCapFor, keptNote, PipelineDeps, pushJudgedFrom, resolveStatusIds, runTask } from "./pipeline.js";

// Exactly today's pipeline, expressed as an agent — the composition every existing project is
// backfilled with, so a task claimed here means what it has always meant.
const DEFAULT_SEQUENCE: SnapshotEntry[] = [
  { key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit" },
  { key: "protected-paths", kind: "gate", name: "Protected files", gateKind: "protected-paths" },
  { key: "diff-size", kind: "gate", name: "Size", gateKind: "diff-size" },
  { key: "test-presence", kind: "gate", name: "Test written", gateKind: "test-presence" },
  { key: "build", kind: "gate", name: "Builds", gateKind: "build" },
  { key: "test-run", kind: "gate", name: "Tests pass", gateKind: "test-run" },
  { key: "review", kind: "gate", name: "Reviewed", gateKind: "review" },
  { key: "push", kind: "step", name: "Push", deterministic: true },
  { key: "pull-request", kind: "step", name: "Pull request", deterministic: true },
];

function agentOf(sequence: SnapshotEntry[]) {
  return { agentId: "a1", name: "Default", sequence };
}

const task: ClaimedTask = {
  taskId: "t1",
  projectId: "CP",
  taskKey: "CP-158",
  taskNumber: 158,
  title: "Add a thing",
  description: "body",
  acceptanceCriteria: [],
  attempts: 1,
  previousRejectionReason: "",
  lastQuestion: null,
  answeredBefore: [], sentBack: null,
  taskContext: null,
  namedFiles: null,
  plan: null,
  boardRules: [],
  runId: "run-1",
  agent: agentOf(DEFAULT_SEQUENCE),
};

const MERGE: SnapshotEntry = { key: "merge", kind: "step", name: "Merge", deterministic: true };

const KNOWN = new Map([...DEFAULT_SEQUENCE, MERGE].map((entry) => [entry.key, entry]));

/** The same task, running a different agent. An unknown key is a gate of its own kind. */
function running(...keys: string[]): ClaimedTask {
  return {
    ...task,
    agent: agentOf(keys.map((key) => KNOWN.get(key) ?? { key, kind: "gate", name: key, gateKind: key })),
  };
}

/** Everything the default does, and merges. What the "Merges its own work" agent is. */
const merging = running(...DEFAULT_SEQUENCE.map((entry) => entry.key), "merge");

const completed: ExecutionResult = {
  status: "completed",
  summary: "did it",
  filesChanged: ["a.ts"],
  testsAdded: ["a.test.ts"],
  blockedReason: "",
};

// Deliberately none of the seeded ids, so any surviving literal fails
const statuses: StatusIds = { approved: "ready", review: "checking", done: "shipped" };
const board = [
  { id: "ready", role: "approved" },
  { id: "doing", role: "active" },
  { id: "checking", role: "review" },
  { id: "shipped", role: "done" },
];

const IMPLEMENT_COMMIT_SHA = "sha-implement001";

const diff: DiffStats = { changedLines: 10, changedFiles: ["a.ts"], patch: "d", truncated: false, headSha: IMPLEMENT_COMMIT_SHA, symlinks: [], faultyLinks: [], unchangedLinks: [], suppressedDiffs: [], gitlinks: []};

const config: WorkerConfig = {
  apiBaseUrl: "http://localhost:3000",
  apiToken: "token",
  repoPath: "/repo",
  worktreeRoot: "/worktrees",
  stateDir: "/state",
  baseBranch: "main",
  pollIntervalMs: 1000,
  taskTimeoutMs: 900_000,
  runCeilingMs: 5_400_000,
  maxDiffLines: 400,
  maxDiffFiles: 10,
  workerId: "worker-test",
};

function shell(stdout = "", overrides: Partial<CommandResult> = {}): CommandResult {
  return { code: 0, stdout, stderr: "", timedOut: false, ...overrides };
}

// Every call answers `stdout` except the hidden-file listing (BP-640), which finds nothing ignored
function answering(stdout: string) {
  return vi.fn<Runner["run"]>(async (_command, args) => shell(args.includes("ls-files") ? "" : stdout));
}

// Not the literal "git" — see commit.test.ts's gitPath comment (BP-641 review).
const GIT_PATH = "/opt/homebrew/bin/git";

// Resolved by workspace.create before the agent runs, and required from there on: the commit has
// nowhere else to get one, with `~/.gitconfig` out of the picture (BP-516).
const IDENTITY = { name: "The Operator", email: "operator@example.com" };
const PIN = { workTree: "/wt", gitDir: "/repo/.git/worktrees/wt", pointer: "gitdir: /repo/.git/worktrees/wt\n", flagged: [] };

function worktreeAt(baseSha: string, tampering: () => Promise<string | null> = async () => null) {
  return { path: "/wt", baseSha, continuedFrom: null, pushJudgedFrom: baseSha, recordCommit: vi.fn(), commitIdentity: IDENTITY, pin: PIN, dir: { path: "/wt", dev: 0, ino: 0 }, gateHome: { path: "/wt.home", dev: 0, ino: 1 }, emptyGateHome: vi.fn(), tampering };
}

// A worktree that starts dirty, the way the implement step actually leaves one, and goes clean the
// moment commitAll's own `git commit` runs — so the sha it hands back is what reaches push, and the
// unfinishedWork check right after it does not mistake the just-committed tree for leftover work.
function defaultRunner(): { run: Mock<Runner["run"]> } {
  let committed = false;
  const run = vi.fn<Runner["run"]>(async (_command, args) => {
    if (args.includes("status")) return shell(committed ? "" : " M a.ts\n");
    if (args.includes("commit")) {
      committed = true;
      return shell();
    }
    // The provenance guard's range: exactly the commit the mock above made, once it made it.
    if (args.includes("rev-list")) return shell(committed ? `${IMPLEMENT_COMMIT_SHA}\n` : "");
    if (args.includes("rev-parse")) return shell(IMPLEMENT_COMMIT_SHA);
    return shell();
  });
  return { run };
}

function passingGate(name: string) {
  return { name, run: vi.fn<Gate["run"]>().mockResolvedValue({ ok: true, reason: "" }) };
}

function rejectingGate(name: string, reason: string) {
  return { name, run: vi.fn<Gate["run"]>().mockResolvedValue({ ok: false, reason }) };
}

function deliverySpy(overrides: Partial<Delivery> = {}) {
  return {
    push: vi.fn<Delivery["push"]>().mockResolvedValue(undefined),
    takenBy: vi.fn<Delivery["takenBy"]>().mockResolvedValue(null),
    pushAside: vi.fn<Delivery["pushAside"]>().mockResolvedValue(""),
    onRemote: vi.fn<Delivery["onRemote"]>().mockResolvedValue(false),
    holdsUnpublished: vi.fn(async () => false),
    continuing: () => {
      throw new Error("this run started from base");
    },
    openPr: vi.fn<Delivery["openPr"]>().mockResolvedValue("https://x/pull/7"),
    merge: vi.fn<Delivery["merge"]>().mockResolvedValue("merged"),
    isPrivate: vi.fn<Delivery["isPrivate"]>().mockResolvedValue(null),
    linkRelated: vi.fn<Delivery["linkRelated"]>().mockResolvedValue(undefined),
    noteBaseMoved: vi.fn<Delivery["noteBaseMoved"]>().mockResolvedValue(undefined),
    pullRequestState: vi.fn<Delivery["pullRequestState"]>().mockResolvedValue("open"),
    pullRequest: vi.fn<Delivery["pullRequest"]>(async () => null),
    turnOffAutoMerge: vi.fn<Delivery["turnOffAutoMerge"]>(async () => {}),
    ...overrides,
  };
}

function harness(overrides: Partial<PipelineDeps> = {}) {
  const api = {
    claim: vi.fn<ApiClient["claim"]>().mockResolvedValue(null),
    setStatus: vi.fn<ApiClient["setStatus"]>().mockResolvedValue(undefined),
    comment: vi.fn<ApiClient["comment"]>().mockResolvedValue(undefined),
    release: vi.fn<ApiClient["release"]>().mockResolvedValue(undefined),
    statusIds: vi.fn<ApiClient["statusIds"]>().mockResolvedValue(statuses),
    postEvent: vi.fn<ApiClient["postEvent"]>().mockResolvedValue({ applied: true }),
    postJournal: vi.fn<ApiClient["postJournal"]>().mockResolvedValue({ full: false }),
    postRun: vi.fn<ApiClient["postRun"]>().mockResolvedValue(undefined),
    boardColumns: vi.fn<ApiClient["boardColumns"]>().mockResolvedValue(board),
    createDecision: vi.fn<ApiClient["createDecision"]>().mockResolvedValue(undefined),
    askQuestion: vi.fn<ApiClient["askQuestion"]>().mockResolvedValue(undefined),
    settleDecision: vi.fn<ApiClient["settleDecision"]>().mockResolvedValue(undefined),
    ci: vi.fn<ApiClient["ci"]>(),
    picture: vi.fn<ApiClient["picture"]>(),
  };
  const boardColumns = vi.fn<PipelineDeps["boardColumns"]>().mockResolvedValue(board);
  const reporter = {
    blocked: vi.fn<Reporter["blocked"]>().mockResolvedValue(undefined),
    asked: vi.fn<Reporter["asked"]>().mockResolvedValue(undefined),
    gateRejected: vi.fn<Reporter["gateRejected"]>().mockResolvedValue(undefined),
    released: vi.fn<Reporter["released"]>().mockResolvedValue(undefined),
    requeued: vi.fn<Reporter["requeued"]>().mockResolvedValue(undefined),
    merged: vi.fn<Reporter["merged"]>().mockResolvedValue(undefined),
    delivered: vi.fn<Reporter["delivered"]>().mockResolvedValue(undefined),
    failed: vi.fn<Reporter["failed"]>().mockResolvedValue(undefined),
    settingsFault: vi.fn<Reporter["settingsFault"]>().mockResolvedValue(undefined),
    redOnBase: vi.fn<Reporter["redOnBase"]>().mockResolvedValue(undefined),
    startUnavailable: vi.fn<Reporter["startUnavailable"]>().mockResolvedValue(undefined),
    unchanged: vi.fn<Reporter["unchanged"]>().mockResolvedValue(undefined),
    stopped: vi.fn<Reporter["stopped"]>().mockResolvedValue(undefined),
    noted: vi.fn<Reporter["noted"]>().mockResolvedValue(undefined),
  };
  const createReporter = vi.fn<PipelineDeps["createReporter"]>(() => reporter);
  const delivery = deliverySpy();
  const createDelivery = vi.fn<PipelineDeps["createDelivery"]>(() => delivery);
  const workspace = {
    create: vi.fn<Workspace["create"]>().mockResolvedValue(worktreeAt("base1")),
    destroy: vi.fn<Workspace["destroy"]>().mockResolvedValue(undefined),
    keepStart: vi.fn(async () => null),
    listWorktrees: vi.fn<Workspace["listWorktrees"]>().mockResolvedValue([]),
  };
  const executor = {
    execute: vi
      .fn<Executor["execute"]>()
      .mockResolvedValue({ kind: "result", result: completed }),
  };
  const collectDiff = vi.fn<PipelineDeps["collectDiff"]>().mockResolvedValue(diff);
  const runner = defaultRunner();
  // Every gate passes unless a test says otherwise. What each kind actually does is
  // gates/from-entry.test.ts's subject; this file is about the order they run in.
  const gateFor = vi.fn<PipelineDeps["gateFor"]>((entry) => passingGate(entry.key));
  const recordRun = vi.fn<PipelineDeps["recordRun"]>();
  const quarantineProject = vi.fn<PipelineDeps["quarantineProject"]>();

  const deps: PipelineDeps = {
    config,
    api,
    boardColumns,
    createReporter,
    createDelivery,
    workspace,
    executor,
    collectDiff,
    gateFor,
    recordRun,
    quarantineProject,
    runner,
    gitPath: GIT_PATH,
    ...overrides,
  };

  return {
    deps,
    api,
    boardColumns,
    reporter,
    createReporter,
    delivery,
    createDelivery,
    workspace,
    executor,
    collectDiff,
    gateFor,
    recordRun,
    quarantineProject,
    // The one the pipeline was given, not the default this function built: with `runner` in the
    // overrides those are different objects, and a test asserting on the default asserts on a spy
    // nothing ever called.
    runner: deps.runner,
  };
}

/** A gateFor that answers with the given gate for one key, and passes everything else. */
function gateForOnly(key: string, gate: Gate): PipelineDeps["gateFor"] {
  return (entry) => (entry.key === key ? gate : passingGate(entry.key));
}

// reporter.gateRejected is mocked throughout this file, so nothing here exercises reporter.ts's
// own composition. This mirrors it (reporter.ts:107-116) to catch pipeline.ts handing it a branch
// that contradicts the reason it just gave — reporter.ts's own comment names the hazard directly.
function composedGateRejectedComment(call: unknown[]): string {
  const [, gate, reason, branch] = call as [ClaimedTask, string, string, string];
  const where = branch ? `\n\nThe work is pushed to \`${branch}\` for inspection.` : "";
  return `The execution worker blocked the merge at the **${gate}** gate.\n\n${reason}${where}`;
}

describe("gateCapFor", () => {
  it("is the ten minutes the npm gates always had", () => {
    expect(gateCapFor({ ...config, taskTimeoutMs: 3_600_000 })).toBe(GATE_CAP_MS);
  });

  it("follows the project's step timeout on its own commands, whose every run starts cold", () => {
    expect(gateCapFor({ ...config, buildCommand: "mvn package", taskTimeoutMs: 3_600_000 })).toBe(3_600_000);
    expect(gateCapFor({ ...config, buildCommand: "mvn package", taskTimeoutMs: 60_000 })).toBe(GATE_CAP_MS);
  });
});

describe("a project whose commands cannot pass, known before the step anybody pays for", () => {
  it("reports the fault before the first step, naming the setting, and ends the pass", async () => {
    const h = harness({ config: { ...config, buildCommand: "sh b" } });

    const disposition = await runTask(h.deps, running("implement", "test-run"));

    expect(disposition).toBe("settings-fault");
    expect(h.executor.execute).not.toHaveBeenCalled();
    expect(h.reporter.settingsFault).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("no test command"));
    expect(h.reporter.failed).not.toHaveBeenCalled();
    expect(h.reporter.released).not.toHaveBeenCalled();
    expect(h.reporter.requeued).not.toHaveBeenCalled();
    expect(h.deps.quarantineProject).not.toHaveBeenCalled();
  });

  it("runs as usual when the commands cover the agent's gates", async () => {
    const h = harness({ config: { ...config, testCommand: "sh t" } });

    await runTask(h.deps, running("implement", "test-run"));

    expect(h.executor.execute).toHaveBeenCalled();
  });
});

describe("a test gate whose tests were red before the run", () => {
  const suite: SuiteFailure = { code: 1, tests: ["a > b"], lines: new Map(), fingerprint: "", lastLines: [] };
  const red: BaseTestsAnswer = { kind: "red-on-base", remote: "r", baseSha: "base1", tests: ["a > b"], lastLines: [], sincePassed: 1, entries: [] };
  const base = { remote: "r", branch: "main", checkoutBase: vi.fn(), changedOnBase: vi.fn(async () => ({ head: "base1", files: [] })), baseHead: vi.fn(), fetchBase: vi.fn() };
  const asking = (answer: BaseTestsAnswer, verdict: GateResult = { ok: false, reason: "the test suite failed", suite }, over: Partial<PipelineDeps> = {}) => {
    const baseTests = { ask: vi.fn(async (_question: BaseTestsQuestion) => answer), runOnBase: vi.fn(), passed: vi.fn() };
    const gate = { name: "test-run", run: vi.fn<Gate["run"]>().mockResolvedValue(verdict) };
    return { ...harness({ base, baseTests, gateFor: gateForOnly("test-run", gate), ...over }), baseTests };
  };

  it("asks with the run's own base commit, suite, commands and the build before the tests", async () => {
    const h = asking(red);
    await runTask(h.deps, task);
    expect(h.baseTests.ask.mock.calls[0][0]).toMatchObject({ baseSha: "base1", failure: suite, commands: gateCommandsOf(config), base: { remote: "r" } });
    expect(h.baseTests.ask.mock.calls[0][0].entries.map(({ key }) => key)).toEqual(["build", "test-run"]);
  });

  it("gives the base run what the run has left, and nothing below what a gate needs", async () => {
    let clock = 0;
    const h = asking(red, undefined, { now: () => clock });
    h.baseTests.ask.mockImplementation(async ({ timeoutFor }) => {
      expect(timeoutFor()).toBe(GATE_CAP_MS);
      clock = config.runCeilingMs - 40_000;
      expect(timeoutFor()).toBe(40_000);
      clock += 20_000;
      expect(timeoutFor()).toBe(0);
      return red;
    });
    await runTask(h.deps, task);
    expect(h.baseTests.ask).toHaveBeenCalledOnce();
    expect(h.reporter.redOnBase).toHaveBeenCalledOnce();
  });

  it("pushes the work for a person, opens nothing and blames no change", async () => {
    const h = asking(red);
    await runTask(h.deps, task);
    expect(h.delivery.push).toHaveBeenCalledWith("/wt", "cp-158/worker", IMPLEMENT_COMMIT_SHA, "base1");
    expect(h.delivery.openPr).not.toHaveBeenCalled();
    expect(h.reporter.redOnBase).toHaveBeenCalledWith(expect.anything(), red, "main", "The work is kept: it is pushed to `cp-158/worker`.");
    expect(h.reporter.gateRejected).not.toHaveBeenCalled();
    expect(h.recordRun).toHaveBeenCalledWith("CP", expect.objectContaining({ outcome: "machineFault", detail: "the tests were already failing on base base1: 1 test, a > b" }));
    expect(h.workspace.destroy).toHaveBeenCalled();
  });

  it("keeps the worktree instead, and says so, where the branch may not or cannot be pushed", async () => {
    const workflow = asking(red, undefined, { collectDiff: async () => ({ ...diff, changedFiles: [".github/workflows/ci.yml"] }) });
    await runTask(workflow.deps, running("implement", "test-run"));
    expect(workflow.delivery.push).not.toHaveBeenCalled();
    expect(workflow.reporter.redOnBase.mock.calls[0][3]).toMatch(/^The work was not pushed: .*\. It is in the worktree at `\/wt`/);
    expect(workflow.workspace.destroy).not.toHaveBeenCalled();

    const unreachable = deliverySpy({ push: async () => { throw new Error("offline"); } });
    const offline = asking(red, undefined, { createDelivery: () => unreachable });
    await runTask(offline.deps, task);
    expect(offline.reporter.redOnBase.mock.calls[0][3]).toMatch(/^The work was not pushed: .*offline.*\. It is in the worktree/);
    expect(offline.workspace.destroy).not.toHaveBeenCalled();
  });

  it("says why the work was not pushed without a token that stands in it", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const failed = asking(red, undefined, { createDelivery: () => deliverySpy({ push: async () => { throw new Error(`no access with ${token}`); } }) });
    const withheld = asking(red, undefined, { collectDiff: async () => ({ ...diff, changedFiles: [`.github/workflows/${token}.yml`] }) });
    for (const h of [failed, withheld]) {
      await runTask(h.deps, running("implement", "test-run"));
      expect(h.reporter.redOnBase.mock.calls[0][3]).toMatch(/^The work was not pushed: .*\[redacted\]/);
      expect(h.reporter.redOnBase.mock.calls[0][3]).not.toContain("ghp_");
    }
  });

  it("names the branch the work was really saved to when the usual one holds somebody else's commits", async () => {
    const taken = (savedTo: string, notSaved = "") =>
      asking(red, undefined, {
        createDelivery: () => deliverySpy({ push: async () => { throw new BranchTakenError("`cp-158/worker` holds commits by Jan", savedTo, notSaved); } }),
      });
    const aside = taken("cp-158/worker-2");
    await runTask(aside.deps, task);
    expect(aside.reporter.redOnBase.mock.calls[0][3]).toBe("The work is kept: it is pushed to `cp-158/worker-2`.");
    expect(aside.reporter.noted).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/by Jan/));
    expect(aside.workspace.destroy).toHaveBeenCalled();

    const nowhere = taken("", "remote hung up");
    await runTask(nowhere.deps, task);
    expect(nowhere.reporter.redOnBase.mock.calls[0][3]).toMatch(/^The work was not pushed: .*by Jan.*remote hung up.*It is in the worktree at `\/wt`/s);
    expect(nowhere.workspace.destroy).not.toHaveBeenCalled();
  });

  it.each<[string, BaseTestsAnswer, string]>([
    ["only with the change", { kind: "only-with-change", newlyRed: ["a > b"], alreadyRed: [] }, ""],
    ["undecided", { kind: "undecided", reason: "base-does-not-build", why: "build failed" }, "Whether the tests were already failing on the base branch could not be told: build failed"],
  ])("is refused as before when it is %s, and the next attempt is told the gate's own words", async (_what, answer, said) => {
    const h = asking(answer);
    await runTask(h.deps, task);
    expect(h.reporter.redOnBase).not.toHaveBeenCalled();
    expect(h.reporter.gateRejected).toHaveBeenCalledWith(expect.anything(), "test-run", "the test suite failed", "cp-158/worker", "d", said, "");
    expect(h.recordRun).toHaveBeenCalledWith("CP", expect.objectContaining({ outcome: "refused", detail: "the test suite failed" }));
  });

  it("is not asked about a suite that never ran to its end", async () => {
    const h = asking(red, { ok: false, reason: "the test suite timed out after 5ms" });
    await runTask(h.deps, task);
    expect(h.baseTests.ask).not.toHaveBeenCalled();
    expect(h.reporter.gateRejected).toHaveBeenCalled();
  });

  it("is released when the run is stopped while base is asked", async () => {
    const stop = new AbortController();
    const h = asking(red, undefined, { signal: stop.signal });
    h.baseTests.ask.mockImplementation(async () => (stop.abort("cancelled"), { kind: "undecided", reason: "stopped", why: "the run was stopped" }));
    await runTask(h.deps, task);
    expect(h.baseTests.ask.mock.calls[0][0].signal).toBe(stop.signal);
    expect(h.reporter.released).toHaveBeenCalled();
    expect(h.reporter.gateRejected).not.toHaveBeenCalled();
    expect(h.delivery.push).not.toHaveBeenCalled();
  });

  it("is told when the tests pass, and nothing when another gate does", async () => {
    const h = asking(red, { ok: true, reason: "" });
    await runTask(h.deps, task);
    expect(h.baseTests.passed.mock.calls).toEqual([["r", gateCommandsOf(config)]]);
  });
});

describe("the repository's skills", () => {
  const sha = "a".repeat(40);
  const body = "---\nname: deploy\ndescription: How\n---\n";
  const withASkill = () => {
    const { run } = defaultRunner();
    return {
      run: vi.fn<Runner["run"]>(async (command, args, options) => {
        if (args.includes("ls-tree")) {
          expect(args.at(-1)).toBe("base1");
          return shell(`100644 blob ${sha}\t.claude/skills/deploy/SKILL.md\x00120000 blob ${sha}\t.claude/skills/gone\0`);
        }
        if (args.some((arg) => arg.startsWith("--batch-check"))) return shell(`${sha} ${body.length}\n`);
        if (args.includes("--batch")) return shell(`${sha} blob ${body.length}\n${body}\n`);
        return run(command, args, options);
      }),
    };
  };

  it("are read from the base commit once, go to every step, and what was left out is said once", async () => {
    const h = harness({ runner: withASkill() });
    const again: SnapshotEntry = { ...KNOWN.get("implement")!, key: "polish", name: "Polish" };

    await runTask(h.deps, { ...task, agent: agentOf([KNOWN.get("implement")!, again]) });

    const given = h.executor.execute.mock.calls.map(([options]) => options.skills?.map(({ name }) => name));
    expect(given).toEqual([["deploy"], ["deploy"]]);
    expect(vi.mocked(h.runner.run).mock.calls.filter(([, args]) => args.includes("ls-tree"))).toHaveLength(1);
    expect(h.reporter.noted).toHaveBeenCalledTimes(1);
    expect(h.reporter.noted.mock.calls[0][1]).toContain("- .claude/skills/gone: a link to nothing in the repository");
  });

  it("that no step could write are noted on the task once", async () => {
    const h = harness();
    h.executor.execute.mockImplementation(async ({ noted }) => {
      await noted?.("could not write it");
      return { kind: "result", result: completed };
    });
    const again: SnapshotEntry = { ...KNOWN.get("implement")!, key: "polish", name: "Polish" };

    await runTask(h.deps, { ...task, agent: agentOf([KNOWN.get("implement")!, again]) });

    expect(h.executor.execute).toHaveBeenCalledTimes(2);
    expect(h.reporter.noted).toHaveBeenCalledExactlyOnceWith(expect.anything(), "could not write it");
  });

  it("are not handed to the reviewer", async () => {
    const reviewer = passingGate("review");
    const h = harness({ runner: withASkill(), gateFor: () => reviewer });

    await runTask(h.deps, running("implement", "review"));

    expect(h.executor.execute.mock.calls[0][0].skills).toHaveLength(1);
    expect(reviewer.run).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(reviewer.run).mock.calls[0][0])).not.toMatch(/deploy|skills/);
  });

  it("are not read for an agent that asks no model", async () => {
    const h = harness({ runner: withASkill() });

    await runTask(h.deps, running("diff-size"));

    expect(vi.mocked(h.runner.run).mock.calls.some(([, args]) => args.includes("ls-tree"))).toBe(false);
  });
});

describe("resolveStatusIds", () => {
  it("returns the ids when every role maps to a column the board carries", async () => {
    const resolved = await resolveStatusIds(
      { statusIds: vi.fn<ApiClient["statusIds"]>().mockResolvedValue(statuses) },
      async () => board,
      "CP"
    );

    expect(resolved).toEqual(statuses);
  });

  it("names every role the board cannot route", async () => {
    const promise = resolveStatusIds(
      { statusIds: vi.fn<ApiClient["statusIds"]>().mockResolvedValue(statuses) },
      async () => board.filter((column) => ["ready", "doing"].includes(column.id)),
      "CP"
    );

    await expect(promise).rejects.toThrow(/checking/);
    await expect(promise).rejects.toThrow(/shipped/);
  });

  /**
   * BP-381. Existence was the whole check, and it is not enough: the two reads are separate round
   * trips, so a board edited between them can answer `review -> "checking"` for a column that is
   * now an ACTIVE one. A run delivering a refused change into an active column puts it back where
   * the execution lease sweeps — and the lease would take the worktree somebody is being asked to
   * accept.
   */
  it("refuses a column that still exists under a different meaning", async () => {
    const promise = resolveStatusIds(
      { statusIds: vi.fn<ApiClient["statusIds"]>().mockResolvedValue(statuses) },
      async () =>
        board.map((column) =>
          column.id === "checking" ? { ...column, role: "active" } : column
        ),
      "CP"
    );

    await expect(promise).rejects.toThrow(/checking/);
    await expect(promise).rejects.toThrow(/active now/);
  });

  // An empty id is what api.statusIds now answers for a role no column carries (BP-512). The
  // repair is different from a deleted column's — give a column the role, rather than find where
  // an id went — so the message has to say which it is.
  it("says when no column carries the role at all, instead of quoting an empty id", async () => {
    const promise = resolveStatusIds(
      {
        statusIds: vi
          .fn<ApiClient["statusIds"]>()
          .mockResolvedValue({ ...statuses, done: "" }),
      },
      async () => board.filter((column) => column.id !== "shipped"),
      "CP"
    );

    await expect(promise).rejects.toThrow(/done \(no column carries that role\)/);
    await expect(promise).rejects.not.toThrow(/done -> ""/);
  });
});

describe("runTask", () => {
  it("merges and reports done on the happy path, pushing the sha the implement step committed", async () => {
    const h = harness();
    await runTask(h.deps, merging);

    expect(h.delivery.push).toHaveBeenCalledWith("/wt", "cp-158/worker", IMPLEMENT_COMMIT_SHA, "base1");
    expect(h.delivery.openPr).toHaveBeenCalledWith("/wt", "cp-158/worker", merging, "did it", expect.any(Array));
    expect(h.delivery.merge).toHaveBeenCalledWith("/wt", "https://x/pull/7", IMPLEMENT_COMMIT_SHA, undefined);
    expect(h.reporter.merged).toHaveBeenCalledWith(merging, "https://x/pull/7", "did it", []);
    expect(h.workspace.destroy).toHaveBeenCalledWith("CP-158");
  });

  // BP-1127: the base branch still requires its checks, so nothing has landed yet
  it("reports a merge left to GitHub's auto-merge as delivered with auto-merge armed, not as done", async () => {
    const h = harness();
    vi.mocked(h.delivery.merge).mockResolvedValue("queued");
    await runTask(h.deps, merging);

    expect(h.reporter.delivered).toHaveBeenCalledWith(merging, "https://x/pull/7", "did it", true, []);
    expect(h.reporter.merged).not.toHaveBeenCalled();
  });

  // The pipeline's own calls — commit, the hidden-file check and the clean-tree check — as well
  it("runs every git call it makes in the worktree against the pinned git dir", async () => {
    const h = harness();
    await runTask(h.deps, running("implement", "diff-size"));

    const inWorktree = vi.mocked(h.runner.run).mock.calls.filter((call) => call[0] === GIT_PATH && call[2].cwd === "/wt");
    const verbs = new Set(inWorktree.map((call) => call[1].find((arg) => ["status", "add", "commit", "ls-files"].includes(arg))));
    expect([...verbs].filter(Boolean).sort()).toEqual(["add", "commit", "ls-files", "status"]);
    for (const call of inWorktree) {
      expect(call[2].env).toEqual(expect.objectContaining({ GIT_DIR: PIN.gitDir, GIT_WORK_TREE: "/wt" }));
    }
  });

  it("opens the pull request against the configured base branch", async () => {
    const h = harness({ config: { ...config, baseBranch: "develop" } });
    await runTask(h.deps, task);

    expect(h.createDelivery).toHaveBeenCalledWith(expect.anything(), "develop");
  });

  // BP-794: `.git` in the worktree is the agent's to rewrite, so delivery, the diff and the gates
  // get a runner that names the git dir recorded at creation instead
  it("hands delivery, the diff and the gates a runner pinned to the worktree's own git dir", async () => {
    const h = harness();
    await runTask(h.deps, task);

    const inner = vi.mocked(h.runner.run);
    const gateRunner = h.gateFor.mock.calls[0][1];
    for (const pinned of [h.createDelivery.mock.calls[0][0], h.collectDiff.mock.calls[0][0], gateRunner]) {
      inner.mockClear();
      await pinned.run("/usr/bin/git", ["status"], { cwd: "/wt/sub", timeoutMs: 1, env: { HOME: "/h" } });
      await pinned.run("/usr/bin/git", ["init"], { cwd: "/tmp/scratch", timeoutMs: 1, env: { HOME: "/h" } });
      await pinned.run("/usr/bin/sandbox-exec", ["npm"], { cwd: "/wt", timeoutMs: 1, env: { HOME: "/h" } });

      expect(inner.mock.calls.map((call) => call[2].env)).toEqual([
        { HOME: "/h", GIT_DIR: PIN.gitDir, GIT_WORK_TREE: "/wt" },
        { HOME: "/h" },
        { HOME: "/h" },
      ]);
    }
  });

  it("diffs against the worktree's captured base sha, not the configured branch name", async () => {
    const h = harness({ config: { ...config, baseBranch: "develop" } });
    h.workspace.create.mockResolvedValue(worktreeAt("base111"));
    await runTask(h.deps, task);

    expect(h.collectDiff).toHaveBeenCalledWith(expect.anything(), "/wt", "base111");
  });

  // A base that could not be established is the machine's failure, not the task's. requeued charges
  // the attempt and nothing ever resets execution.attempts, so charging one unreachable remote to
  // the queue parks every task in it in front of a human, permanently, for a network problem.
  it("releases the task with its attempt refunded when the base cannot be established", async () => {
    const h = harness();
    h.workspace.create.mockRejectedValue(
      new BaseUnavailableError("could not read refs/heads/main from origin (no route to host)")
    );

    const disposition = await runTask(h.deps, task);

    expect(disposition).toBe("machine-fault");
    expect(h.reporter.released).toHaveBeenCalled();
    expect(h.reporter.requeued).not.toHaveBeenCalled();
    expect(h.reporter.released.mock.calls[0][1]).toMatch(/no route to host/);
  });

  // The other half of the taxonomy. A remote that answers and reports no such ref is this project's
  // configuration — a default branch of master under a policy default of main, a branch renamed
  // away, an empty repository. Refunding that would circle the task through the approved column for
  // ever with nothing on the machine able to fix it, and would end every pass on a project that is
  // merely misconfigured. It spends the attempt so a human eventually sees it.
  it("charges the attempt, and reports no machine fault, when the remote has no such base branch", async () => {
    const h = harness();
    h.workspace.create.mockRejectedValue(
      new BaseUnavailableError(
        "ssh://git@github.com/x/y did not report refs/heads/main",
        "configuration"
      )
    );

    const disposition = await runTask(h.deps, task);

    expect(disposition).toBeUndefined();
    expect(h.reporter.requeued).toHaveBeenCalled();
    expect(h.reporter.released).not.toHaveBeenCalled();
    expect(h.reporter.requeued.mock.calls[0][1]).toMatch(/did not report refs\/heads\/main/);
  });

  // BP-1293: claimed again it would name the same commit and get the same answer
  it("ends on a commit it cannot continue from, with the reason, and does not put the task back in the queue", async () => {
    const h = harness();
    h.workspace.create.mockRejectedValue(new StartUnavailableError("d".repeat(40), "it is a merge commit"));

    const disposition = await runTask({ ...h.deps, startFrom: "d".repeat(40) }, task);

    expect(disposition).toBe("start-unavailable");
    expect(h.workspace.create).toHaveBeenCalledWith("CP-158", "worker", expect.objectContaining({ startFrom: "d".repeat(40) }));
    expect(h.reporter.failed).not.toHaveBeenCalled();
    expect(h.reporter.startUnavailable).toHaveBeenCalledWith(task, expect.stringContaining("continue from `dddddddddd`, but it is a merge commit"));
    expect(h.reporter.requeued).not.toHaveBeenCalled();
    expect(h.reporter.released).not.toHaveBeenCalled();
  });

  it("gives the task back with its attempt when the remote could not be asked about the commit", async () => {
    const h = harness();
    h.workspace.create.mockRejectedValue(new RemoteUnavailableError("could not fetch dddddddddd (no route to host)"));

    expect(await runTask({ ...h.deps, startFrom: "d".repeat(40) }, task)).toBe("machine-fault");

    expect(h.reporter.released).toHaveBeenCalledWith(task, expect.stringContaining("no route to host"));
    expect(h.reporter.startUnavailable).not.toHaveBeenCalled();
    expect(h.reporter.requeued).not.toHaveBeenCalled();
  });

  it.each([
    ["holds it", async () => true, "start1"],
    ["does not hold it", async () => false, "base1"],
    ["cannot be asked", async () => Promise.reject(new Error("no route to host")), "base1"],
  ])("judges the push from the earlier commits only while the branch holds them: it %s", async (_, onRemote, from) => {
    expect(await pushJudgedFrom({ onRemote }, { path: "/wt", baseSha: "base1", pushJudgedFrom: "start1" }, "cp-1/worker")).toBe(from);
  });

  it.each([
    [1, true, "held a commit that the worker has no record of making and found on no branch of the remote."],
    [3, false, "held 3 commits that the worker has no record of making and could not look for on the remote, which did not answer."],
  ])("says what it knows of %i kept commits when the remote answered is %s", (commits, remoteAnswered, said) => {
    expect(keptNote({ from: "cp-1/worker", branch: "cp-1/kept-0123456789", commits, remoteAnswered })).toContain(said);
  });

  it("names the task's branch as the one to push kept commits to, and the kept one as the one to delete", () => {
    expect(keptNote({ from: "cp-1/worker", branch: "cp-1/kept-0123456789", commits: 4, remoteAnswered: true })).toMatch(
      / kept there on `cp-1\/kept-0123456789`\. To go on from it, push what you want of it to `cp-1\/worker`\. Delete the kept branch once nobody needs it\.$/
    );
  });

  it("writes the machine fault to the worker's own log, not only to the board", async () => {
    const logError = vi.fn();
    const h = harness({ logError });
    h.workspace.create.mockRejectedValue(new BaseUnavailableError("no route to host"));

    await runTask(h.deps, task);

    expect(logError).toHaveBeenCalledWith(expect.stringMatching(/CP-158.*no route to host/));
  });

  /**
   * BP-504. The checkout carries a key git would run, and `git worktree add` is what runs it. The
   * task did nothing to deserve that, and the same key meets the next task on this machine — so
   * the attempt is refunded, the loop is told to stop claiming, and the project is quarantined so
   * nothing hands the same clone to another run.
   */
  describe("a checkout whose config carries an executable key", () => {
    const poisoned = () =>
      new PoisonedCheckoutError("filter.z.smudge (local)");

    it("refunds the attempt rather than charging the task for the machine's compromise", async () => {
      const h = harness();
      h.workspace.create.mockRejectedValue(poisoned());

      const disposition = await runTask(h.deps, task);

      expect(disposition).toBe("machine-fault");
      expect(h.reporter.released).toHaveBeenCalled();
      expect(h.reporter.requeued, "the attempt was charged").not.toHaveBeenCalled();
    });

    it("quarantines the project, naming what was found", async () => {
      const h = harness();
      h.workspace.create.mockRejectedValue(poisoned());

      await runTask(h.deps, task);

      expect(h.quarantineProject).toHaveBeenCalledWith(
        task.projectId,
        expect.stringContaining("filter.z.smudge")
      );
    });

    /**
     * The other half of the taxonomy, and the reason the error carries a kind at all. git declining
     * to answer is a checkout being re-cloned, a machine under load, a 60-second timeout — the run
     * is still refused, because a config this cannot read is one it cannot vouch for, but latching
     * the project off until the process restarts on the strength of one bad answer would turn an
     * ordinary transient into an outage nothing on the machine can lift.
     */
    it("refuses a config it could not read without quarantining anything", async () => {
      const h = harness();
      h.workspace.create.mockRejectedValue(new PoisonedCheckoutError(UNREADABLE_CONFIG));

      const disposition = await runTask(h.deps, task);

      expect(disposition).toBe("machine-fault");
      expect(h.reporter.released).toHaveBeenCalled();
      expect(h.quarantineProject, "a transient read latched the project off").not.toHaveBeenCalled();
    });

    /**
     * The detail is what `recordRun` keeps and what the menubar's notification shows, and it
     * outlives the run — so the two kinds must not share one sentence. They did: an unreadable
     * config was recorded as "carries an executable key", asserting a finding never made.
     */
    it("records what was actually found, which for an unreadable config is not a key", async () => {
      const h = harness();
      h.workspace.create.mockRejectedValue(new PoisonedCheckoutError(UNREADABLE_CONFIG));

      await runTask(h.deps, task);

      const [, record] = h.recordRun.mock.calls.at(-1)!;
      expect(record).toMatchObject({ detail: "the checkout's git config could not be read" });
    });

    // The control on the same assertion: a key that WAS found still says so.
    it("records the key when there was one", async () => {
      const h = harness();
      h.workspace.create.mockRejectedValue(poisoned());

      await runTask(h.deps, task);

      const [, record] = h.recordRun.mock.calls.at(-1)!;
      expect(record).toMatchObject({
        detail: "the checkout's git config carries an executable key",
      });
    });

    it("says so in the worker's own log, where an operator sees it without opening the board", async () => {
      const logError = vi.fn();
      const h = harness({ logError });
      h.workspace.create.mockRejectedValue(poisoned());

      await runTask(h.deps, task);

      expect(logError).toHaveBeenCalledWith(expect.stringMatching(/filter\.z\.smudge/));
    });

    // The control, and the line either side of it: an ordinary worktree failure is still the
    // task's, still charges the attempt, and quarantines nothing.
    it("leaves an ordinary worktree failure alone", async () => {
      const h = harness();
      h.workspace.create.mockRejectedValue(new Error("worktree add failed"));

      const disposition = await runTask(h.deps, task);

      expect(disposition).toBeUndefined();
      expect(h.reporter.requeued).toHaveBeenCalled();
      expect(h.quarantineProject).not.toHaveBeenCalled();
    });
  });

  // Everything else that can go wrong creating a worktree is still the task's problem and still
  // spends the attempt — a task whose own key or branch breaks the worktree must run out of retries.
  it("still charges the attempt when the worktree fails for a reason that is not the base", async () => {
    const h = harness();
    h.workspace.create.mockRejectedValue(new Error("worktree add failed"));

    const disposition = await runTask(h.deps, task);

    expect(disposition).toBeUndefined();
    expect(h.reporter.requeued).toHaveBeenCalled();
    expect(h.reporter.released).not.toHaveBeenCalled();
  });

  it("resolves the board and builds a reporter for every task, not once per process", async () => {
    const h = harness();
    await runTask(h.deps, task);
    await runTask(h.deps, task);

    expect(h.api.statusIds).toHaveBeenCalledTimes(2);
    expect(h.boardColumns).toHaveBeenCalledTimes(2);
    expect(h.createReporter).toHaveBeenCalledTimes(2);
    expect(h.createReporter).toHaveBeenCalledWith(h.api, statuses);
  });

  it("does no work on a board that cannot route the outcome and hands the task back", async () => {
    const boardColumns = vi
      .fn<PipelineDeps["boardColumns"]>()
      .mockResolvedValue(board.filter((column) => column.id !== "shipped"));
    const h = harness({ boardColumns });
    await runTask(h.deps, task);

    expect(h.workspace.create).not.toHaveBeenCalled();
    expect(h.executor.execute).not.toHaveBeenCalled();
    // Charged: a refunded release put the task back at the head of the queue, and the loop —
    // which does not sleep after a run — claimed it again at once, for ever (BP-512)
    expect(h.api.release).toHaveBeenCalledWith("CP", "t1", { refund: false });
    expect(h.api.comment.mock.calls[0][2]).toMatch(/shipped/);
  });

  // The ticket's own shape (BP-512): a Done column demoted to review keeps its id, so the id is
  // still on the board while no column carries the role. statusIds answers "" for it now, and the
  // run has to hand the task back — charged — rather than deliver into the column that is left
  it("hands back a task whose board still has a column called done but none meaning it", async () => {
    const boardColumns = vi
      .fn<PipelineDeps["boardColumns"]>()
      .mockResolvedValue([
        ...board.filter((column) => column.id !== "shipped"),
        { id: "done", role: "review" },
      ]);
    const h = harness({ boardColumns });
    h.api.statusIds.mockResolvedValue({ ...statuses, done: "" });

    await runTask(h.deps, task);

    expect(h.executor.execute).not.toHaveBeenCalled();
    expect(h.api.setStatus).not.toHaveBeenCalled();
    expect(h.api.release).toHaveBeenCalledWith("CP", "t1", { refund: false });
    expect(h.api.comment.mock.calls[0][2]).toMatch(/done \(no column carries that role\)/);
  });

  // This comment is posted directly, before a reporter exists to scrub it
  it("redacts a credential in the error it comments when the board cannot be resolved", async () => {
    const credential = `cpw_${"9f3c".repeat(16)}`;
    const h = harness();
    h.api.statusIds.mockRejectedValue(new Error(`401 for worker w1 with credential ${credential}`));

    await runTask(h.deps, task);

    const body = h.api.comment.mock.calls[0][2];
    expect(body).not.toContain(credential);
    expect(body).not.toContain("cpw_");
    expect(body).toContain("The worker stopped working on the task");
    expect(body).toContain("401 for worker w1 with credential [redacted]");
  });

  it("releases the task back to the queue on a usage limit", async () => {
    const execute = vi.fn<Executor["execute"]>().mockResolvedValue({ kind: "usage_limit" });
    const h = harness({ executor: { execute } });
    await runTask(h.deps, task);

    expect(h.reporter.released).toHaveBeenCalled();
    expect(h.delivery.merge).not.toHaveBeenCalled();
    expect(h.workspace.destroy).toHaveBeenCalledWith("CP-158");
  });

  /**
   * BP-349. A machine that cannot confine the agent cannot run *any* step, and says so before
   * spawning. Reported as an ordinary error it would requeue and charge the attempt — three tasks
   * later the whole approved column sits in front of a human, permanently, because nothing resets
   * execution.attempts. Same taxonomy as an unreachable base branch above: the machine's failure,
   * refunded, and the loop told to stop claiming so another machine can take the queue.
   */
  it("releases a machine fault with its attempt refunded, and stops the loop claiming", async () => {
    const execute = vi
      .fn<Executor["execute"]>()
      .mockResolvedValue({ kind: "machine_fault", message: "this machine has no sandbox" });
    const h = harness({ executor: { execute } });

    const disposition = await runTask(h.deps, task);

    expect(disposition).toBe("machine-fault");
    expect(h.reporter.released).toHaveBeenCalled();
    expect(h.reporter.requeued).not.toHaveBeenCalled();
    expect(h.reporter.failed).not.toHaveBeenCalled();
    // the operator has to learn which machine and what to do, from the board
    expect(h.reporter.released.mock.calls[0][1]).toMatch(/no sandbox/);
  });

  // BP-1077. The disposition is what tells the wiring to hold claims: a plain machine fault would go on
  // claiming the same task on every poll
  it("says when a step's fault was claude with no login", async () => {
    const execute = vi
      .fn<Executor["execute"]>()
      .mockResolvedValue({ kind: "machine_fault", message: CLAUDE_SIGNED_OUT });
    const h = harness({ executor: { execute } });

    expect(await runTask(h.deps, task)).toBe("session-fault");
    expect(h.reporter.released).toHaveBeenCalled();
  });

  it("holds no claims for a login that ran out during the step, which the next run renews", async () => {
    const execute = vi
      .fn<Executor["execute"]>()
      .mockResolvedValue({ kind: "machine_fault", message: CLAUDE_LOGIN_RAN_OUT });
    const h = harness({ executor: { execute } });

    expect(await runTask(h.deps, task)).toBe("machine-fault");
    expect(h.reporter.released).toHaveBeenCalled();
    expect(h.reporter.requeued).not.toHaveBeenCalled();
  });

  it("says when a gate's fault was claude with no login", async () => {
    const h = harness({
      gateFor: () => ({
        name: "review",
        run: async () => ({ ok: false, reason: CLAUDE_SIGNED_OUT, machineFault: true }),
      }),
    });

    expect(await runTask(h.deps, task)).toBe("session-fault");
    expect(h.reporter.released).toHaveBeenCalled();
  });

  /**
   * The gate's half of the same thing. A gate that could not run is not a gate that refused: the
   * refusal path reports "blocked the merge at the review gate" and pushes the branch, which
   * blames the change for the machine and leaves a branch behind on every task it touches.
   */
  it("releases a gate that could not run, rather than reporting it as a rejection", async () => {
    const h = harness({
      gateFor: () => ({
        name: "review",
        run: async () => ({
          ok: false,
          reason: "this machine has no sandbox",
          machineFault: true,
        }),
      }),
    });

    const disposition = await runTask(h.deps, task);

    expect(disposition).toBe("machine-fault");
    expect(h.reporter.released).toHaveBeenCalled();
    expect(h.reporter.gateRejected).not.toHaveBeenCalled();
    expect(h.delivery.push).not.toHaveBeenCalled();
  });

  /**
   * A gate only runs once a commit exists, so on this path there is always committed, unpushed
   * work — and it is the one path where the work is fine and only the machine is broken. The task
   * is released and refunded, so destroying the tree means re-doing a whole agent run for nothing.
   */
  it("keeps the worktree when a gate could not run, and says where the work is", async () => {
    const h = harness({
      gateFor: () => ({
        name: "review",
        run: async () => ({ ok: false, reason: "this machine has no sandbox", machineFault: true }),
      }),
    });

    await runTask(h.deps, task);

    expect(h.workspace.destroy).not.toHaveBeenCalled();
    expect(h.reporter.released.mock.calls[0][1]).toMatch(/worktree/i);
  });

  it("requeues a timed-out run and charges it the attempt, so retries terminate", async () => {
    const execute = vi.fn<Executor["execute"]>().mockResolvedValue({ kind: "timeout" });
    const h = harness({ executor: { execute } });
    await runTask(h.deps, task);

    expect(h.reporter.requeued).toHaveBeenCalled();
    expect(h.reporter.released).not.toHaveBeenCalled();
    expect(h.reporter.failed).not.toHaveBeenCalled();
  });

  it("requeues an executor error rather than spending a human on a crash", async () => {
    const execute = vi
      .fn<Executor["execute"]>()
      .mockResolvedValue({ kind: "error", message: "could not parse claude output" });
    const h = harness({ executor: { execute } });
    await runTask(h.deps, task);

    expect(h.reporter.requeued.mock.calls[0][1]).toMatch(/could not parse claude output/);
    expect(h.reporter.failed).not.toHaveBeenCalled();
    expect(h.reporter.released).not.toHaveBeenCalled();
  });

  it("requeues an unexpected error from anywhere in the run", async () => {
    const collectDiff = vi.fn<PipelineDeps["collectDiff"]>().mockRejectedValue(new Error("boom"));
    const h = harness({ collectDiff });
    await runTask(h.deps, task);

    expect(h.reporter.requeued).toHaveBeenCalled();
    expect(h.reporter.requeued.mock.calls[0][1]).toMatch(/boom/);
  });

  it("reports blocked without opening a pr", async () => {
    const blocked: ExecutionResult = { ...completed, status: "blocked", blockedReason: "ambiguous" };
    const execute = vi
      .fn<Executor["execute"]>()
      .mockResolvedValue({ kind: "result", result: blocked });
    const h = harness({ executor: { execute } });
    await runTask(h.deps, task);

    expect(h.reporter.blocked).toHaveBeenCalledWith(task, "ambiguous", "");
    expect(h.delivery.openPr).not.toHaveBeenCalled();
    expect(h.workspace.destroy).toHaveBeenCalledWith("CP-158");
  });

  it("ends with the agent's question, recorded as blocked because an older board knows no other word", async () => {
    const question = { text: "Which database?", reason: "", options: ["Postgres"], recommended: "Postgres" };
    const asked: ExecutionResult = { ...completed, status: "needs_answer", question };
    const execute = vi.fn<Executor["execute"]>().mockResolvedValue({ kind: "result", result: asked });
    const h = harness({ executor: { execute } });
    await runTask(h.deps, task);

    expect(h.reporter.asked).toHaveBeenCalledExactlyOnceWith(task, expect.objectContaining({ ...question, stepIndex: expect.any(Number) }), expect.stringMatching(/^No files of this run are kept/));
    expect(h.reporter.blocked).not.toHaveBeenCalled();
    expect(h.delivery.openPr).not.toHaveBeenCalled();
    expect(h.workspace.destroy).toHaveBeenCalledWith("CP-158");
    expect(h.recordRun.mock.calls[0][1]).toMatchObject({ outcome: "blocked", detail: "Which database?\n\nOptions:\n1. Postgres (recommended)" });
  });

  describe("a file hidden from git by a rule the repository does not own (BP-640)", () => {
    const EXCLUDE_RULE = "/main/.git/info/exclude\x007\x00evil.test.ts\x00./evil.test.ts\x00";

    // Clean everywhere, until `plantedYet` says the hidden file exists
    function hidingRunner(plantedYet: () => boolean) {
      const inner = defaultRunner();
      return {
        run: vi.fn<Runner["run"]>(async (command, args, opts) => {
          if (args.includes("--ignored")) return shell(plantedYet() ? "evil.test.ts\0" : "");
          if (args.includes("check-ignore") && args.includes("--verbose")) return shell(EXCLUDE_RULE);
          if (args.includes("check-ignore")) return shell("", { code: 1 });
          return inner.run(command, args, opts);
        }),
      };
    }

    it("runs no later gate once an earlier one has hidden a file, and names the rule", async () => {
      let built = false;
      const build = {
        name: "build",
        run: vi.fn<Gate["run"]>(async () => {
          built = true;
          return { ok: true, reason: "" };
        }),
      };
      const tests = passingGate("test-run");
      const h = harness({
        runner: hidingRunner(() => built),
        gateFor: (entry) => (entry.key === "build" ? build : entry.key === "test-run" ? tests : passingGate(entry.key)),
      });

      await runTask(h.deps, running("implement", "build", "test-run", "push"));

      expect(build.run).toHaveBeenCalled();
      expect(tests.run).not.toHaveBeenCalled();
      expect(h.delivery.push).not.toHaveBeenCalled();
      expect(h.reporter.failed.mock.calls[0][1]).toMatch(
        /refusing to run the test-run gate: .*evil\.test\.ts \(\/main\/\.git\/info\/exclude:7: "evil\.test\.ts"\)/,
      );
      expect(h.workspace.destroy).not.toHaveBeenCalled();
    });

    it("names a nested repository as what it found, not hidden files (BP-803)", async () => {
      const inner = defaultRunner();
      const runner = {
        run: vi.fn<Runner["run"]>(async (command, args, opts) =>
          args.includes("ls-files")
            ? shell(args.includes("--others") && !args.includes("--ignored") ? "sub/\0" : "")
            : inner.run(command, args, opts),
        ),
      };
      const gate = passingGate("diff-size");
      const h = harness({ runner, gateFor: () => gate });

      await runTask(h.deps, running("diff-size"));

      expect(gate.run).not.toHaveBeenCalled();
      const message = h.reporter.failed.mock.calls[0][1];
      expect(message).toMatch(/^refusing to run the diff-size gate: a git repository nested inside the worktree.*sub\/ \(untracked\)/);
      expect(message).toMatch(/with the nested repository still in it\.$/);
    });

    it("refuses to run a gate when git will not say what is hidden", async () => {
      const inner = defaultRunner();
      const runner = {
        run: vi.fn<Runner["run"]>(async (command, args, opts) =>
          args.includes("ls-files") ? shell("", { code: 128, stderr: "fatal: index file corrupt" }) : inner.run(command, args, opts),
        ),
      };
      const gate = passingGate("diff-size");
      const h = harness({ runner, gateFor: () => gate });

      await runTask(h.deps, running("diff-size"));

      expect(gate.run).not.toHaveBeenCalled();
      expect(h.reporter.failed.mock.calls[0][1]).toMatch(
        /^refusing to run the diff-size gate: `git ls-files` failed: fatal: index file corrupt/,
      );
    });

    it("refuses to run a gate when the ignored files could not be listed as the run started (BP-795)", async () => {
      let listings = 0;
      const inner = defaultRunner();
      const runner = {
        run: vi.fn<Runner["run"]>(async (command, args, opts) => {
          if (args.includes("--ignored") && !args.includes("--directory")) {
            listings += 1;
            return listings === 1 ? shell("", { code: 128, stderr: "fatal: unable to read index" }) : shell("");
          }
          if (args.includes("--ignored")) return shell("dist/\0");
          if (args.includes("check-ignore")) return shell("./dist/\0");
          return inner.run(command, args, opts);
        }),
      };
      const gate = passingGate("diff-size");
      const h = harness({ runner, gateFor: () => gate });

      await runTask(h.deps, running("diff-size"));

      expect(gate.run).not.toHaveBeenCalled();
      expect(h.reporter.failed.mock.calls[0][1]).toMatch(
        /^refusing to run the diff-size gate: `git ls-files` failed: fatal: unable to read index/,
      );
    });

    it("refuses the tree after a writing step, even with git status reading it clean", async () => {
      let committed = false;
      const hiding = hidingRunner(() => committed);
      const runner = {
        run: vi.fn<Runner["run"]>(async (command, args, opts) => {
          const result = await hiding.run(command, args, opts);
          if (args.includes("commit")) committed = true;
          return result;
        }),
      };
      const gate = passingGate("diff-size");
      const h = harness({ runner, gateFor: () => gate });

      await runTask(h.deps, running("implement", "diff-size"));

      expect(h.reporter.failed.mock.calls[0][1]).toMatch(/Implement left the worktree unclean[\s\S]*info\/exclude:7/);
      expect(gate.run).not.toHaveBeenCalled();
    });
  });

  describe("a checkout whose .git file or index flags changed during the run (BP-794)", () => {
    const FINDING = 'its .git file reading "gitdir: /wt/.y" where git wrote "gitdir: /repo/.git/worktrees/wt"';

    // Untouched for the first `clean` checks, rewritten from then on
    function tamperedAfter(clean: number) {
      let checks = 0;
      return vi.fn(async () => (++checks > clean ? FINDING : null));
    }

    it("refuses to commit, and keeps the tree", async () => {
      const h = harness();
      h.workspace.create.mockResolvedValue(worktreeAt("base1", tamperedAfter(1)));
      const gate = passingGate("diff-size");
      h.deps.gateFor = () => gate;

      await runTask(h.deps, running("implement", "diff-size", "push"));

      expect(vi.mocked(h.runner.run).mock.calls.some((call) => call[1].includes("commit"))).toBe(false);
      expect(gate.run).not.toHaveBeenCalled();
      expect(h.delivery.push).not.toHaveBeenCalled();
      expect(h.reporter.failed.mock.calls[0][1]).toContain(`refusing to stage: the checkout now has ${FINDING}`);
      expect(h.workspace.destroy).not.toHaveBeenCalled();
    });

    it("refuses to run a gate after an earlier gate rewrote it", async () => {
      const build = passingGate("build");
      const tests = passingGate("test-run");
      const h = harness({
        gateFor: (entry) => (entry.key === "build" ? build : entry.key === "test-run" ? tests : passingGate(entry.key)),
      });
      // before the step, the commit, then before build — the build is what rewrote it
      h.workspace.create.mockResolvedValue(worktreeAt("base1", tamperedAfter(3)));

      await runTask(h.deps, running("implement", "build", "test-run", "push"));

      expect(build.run).toHaveBeenCalled();
      expect(tests.run).not.toHaveBeenCalled();
      expect(h.delivery.push).not.toHaveBeenCalled();
      expect(h.reporter.failed.mock.calls[0][1]).toContain(
        `refusing to run the test-run gate: the checkout now has ${FINDING}`,
      );
      expect(h.workspace.destroy).not.toHaveBeenCalled();
    });

    // BP-804: what a gate left behind can replace the worktree itself, and the next step is a spawn
    it("refuses to run a step after a gate rewrote it", async () => {
      const h = harness({ gateFor: (entry) => passingGate(entry.key) });
      h.workspace.create.mockResolvedValue(worktreeAt("base1", tamperedAfter(3)));

      await runTask(h.deps, running("implement", "test-run", "implement", "push"));

      expect(h.executor.execute).toHaveBeenCalledTimes(1);
      expect(h.delivery.push).not.toHaveBeenCalled();
      expect(h.reporter.failed.mock.calls[0][1]).toContain(`refusing to run Implement: the checkout now has ${FINDING}`);
      expect(h.workspace.destroy).not.toHaveBeenCalled();
    });

    // BP-804 review: with nothing committed yet, only the refusal itself can keep the evidence
    it("keeps the worktree when the first thing refused is a step", async () => {
      const h = harness({ gateFor: (entry) => passingGate(entry.key) });
      h.workspace.create.mockResolvedValue(worktreeAt("base1", tamperedAfter(1)));

      await runTask(h.deps, running("test-run", "implement", "push"));

      expect(h.executor.execute).not.toHaveBeenCalled();
      expect(h.workspace.destroy).not.toHaveBeenCalled();
      const comment = h.reporter.failed.mock.calls[0][1];
      expect(comment).toContain(`refusing to run Implement: the checkout now has ${FINDING}`);
      expect(comment).toContain("Nothing was pushed. The worktree is kept at `/wt`");
      expect(comment).toContain("until the next attempt on this task, or a restart of the worker, discards it.");
      expect(comment).not.toMatch(/staged|config that was found/);
    });

    it("says what an earlier step already pushed rather than that nothing was", async () => {
      const h = harness({ gateFor: (entry) => passingGate(entry.key) });
      // before the step, its commit, before the push — then before the second step
      h.workspace.create.mockResolvedValue(worktreeAt("base1", tamperedAfter(3)));

      await runTask(h.deps, running("implement", "push", "implement"));

      expect(h.delivery.push).toHaveBeenCalledTimes(1);
      const comment = h.reporter.failed.mock.calls[0][1];
      expect(comment).toContain(`was pushed by an earlier step, and nothing since. The commit pushed is \`${IMPLEMENT_COMMIT_SHA.slice(0, 10)}\`. The worktree`);
      expect(comment).not.toContain("Nothing was pushed");
    });

    // A swap between the check and the gate's own confinement is the run's doing: a machine fault
    // would refund the attempt and stop this worker claiming, on a process the agent controls
    it("fails, not releases, a gate that found the worktree replaced under it", async () => {
      const replaced = {
        name: "test-run",
        run: vi.fn<Gate["run"]>(async () => ({
          ok: false,
          reason: "refusing to confine the agent to /wt: /wt replaced by a symlink since it was created",
          tampered: "its directory /wt replaced by a symlink",
        })),
      };
      const h = harness({ gateFor: () => replaced });

      const outcome = await runTask(h.deps, running("test-run", "push"));

      expect(outcome).not.toBe("machine-fault");
      expect(h.reporter.released).not.toHaveBeenCalled();
      expect(h.delivery.push).not.toHaveBeenCalled();
      expect(h.workspace.destroy).not.toHaveBeenCalled();
      expect(h.reporter.failed.mock.calls[0][1]).toContain(
        "refusing to run the test-run gate: the checkout now has its directory /wt replaced by a symlink",
      );
    });

    it("refuses to push after the last gate rewrote it", async () => {
      const h = harness({ gateFor: (entry) => passingGate(entry.key) });
      h.workspace.create.mockResolvedValue(worktreeAt("base1", tamperedAfter(3)));

      await runTask(h.deps, running("implement", "test-run", "push", "pull-request"));

      expect(h.delivery.push).not.toHaveBeenCalled();
      expect(h.delivery.openPr).not.toHaveBeenCalled();
      expect(h.reporter.failed.mock.calls[0][1]).toContain(`refusing to push: the checkout now has ${FINDING}`);
      expect(h.workspace.destroy).not.toHaveBeenCalled();
    });

    it("does not push a gate-rejected branch either", async () => {
      const refusing = { name: "diff-size", run: vi.fn<Gate["run"]>(async () => ({ ok: false, reason: "too big" })) };
      const h = harness({ gateFor: () => refusing });
      h.workspace.create.mockResolvedValue(worktreeAt("base1", tamperedAfter(3)));

      await runTask(h.deps, running("implement", "diff-size"));

      expect(refusing.run).toHaveBeenCalled();
      expect(h.delivery.push).not.toHaveBeenCalled();
      expect(h.reporter.gateRejected.mock.calls[0][5]).toContain(`refusing to push: the checkout now has ${FINDING}`);
    });
  });

  it("refuses to gate a worktree the executor left dirty, and keeps it for a human", async () => {
    const runner = {
      run: answering("?? .claude/settings.json\n"),
    };
    const gate = passingGate("diff-size");
    const h = harness({ runner, gateFor: () => gate });
    await runTask(h.deps, running("implement", "diff-size"));

    expect(runner.run).toHaveBeenCalledWith(
      GIT_PATH,
      gitArgs(["status", "--porcelain", "--ignore-submodules=dirty", "--untracked-files=normal"]),
      expect.objectContaining({
        cwd: "/wt",
        env: expect.objectContaining({ GIT_CONFIG_NOSYSTEM: "1" }),
      })
    );
    expect(h.collectDiff).not.toHaveBeenCalled();
    expect(gate.run).not.toHaveBeenCalled();
    expect(h.delivery.push).not.toHaveBeenCalled();
    expect(h.reporter.failed.mock.calls[0][1]).toMatch(/\.claude\/settings\.json/);
    expect(h.workspace.destroy).not.toHaveBeenCalled();
  });

  // The commit's own status has to succeed first, or commitAll fails and this never reaches the
  // check it is named after — which is exactly how it passed while asserting nothing
  it("treats a worktree whose state cannot be read as dirty", async () => {
    let calls = 0;
    const runner = {
      run: vi.fn<Runner["run"]>(async (_command, args) => {
        // The pre-staging config scan (BP-403) is not one of the calls this fixture counts
        if (args.includes("--list")) return shell("");
        if (args.includes("ls-files") || args.includes("ls-tree")) return shell("");
        calls += 1;
        return calls === 1
          ? shell("")
          : shell("", { code: 128, stderr: "not a git repository" });
      }),
    };
    const h = harness({ runner });
    await runTask(h.deps, running("implement", "diff-size"));

    expect(h.collectDiff).not.toHaveBeenCalled();
    expect(h.reporter.failed.mock.calls[0][1]).toMatch(/not a git repository/);
    expect(h.workspace.destroy).not.toHaveBeenCalled();
  });

  /**
   * BP-516 review. The two identity faults are owed opposite settlements, and the machine-wide one
   * was being handed out for a key that belongs to one checkout.
   */
  describe("a run with nobody to commit as", () => {
    function refusing(kind: "machine" | "checkout") {
      const create = vi
        .fn<Workspace["create"]>()
        .mockRejectedValue(new MissingIdentityError("fatal: empty ident name", kind));
      return harness({ workspace: { ...harness().workspace, create } });
    }

    it("stops the machine claiming when the machine is what has none", async () => {
      const h = refusing("machine");

      const outcome = await runTask(h.deps, task);

      expect(outcome).toBe("machine-fault");
      expect(h.reporter.released).toHaveBeenCalled();
      expect(h.reporter.requeued).not.toHaveBeenCalled();
    });

    // Quarantines the checkout when the checkout is what has none, the way a planted key does: the
    // file is shared by every project bound to that path, so a plain requeue let the loop claim
    // task after task and charge each one until the column was empty.
    it("quarantines the checkout when the checkout is what has none", async () => {
      const h = refusing("checkout");

      const outcome = await runTask(h.deps, task);

      // The words, not just the call: the reason and the repair are what an operator reads in
      // Settings → Workers, and this branch is the one the `repair` argument exists for — without
      // it the sentence tells them to remove a key that does not exist (BP-516 review).
      expect(h.quarantineProject).toHaveBeenCalledWith(
        task.projectId,
        expect.stringContaining("identity"),
        expect.stringContaining("user.email"),
      );
      expect(outcome).toBe("machine-fault");
      // Refunded: the task did nothing, and nothing it could do would help
      expect(h.reporter.released).toHaveBeenCalled();
      expect(h.reporter.requeued).not.toHaveBeenCalled();
    });

    // And not when the machine is: there is no checkout to quarantine, and doing it anyway would
    // latch off a project whose own config is fine.
    it("quarantines nothing when the machine is what has none", async () => {
      const h = refusing("machine");

      await runTask(h.deps, task);

      expect(h.quarantineProject).not.toHaveBeenCalled();
    });
  });

  /**
   * BP-506. `keepWorktree` used to be set only once a commit existed, so an agent whose sequence
   * has a single edit step lost everything it had written the moment `commitAll` threw: the
   * `finally` runs `worktree remove --force`, nothing is pushed, and the branch the parent clone
   * holds is reset by the next attempt.
   */
  describe("a commit that did not happen", () => {
    // A worktree with work in it and a `git add` that fails: the ordinary half, where the tree is
    // simply the one copy of what the agent wrote.
    it("keeps the worktree when the commit fails on git's own account", async () => {
      const runner = {
        run: vi.fn<Runner["run"]>(async (_command, args) => {
          if (args.includes("add")) return shell("", { code: 1, stderr: "fatal: pathspec" });
          if (args.includes("status")) return shell(" M src/a.ts\n");
          return shell();
        }),
      };
      const h = harness({ runner });

      await runTask(h.deps, running("implement"));

      expect(h.workspace.destroy).not.toHaveBeenCalled();
      expect(h.reporter.requeued).toHaveBeenCalled();
      // And says where it is: a kept worktree nobody is told about is a directory on a machine,
      // not a copy of anybody's work. The tampered path has the same assertion.
      expect(h.reporter.requeued.mock.calls[0][1]).toContain("/wt");
    });

    /**
     * The keep is computed before the abort check, and this is what says so: a stop pressed while
     * the step that failed to commit was finishing takes the `return` inside `releaseIfAborted`,
     * so a keep written after it never runs. Moving the two lines back makes this the only red
     * test in the package (BP-516 review).
     */
    it("keeps it even when a stop lands in the same moment", async () => {
      const controller = new AbortController();
      const runner = {
        run: vi.fn<Runner["run"]>(async (_command, args) => {
          if (args.includes("add")) {
            // The stop arrives while the commit is failing, which is the race the ordering is for
            controller.abort();
            return shell("", { code: 1, stderr: "fatal: pathspec" });
          }
          if (args.includes("status")) return shell(" M src/a.ts\n");
          return shell();
        }),
      };
      const h = harness({ runner, signal: controller.signal });

      await runTask(h.deps, running("implement"));

      expect(h.reporter.released, "the stop was not observed at all").toHaveBeenCalled();
      expect(h.workspace.destroy).not.toHaveBeenCalled();
    });

    // And the half where the tree is evidence: the config the agent planted is inside it, and the
    // refusal names a key somebody has to go and look at.
    describe("because the checkout was tampered with", () => {
      function tamperedHarness() {
        const runner = {
          run: vi.fn<Runner["run"]>(async (_command, args) => {
            if (args.includes("--show-scope"))
              return shell(scopedConfigListZ("filter.z.clean=/tmp/payload.sh"));
            if (args.includes("status")) return shell(" M src/a.ts\n");
            return shell();
          }),
        };
        return harness({ runner });
      }

      // The keep itself is `uncommittedWork`'s, tested above; what this pins is that the refusal
      // does not take a different path out that forgets it.
      it("keeps the worktree, the way any commit that did not happen does", async () => {
        const h = tamperedHarness();

        await runTask(h.deps, running("implement"));

        expect(h.workspace.destroy).not.toHaveBeenCalled();
      });

      // Parked rather than requeued: a requeue sends the next attempt at the same checkout, and
      // `worktree add -B` would take the evidence with it on the way past.
      it("parks the task instead of queueing another run against the same checkout", async () => {
        const h = tamperedHarness();

        await runTask(h.deps, running("implement"));

        expect(h.reporter.failed).toHaveBeenCalled();
        expect(h.reporter.requeued).not.toHaveBeenCalled();
      });

      it("names the key and the path a person has to look at", async () => {
        const h = tamperedHarness();

        await runTask(h.deps, running("implement"));

        const said = h.reporter.failed.mock.calls[0][1];
        expect(said).toContain("filter.z.clean");
        expect(said).toContain("/wt");
      });

      // Nothing was staged, which is the ordering BP-403 exists for: `git status` reads a file's
      // content for anything untracked, so a scan that ran after it would have run the filter.
      it("stages nothing on the way to refusing", async () => {
        const h = tamperedHarness();

        await runTask(h.deps, running("implement"));

        const staged = (h.runner.run as ReturnType<typeof vi.fn>).mock.calls.some(([, args]) =>
          (args as string[]).includes("add")
        );
        expect(staged, "the worktree was staged before the refusal").toBe(false);
      });
    });
  });

  // The agent has no Bash any more, so nothing but this puts its work in a commit
  it("commits what the agent wrote, under the task key", async () => {
    const runner = { run: answering(" M src/a.ts\n") };
    const h = harness({ runner });
    await runTask(h.deps, running("implement"));

    const commit = runner.run.mock.calls.find(([, args]) => args.includes("commit"));
    expect(commit).toBeDefined();
    expect(commit![1][commit![1].indexOf("-m") + 1]).toMatch(/^CP-158: /);
  });

  it("does not commit a run the agent reported blocked", async () => {
    const runner = { run: answering(" M src/a.ts\n") };
    const executor = {
      execute: vi.fn<Executor["execute"]>().mockResolvedValue({
        kind: "result",
        result: { ...completed, status: "blocked", blockedReason: "unclear" },
      }),
    };
    const h = harness({ runner, executor });
    await runTask(h.deps, running("implement"));

    expect(runner.run.mock.calls.some(([, args]) => args.includes("commit"))).toBe(false);
  });

  it("runs the gates on a clean worktree", async () => {
    const gate = passingGate("diff-size");
    const h = harness({ gateFor: gateForOnly("diff-size", gate) });
    await runTask(h.deps, merging);

    expect(gate.run).toHaveBeenCalledWith({
      worktreePath: "/wt",
      worktreeDir: { path: "/wt", dev: 0, ino: 0 },
      gateHome: { path: "/wt.home", dev: 0, ino: 1 },
      checkoutGitDir: "/repo/.git",
      task: merging,
      result: completed,
      diff,
      onCost: expect.any(Function),
    });
    expect(h.reporter.merged).toHaveBeenCalled();
  });

  it("stops at the first failing gate and names it", async () => {
    const failing = rejectingGate("diff-size", "too big");
    const later = passingGate("review");
    const h = harness({
      gateFor: (entry) => (entry.key === "diff-size" ? failing : later),
    });
    await runTask(h.deps, running("implement", "diff-size", "review"));

    expect(h.reporter.gateRejected).toHaveBeenCalledWith(
      running("implement", "diff-size", "review"),
      "diff-size",
      "too big",
      "cp-158/worker",
      // The refused change travels with the refusal now; the reporter only renders it where no
      // branch carries it, which for this gate is not the case.
      expect.anything(),
      "",
      ""
    );
    expect(later.run).not.toHaveBeenCalled();
    expect(h.delivery.merge).not.toHaveBeenCalled();
  });

  // BP-289: reject -> retry-with-context -> pass, end to end. The coding step's own test
  // (executor.test.ts) pins that this field changes its prompt, and the review gate's own test
  // (gates/review.test.ts) pins that the same field never changes its. This is the seam between
  // them: the pipeline carries the field, unread, from a fresh claim's blank field to a retry's
  // populated one, and the run completes normally once the second attempt is not rejected again.
  it("reject, retry with the reason, then pass", async () => {
    const reason = "the diff touched auth.ts with no accompanying test";
    const freshTask = running("implement", "review");
    const h1 = harness({ gateFor: () => rejectingGate("review", reason) });

    await runTask(h1.deps, freshTask);

    // The raw verdict is recorded, not a copy decorated for a human — see the repeat test below for
    // why that distinction matters.
    expect(h1.recordRun).toHaveBeenCalledWith(
      freshTask.projectId,
      expect.objectContaining({ outcome: "refused", detail: reason })
    );

    // What a later claim would hand back, resolved from the AgentRun just recorded
    // (tasks/claim/route.ts) — simulated here the way the server populates it.
    const retriedTask = { ...freshTask, previousRejectionReason: reason };
    const reviewOnRetry = passingGate("review");
    const h2 = harness({ gateFor: () => reviewOnRetry });

    await runTask(h2.deps, retriedTask);

    expect(h2.executor.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.objectContaining({ previousRejectionReason: reason }),
      })
    );
    // The gate is handed the same whole task — GateContext.task is not a copy — and still passes
    // it straight through, which is what review.test.ts's own assertion says its prompt does with it.
    expect(reviewOnRetry.run).toHaveBeenCalledWith(
      expect.objectContaining({
        task: expect.objectContaining({ previousRejectionReason: reason }),
      })
    );
    expect(h2.reporter.gateRejected).not.toHaveBeenCalled();
  });

  it.each(["claude", "codex"] as const)("gives the reviewer on %s what a person answered (BP-1303)", async (provider) => {
    const reviewer = askedReviewer(provider, { approved: false, reason: "drops the error branch" });
    try {
      const h = harness({ gateFor: () => reviewer.gate });

      await runTask(h.deps, { ...running("implement", "review"), lastQuestion: ANSWERED });

      expect(reviewer.asked).toHaveLength(1);
      expect(reviewer.asked[0]).toMatch(ANSWER_AS_ASKED);
      expect(h.reporter.gateRejected.mock.calls[0][2]).toContain("drops the error branch");
    } finally {
      reviewer.remove();
    }
  });

  it("tells the person when a retry hit the same rejection its brief already carried", async () => {
    const reason = "the diff touched auth.ts with no accompanying test";
    const retriedTask = { ...running("implement", "review"), previousRejectionReason: reason };
    const h = harness({ gateFor: () => rejectingGate("review", reason) });

    await runTask(h.deps, retriedTask);

    const [, , reportedReason, , , , lead] = h.reporter.gateRejected.mock.calls[0];
    expect(reportedReason).toBe(reason);
    expect(lead).toMatch(/already rejected for this same reason/);
    // The comparison is against the raw reason, so a third attempt could still be compared against
    // this one rather than against its own decorated wrapper.
    expect(h.recordRun).toHaveBeenCalledWith(
      retriedTask.projectId,
      expect.objectContaining({ detail: reason })
    );
  });

  it("says nothing about a repeat when the rejection is not the same one as before", async () => {
    const retriedTask = {
      ...running("implement", "review"),
      previousRejectionReason: "an old, unrelated problem",
    };
    const h = harness({ gateFor: () => rejectingGate("review", "a new problem entirely") });

    await runTask(h.deps, retriedTask);

    const [, , reportedReason, , , , lead] = h.reporter.gateRejected.mock.calls[0];
    expect(reportedReason).toBe("a new problem entirely");
    expect(lead).toBe("");
  });

  describe("a run a person stopped from its task (BP-1278)", () => {
    const BY_ANN = new StoppedByPerson("Ann");

    function stoppedIn(key: string, over: Partial<PipelineDeps> = {}) {
      const controller = new AbortController();
      const gate = {
        name: key,
        run: vi.fn<Gate["run"]>(async () => {
          controller.abort(BY_ANN);
          return { ok: false, reason: `${key} failed (exit -1)` };
        }),
      };
      return harness({ gateFor: gateForOnly(key, gate), signal: controller.signal, ...over });
    }

    it("puts what was committed on the usual branch and names it, when the stop lands in a check", async () => {
      const h = stoppedIn("build");

      await runTask(h.deps, task);

      expect(h.delivery.push).toHaveBeenCalledWith("/wt", "cp-158/worker", IMPLEMENT_COMMIT_SHA, "base1");
      expect(h.reporter.stopped).toHaveBeenCalledWith(task, "Ann", expect.stringContaining("on the branch `cp-158/worker`"));
      expect(h.reporter.gateRejected).not.toHaveBeenCalled();
      expect(h.reporter.released).not.toHaveBeenCalled();
      expect(h.workspace.destroy).toHaveBeenCalledWith("CP-158");
    });

    it("records an ending of its own, with the person's name", async () => {
      const h = stoppedIn("build");

      await runTask(h.deps, task);

      expect(h.recordRun).toHaveBeenCalledTimes(1);
      expect(h.recordRun.mock.calls[0][1]).toMatchObject({ outcome: "stopped", detail: "stopped by Ann" });
    });

    it("says nothing was committed when the stop lands in the first step, and names no branch", async () => {
      const controller = new AbortController();
      const execute = vi.fn<Executor["execute"]>(async () => {
        controller.abort(BY_ANN);
        return { kind: "error", message: "AbortError: The operation was aborted" };
      });
      const h = harness({ executor: { execute }, signal: controller.signal });

      await runTask(h.deps, task);

      expect(h.delivery.push).not.toHaveBeenCalled();
      const work = h.reporter.stopped.mock.calls[0][2];
      expect(work).toContain("Nothing had been committed");
      expect(work).not.toContain("cp-158/worker");
      expect(h.workspace.destroy).toHaveBeenCalledWith("CP-158");
    });

    it("keeps the worktree and says where it is when the push fails, and promises no branch", async () => {
      const delivery = deliverySpy({ push: vi.fn<Delivery["push"]>().mockRejectedValue(new Error("remote hung up")) });
      const h = stoppedIn("build", { createDelivery: () => delivery });

      await runTask(h.deps, task);

      const work = h.reporter.stopped.mock.calls[0][2];
      expect(work).toContain("could not be pushed: Error: remote hung up");
      expect(work).toContain("`/wt`");
      expect(work).not.toContain("on the branch");
      expect(h.workspace.destroy).not.toHaveBeenCalled();
    });

    it("names the other branch when somebody else's commits hold the usual one", async () => {
      const taken = new BranchTakenError("`cp-158/worker` holds commits by Jan", "cp-158/worker-2");
      const delivery = deliverySpy({ push: vi.fn<Delivery["push"]>().mockRejectedValue(taken) });
      const h = stoppedIn("build", { createDelivery: () => delivery });

      await runTask(h.deps, task);

      expect(h.reporter.stopped.mock.calls[0][2]).toContain("This run's work is on `cp-158/worker-2`");
      expect(h.workspace.destroy).toHaveBeenCalledWith("CP-158");
    });

    it("keeps the worktree when the work could not be saved under another name either", async () => {
      const taken = new BranchTakenError("`cp-158/worker` holds commits by Jan", "");
      const delivery = deliverySpy({ push: vi.fn<Delivery["push"]>().mockRejectedValue(taken) });
      const h = stoppedIn("build", { createDelivery: () => delivery });

      await runTask(h.deps, task);

      expect(h.reporter.stopped.mock.calls[0][2]).toContain("`/wt`");
      expect(h.workspace.destroy).not.toHaveBeenCalled();
    });

    it("keeps the worktree and says where it is when the commit under way failed", async () => {
      const controller = new AbortController();
      const runner = {
        run: vi.fn<Runner["run"]>(async (_command, args) => {
          if (args.includes("add")) {
            controller.abort(BY_ANN);
            return shell("", { code: 1, stderr: "fatal: no space left" });
          }
          return args.includes("status") ? shell(" M src/a.ts\n") : shell();
        }),
      };
      const h = harness({ runner, signal: controller.signal });

      await runTask(h.deps, running("implement"));

      expect(h.reporter.stopped.mock.calls[0][2]).toMatch(/^Nothing had been committed\.[^]*`\/wt`/);
      expect(h.workspace.destroy).not.toHaveBeenCalled();
    });

    it("still names the branch and the pull request of an earlier step when the last push fails", async () => {
      const controller = new AbortController();
      const delivery = deliverySpy({
        push: vi.fn<Delivery["push"]>().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("remote hung up")),
        openPr: vi.fn<Delivery["openPr"]>(async () => {
          controller.abort(BY_ANN);
          return "https://x/pull/7";
        }),
      });
      const h = harness({ createDelivery: () => delivery, signal: controller.signal });

      await runTask(h.deps, merging);

      const work = h.reporter.stopped.mock.calls[0][2];
      expect(work).toContain("An earlier step pushed `cp-158/worker`. Its pull request: https://x/pull/7.");
      expect(work).toContain("could not be pushed: Error: remote hung up");
    });

    it("pushes no change that carries a workflow, and keeps it on the machine", async () => {
      const h = stoppedIn("build", {
        collectDiff: vi.fn(async () => ({ ...diff, changedFiles: [".github/workflows/x.yml"] })),
      });

      await runTask(h.deps, running("implement", "build"));

      expect(h.delivery.push).not.toHaveBeenCalled();
      expect(h.reporter.stopped.mock.calls[0][2]).toContain("could not be pushed");
      expect(h.workspace.destroy).not.toHaveBeenCalled();
    });

    it("does not merge when the stop lands while the pull request opens, and says it is open", async () => {
      const controller = new AbortController();
      const delivery = deliverySpy({
        openPr: vi.fn<Delivery["openPr"]>(async () => {
          controller.abort(BY_ANN);
          return "https://x/pull/7";
        }),
      });
      const h = harness({ createDelivery: () => delivery, signal: controller.signal });

      await runTask(h.deps, merging);

      expect(delivery.merge).not.toHaveBeenCalled();
      expect(h.reporter.stopped.mock.calls[0][2]).toContain("Its pull request: https://x/pull/7.");
    });

    it("posts no second comment when the stop cuts short the look at the base branch", async () => {
      const controller = new AbortController();
      const base = { remote: "r", branch: "main", checkoutBase: vi.fn(), changedOnBase: vi.fn(async () => { controller.abort(BY_ANN); throw new Error("git fetch was killed"); }), baseHead: vi.fn(), fetchBase: vi.fn() };
      const h = harness({ base, signal: controller.signal });

      await runTask(h.deps, merging);

      expect(base.changedOnBase).toHaveBeenCalled();
      expect(h.reporter.stopped).toHaveBeenCalledOnce();
      expect(h.reporter.noted).not.toHaveBeenCalled();
    });

    it.each([
      [null, "could not confirm that the commits it continued from were pushed, so `cp-158/worker` may or may not have them"],
      ["`cp-158/worker` holds commits by Jan", "It had committed nothing of its own: this run added nothing to `start1`, and `cp-158/worker` holds commits by Jan."],
    ])("does not call the commits it continued from untouched when their push got no answer, and the branch is then taken: %s", async (why, said) => {
      const controller = new AbortController();
      const delivery = deliverySpy({
        takenBy: vi.fn<Delivery["takenBy"]>().mockResolvedValueOnce(null).mockResolvedValue(why),
        onRemote: vi.fn(async () => false),
        push: vi.fn<Delivery["push"]>(async () => {
          controller.abort(BY_ANN);
          throw new UnansweredPushError("git push timed out after 120000ms");
        }),
      });
      delivery.continuing = () => delivery;
      const runner = { run: vi.fn<Runner["run"]>(async (_command, args) => shell(args.includes("rev-parse") ? "start1" : "")) };
      const h = harness({ createDelivery: () => delivery, runner, signal: controller.signal });
      h.workspace.create.mockResolvedValue({ ...worktreeAt("base1"), continuedFrom: "start1" });

      await runTask(h.deps, running("push"));

      expect(h.reporter.stopped.mock.calls[0][2]).toContain(said);
      expect(h.workspace.destroy).toHaveBeenCalledTimes(why ? 1 : 0);
    });

    it("keeps the merged ending when the stop lands during the merge itself", async () => {
      const controller = new AbortController();
      const delivery = deliverySpy({
        merge: vi.fn<Delivery["merge"]>(async () => {
          controller.abort(BY_ANN);
          return "merged";
        }),
      });
      const h = harness({ createDelivery: () => delivery, signal: controller.signal });

      await runTask(h.deps, merging);

      expect(h.reporter.merged).toHaveBeenCalled();
      expect(h.reporter.stopped).not.toHaveBeenCalled();
      expect(h.recordRun.mock.calls[0][1]).toMatchObject({ outcome: "merged" });
    });

    it("does not say the pull request is unmerged when a merge under way failed unconfirmed", async () => {
      const controller = new AbortController();
      const delivery = deliverySpy({
        merge: vi.fn<Delivery["merge"]>(async () => {
          controller.abort(BY_ANN);
          throw new Error("gh pr merge timed out: merge state could not be confirmed");
        }),
      });
      const h = harness({ createDelivery: () => delivery, signal: controller.signal });

      await runTask(h.deps, merging);

      const work = h.reporter.stopped.mock.calls[0][2];
      expect(work).toContain("merge state could not be confirmed");
      expect(work).not.toContain("not merged");
    });

    it("ends as stopped, not as an unreachable base, when the stop cuts the fetch short", async () => {
      const controller = new AbortController();
      const create = vi.fn<Workspace["create"]>(async () => {
        controller.abort(BY_ANN);
        throw new BaseUnavailableError("could not fetch main");
      });
      const h = harness({
        workspace: { create, destroy: vi.fn().mockResolvedValue(undefined), keepStart: vi.fn(async () => null), listWorktrees: vi.fn().mockResolvedValue([]) },
        signal: controller.signal,
      });

      expect(await runTask(h.deps, task)).toBeUndefined();

      expect(h.reporter.stopped).toHaveBeenCalledWith(task, "Ann", expect.stringContaining("Nothing had been committed"));
      expect(h.reporter.released).not.toHaveBeenCalled();
    });

    it("ends as stopped when what the stop interrupted throws", async () => {
      const controller = new AbortController();
      const collectDiff = vi
        .fn<PipelineDeps["collectDiff"]>()
        .mockImplementationOnce(async () => {
          controller.abort(BY_ANN);
          throw new Error("git diff was killed");
        })
        .mockResolvedValue(diff);
      const h = harness({ collectDiff, signal: controller.signal });

      await runTask(h.deps, task);

      expect(h.reporter.stopped).toHaveBeenCalledTimes(1);
      expect(h.reporter.requeued).not.toHaveBeenCalled();
    });
  });

  it("stops between phases without starting the next gate", async () => {
    const controller = new AbortController();
    const later = { name: "build", run: vi.fn() };
    const first = {
      name: "diff-size",
      run: vi.fn(async () => {
        controller.abort();
        return { ok: true, reason: "" };
      }),
    };
    const h = harness({
      gateFor: (entry) => (entry.key === "diff-size" ? first : later),
      signal: controller.signal,
    });

    await runTask(h.deps, running("implement", "diff-size", "build"));

    expect(later.run).not.toHaveBeenCalled();
    expect(h.reporter.released).toHaveBeenCalled();
    expect(h.reporter.requeued).not.toHaveBeenCalled();
  });

  // A killed agent settles as an ordinary failed run, so without a check here the operator's stop
  // is charged to the task and three of them park it in review as "gave up on attempt 3"
  it("releases without charging the attempt when the stop lands inside the agent run", async () => {
    const controller = new AbortController();
    const execute = vi.fn<Executor["execute"]>(async () => {
      controller.abort();
      return { kind: "error", message: "AbortError: The operation was aborted" };
    });
    const h = harness({ executor: { execute }, signal: controller.signal });

    await runTask(h.deps, task);

    expect(h.reporter.released).toHaveBeenCalled();
    expect(h.reporter.requeued).not.toHaveBeenCalled();
    expect(h.delivery.push).not.toHaveBeenCalled();
  });

  // A supervisor restarting the worker on a failing health check signals it every cycle. Refunding
  // there means claim(+1), abort, refund(-1), restart, re-claim the same task — attempts never
  // grow, so the task never runs out of retries and never reaches a human, which is the entire
  // point of counting them.
  it("charges the attempt when a process signal stopped the run, not an operator", async () => {
    const controller = new AbortController();
    const execute = vi.fn<Executor["execute"]>(async () => {
      controller.abort(SHUTDOWN_SIGNAL);
      return { kind: "error", message: "AbortError: The operation was aborted" };
    });
    const h = harness({ executor: { execute }, signal: controller.signal });

    await runTask(h.deps, task);

    expect(h.reporter.requeued).toHaveBeenCalled();
    expect(h.reporter.released).not.toHaveBeenCalled();
    expect(h.delivery.push).not.toHaveBeenCalled();
  });

  // Same shape one phase later: the gate's own subprocess is killed, so the gate reports a
  // perfectly ordinary "build failed (exit -1)" and the board would blame the change for it
  it("releases and pushes nothing when the stop lands inside a gate's own subprocess", async () => {
    const controller = new AbortController();
    const gate = {
      name: "build",
      run: vi.fn<Gate["run"]>(async () => {
        controller.abort();
        return { ok: false, reason: "build failed (exit -1)" };
      }),
    };
    const h = harness({ gateFor: () => gate, signal: controller.signal });

    await runTask(h.deps, running("implement", "build"));

    expect(h.reporter.released).toHaveBeenCalled();
    expect(h.reporter.gateRejected).not.toHaveBeenCalled();
    expect(h.delivery.push).not.toHaveBeenCalled();
  });

  it("names the pushed branch when the stop lands between the push and the pull request", async () => {
    const controller = new AbortController();
    const delivery = deliverySpy({
      push: vi.fn<Delivery["push"]>(async () => {
        controller.abort();
      }),
    });
    const h = harness({
      createDelivery: vi.fn<PipelineDeps["createDelivery"]>(() => delivery),
      signal: controller.signal,
    });

    await runTask(h.deps, merging);

    expect(h.reporter.released.mock.calls[0][1]).toMatch(/cp-158\/worker/);
    expect(delivery.openPr).not.toHaveBeenCalled();
  });

  it("names the open pull request when the stop lands between it and the merge", async () => {
    const controller = new AbortController();
    const delivery = deliverySpy({
      openPr: vi.fn<Delivery["openPr"]>(async () => {
        controller.abort();
        return "https://x/pull/7";
      }),
    });
    const h = harness({
      createDelivery: vi.fn<PipelineDeps["createDelivery"]>(() => delivery),
      signal: controller.signal,
    });

    await runTask(h.deps, merging);

    const reason = h.reporter.released.mock.calls[0][1];
    expect(reason).toMatch(/cp-158\/worker/);
    expect(reason).toMatch(/https:\/\/x\/pull\/7/);
    expect(delivery.merge).not.toHaveBeenCalled();
  });

  it("passes the signal to the executor, so a stop can reach the run in flight", async () => {
    const controller = new AbortController();
    const execute = vi
      .fn<Executor["execute"]>()
      .mockResolvedValue({ kind: "result", result: completed });
    const h = harness({ executor: { execute }, signal: controller.signal });

    await runTask(h.deps, task);

    expect(execute.mock.calls[0][0]).toMatchObject({
      task,
      worktreePath: "/wt",
      signal: controller.signal,
    });
  });

  it("gives every gate the signal, so a build or review gate can honour a stop", async () => {
    const controller = new AbortController();
    const gate = passingGate("build");
    const h = harness({ gateFor: () => gate, signal: controller.signal });

    await runTask(h.deps, running("implement", "build"));

    expect(gate.run).toHaveBeenCalledWith(expect.objectContaining({ signal: controller.signal }));
  });

  it("stops before delivery when the signal aborts after the last gate passes", async () => {
    const controller = new AbortController();
    const gate = {
      name: "review",
      run: vi.fn(async () => {
        controller.abort();
        return { ok: true, reason: "" };
      }),
    };
    const h = harness({ gateFor: () => gate, signal: controller.signal });

    await runTask(h.deps, running("implement", "review", "push"));

    expect(h.delivery.push).not.toHaveBeenCalled();
    expect(h.reporter.released).toHaveBeenCalled();
    expect(h.reporter.merged).not.toHaveBeenCalled();
    expect(h.reporter.requeued).not.toHaveBeenCalled();
  });

  it("pushes the rejected branch before discarding the worktree, naming the sha it committed", async () => {
    const h = harness({ gateFor: () => rejectingGate("diff-size", "too big") });
    await runTask(h.deps, running("implement", "diff-size"));

    expect(h.delivery.push).toHaveBeenCalledWith("/wt", "cp-158/worker", IMPLEMENT_COMMIT_SHA, "base1");
    expect(h.workspace.destroy).toHaveBeenCalledWith("CP-158");
  });

  // BP-1127: without a Protected files gate a workflow reaches the later gates, and the branch pushed
  // as evidence of their refusal would run in Actions with the repository's secrets
  it("does not push a rejected branch that carries a workflow, whichever gate refused it", async () => {
    const h = harness({ gateFor: () => rejectingGate("diff-size", "too big") });
    h.collectDiff.mockResolvedValue({ ...diff, changedFiles: ["a.ts", ".github/workflows/x.yml"] });
    await runTask(h.deps, running("implement", "diff-size"));

    expect(h.delivery.push).not.toHaveBeenCalled();
    expect(h.reporter.gateRejected.mock.calls[0][5]).toMatch(/not pushed.*CI workflows/s);
    expect(h.reporter.gateRejected.mock.calls[0][3]).toBe("");
  });

  it("says why a rejected branch was not pushed without a token that stands in it", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const failed = harness({ gateFor: () => rejectingGate("diff-size", "too big"), createDelivery: () => deliverySpy({ push: async () => { throw new Error(`no access with ${token}`); } }) });
    const withheld = harness({ gateFor: () => rejectingGate("diff-size", "too big") });
    withheld.collectDiff.mockResolvedValue({ ...diff, changedFiles: [`.github/workflows/${token}.yml`] });
    for (const h of [failed, withheld]) {
      await runTask(h.deps, running("implement", "diff-size"));
      expect(h.reporter.gateRejected.mock.calls[0][5]).toMatch(/not pushed.*\[redacted\]/s);
      expect(h.reporter.gateRejected.mock.calls[0][5]).not.toContain("ghp_");
    }
  });

  it("refuses the push step for a symlink that leads out of the checkout", async () => {
    const h = harness();
    const link = { path: "x", target: "y/.." };
    h.collectDiff.mockResolvedValue({ ...diff, changedFiles: ["x"], symlinks: [link], faultyLinks: [{ ...link, fault: "leaves" }] });
    await runTask(h.deps, running("implement", "push"));

    expect(h.delivery.push).not.toHaveBeenCalled();
    expect(h.reporter.failed.mock.calls[0][1]).toContain("lead out of the checkout (`x` → `y/..`)");
  });

  it("refuses the push step for a file that a linked workflows folder leads to", async () => {
    const h = harness();
    h.collectDiff.mockResolvedValue({ ...diff, changedFiles: ["ci/x.yml"], unchangedLinks: [{ path: ".github/workflows", target: "../ci", at: "ci" }] });
    await runTask(h.deps, running("implement", "push"));

    expect(h.delivery.push).not.toHaveBeenCalled();
    expect(h.reporter.failed.mock.calls[0][1]).toContain("`ci/x.yml`, which the link `.github/workflows` leads to");
  });

  it("refuses the push step for a symlink in place of .github", async () => {
    const h = harness();
    h.collectDiff.mockResolvedValue({ ...diff, changedFiles: ["a.ts", ".github"], symlinks: [{ path: ".github", target: "docs/gh" }] });
    await runTask(h.deps, running("implement", "push"));

    expect(h.delivery.push).not.toHaveBeenCalled();
    expect(h.reporter.failed.mock.calls[0][1]).toContain("`.github` → `docs/gh`");
  });

  // Every other test in this file runs a single writing step, where commits[0] and the last commit
  // are the same value — so none of them can tell a correct index from a stale one. Two writing
  // steps is the smallest arrangement where the difference exists at all.
  it("pushes the last commit the run made, not its first, when a gate rejects after two writing steps", async () => {
    const FIRST = "sha-first00001";
    const LAST = "sha-last000001";
    let statusCalls = 0;
    let commitsMade = 0;
    const runner = {
      run: vi.fn<Runner["run"]>(async (_command, args) => {
        // dirty before each commit, clean at the check that follows it
        if (args.includes("status")) {
          statusCalls += 1;
          return shell(statusCalls % 2 === 1 ? " M a.ts\n" : "");
        }
        if (args.includes("commit")) {
          commitsMade += 1;
          return shell();
        }
        // the provenance guard's range: newest first, exactly the commits made so far
        if (args.includes("rev-list")) {
          return shell(commitsMade >= 2 ? `${LAST}\n${FIRST}\n` : commitsMade === 1 ? `${FIRST}\n` : "");
        }
        if (args.includes("rev-parse")) return shell(commitsMade >= 2 ? LAST : FIRST);
        return shell();
      }),
    };
    const second: SnapshotEntry = {
      key: "polish",
      kind: "step",
      name: "Polish",
      prompt: "tidy it",
      capability: "edit",
    };
    const h = harness({ runner, gateFor: () => rejectingGate("diff-size", "too big") });
    const twoWrites = {
      ...task,
      agent: agentOf([
        KNOWN.get("implement")!,
        second,
        { key: "diff-size", kind: "gate", name: "diff-size", gateKind: "diff-size" },
      ]),
    };

    await runTask(h.deps, twoWrites);

    expect(h.delivery.push).toHaveBeenCalledWith("/wt", "cp-158/worker", LAST, "base1");
  });

  it("says so in the comment and keeps the worktree when the rejected branch will not push", async () => {
    const delivery = deliverySpy({
      push: vi.fn<Delivery["push"]>().mockRejectedValue(new Error("stale info")),
    });
    const h = harness({
      createDelivery: vi.fn<PipelineDeps["createDelivery"]>(() => delivery),
      gateFor: () => rejectingGate("diff-size", "too big"),
    });
    await runTask(h.deps, running("implement", "diff-size"));

    const call = h.reporter.gateRejected.mock.calls[0];
    const [, , verdict, branch, , reason] = call;
    expect(verdict).toMatch(/too big/);
    expect(reason).toMatch(/stale info/);
    expect(reason).toMatch(/not on the remote/);
    // The bug this guards: a failed push must not also promise the branch is there to inspect.
    expect(branch).toBe("");
    expect(composedGateRejectedComment(call)).not.toMatch(/is pushed to/);
    expect(h.workspace.destroy).not.toHaveBeenCalled();
  });

  // BP-1292
  it("points a person at the branch the rejected change went to when the usual one holds somebody else's commits", async () => {
    const delivery = deliverySpy({
      push: vi.fn<Delivery["push"]>().mockRejectedValue(new BranchTakenError("`cp-158/worker` holds commits by Jan", "cp-158/worker-2")),
    });
    const h = harness({
      createDelivery: vi.fn<PipelineDeps["createDelivery"]>(() => delivery),
      gateFor: () => rejectingGate("diff-size", "too big"),
    });
    await runTask(h.deps, running("implement", "diff-size"));

    const call = h.reporter.gateRejected.mock.calls[0];
    expect(call[3]).toBe("cp-158/worker-2");
    expect(call[2]).not.toMatch(/not on the remote/);
    expect(h.reporter.noted).toHaveBeenCalledWith(expect.anything(), expect.stringMatching(/on `cp-158\/worker-2`, .*by Jan/));
    expect(h.workspace.destroy).toHaveBeenCalled();
  });

  it("keeps the worktree when the rejected change could not go to another branch either", async () => {
    const delivery = deliverySpy({
      push: vi.fn<Delivery["push"]>().mockRejectedValue(new BranchTakenError("`cp-158/worker` holds commits by Jan", "", "remote hung up")),
    });
    const h = harness({
      createDelivery: vi.fn<PipelineDeps["createDelivery"]>(() => delivery),
      gateFor: () => rejectingGate("diff-size", "too big"),
    });
    await runTask(h.deps, running("implement", "diff-size"));

    const call = h.reporter.gateRejected.mock.calls[0];
    expect(call[3]).toBe("");
    expect(call[5]).toMatch(/by Jan.*remote hung up.*not on the remote.*`\/wt`/s);
    expect(h.workspace.destroy).not.toHaveBeenCalled();
  });

  it("refuses to push the rejected branch too when the range carries a commit this run did not make", async () => {
    let committed = false;
    const runner = {
      run: vi.fn<Runner["run"]>(async (_command, args) => {
        if (args.includes("status")) return shell(committed ? "" : " M a.ts\n");
        if (args.includes("commit")) {
          committed = true;
          return shell();
        }
        // A foreign sha alongside the real one — planted the way an agent with Write under .git
        // could, not something this run's own commit() calls ever produced.
        if (args.includes("rev-list")) return shell(`shaX\n${IMPLEMENT_COMMIT_SHA}\n`);
        if (args.includes("rev-parse")) return shell(IMPLEMENT_COMMIT_SHA);
        return shell();
      }),
    };
    const h = harness({ runner, gateFor: () => rejectingGate("diff-size", "too big") });
    await runTask(h.deps, running("implement", "diff-size"));

    expect(h.delivery.push).not.toHaveBeenCalled();
    const call = h.reporter.gateRejected.mock.calls[0];
    const [, , verdict, branch, , reason] = call;
    expect(verdict).toMatch(/too big/);
    expect(reason).toMatch(/refusing to push/);
    expect(reason).toMatch(/shaX/);
    expect(reason).toMatch(/not on the remote/);
    expect(branch).toBe("");
    expect(composedGateRejectedComment(call)).not.toMatch(/is pushed to/);
    expect(h.workspace.destroy).not.toHaveBeenCalled();
  });

  it("returns the task to the queue when a gate could not run because of a usage limit", async () => {
    const gate = rejectingGate(
      "review",
      "the review could not be completed: claude exited 1\nClaude AI usage limit reached|1754006400"
    );
    const h = harness({ gateFor: () => gate });
    await runTask(h.deps, running("implement", "review"));

    expect(h.reporter.released).toHaveBeenCalled();
    expect(h.reporter.gateRejected).not.toHaveBeenCalled();
    expect(h.delivery.push).not.toHaveBeenCalled();
  });

  it("still rejects a verdict that merely talks about a usage limit", async () => {
    const gate = rejectingGate(
      "review",
      "the reviewer rejected the change: it deletes the usage limit reached branch"
    );
    const h = harness({ gateFor: () => gate });
    await runTask(h.deps, running("implement", "review"));

    expect(h.reporter.gateRejected).toHaveBeenCalled();
    expect(h.reporter.released).not.toHaveBeenCalled();
  });

  // Requeued, and the tree kept: whatever threw, the run's commits are in it and in no remote. A
  // gate that throws and a `git diff` that times out both land in the outer catch, which used to
  // destroy them on the way past (BP-506 / BP-516 review). Kept until the next attempt, which
  // rebuilds the worktree — the window is for a person, not durability.
  it("requeues when a gate throws, and does not take the run's commits with it", async () => {
    const exploding = { name: "build", run: vi.fn<Gate["run"]>().mockRejectedValue(new Error("boom")) };
    const h = harness({ gateFor: () => exploding });
    await runTask(h.deps, running("implement", "build"));

    expect(h.reporter.requeued.mock.calls[0][1]).toMatch(/boom/);
    expect(h.workspace.destroy).not.toHaveBeenCalled();
    // And says where, the same as the step path: this branch keeps a tree too, and a kept tree
    // nobody is told about is a directory on a machine rather than a copy of anybody's work.
    expect(h.reporter.requeued.mock.calls[0][1]).toContain("/wt");
  });

  // The control: nothing committed and nothing written, so there is nothing to keep and the tree
  // goes. Without it the assertion above passes against a pipeline that never destroys anything.
  it("destroys the worktree when the run that threw had produced nothing", async () => {
    const exploding = { name: "build", run: vi.fn<Gate["run"]>().mockRejectedValue(new Error("boom")) };
    const h = harness({
      gateFor: () => exploding,
      runner: { run: vi.fn<Runner["run"]>(async () => shell("")) },
    });

    await runTask(h.deps, running("implement", "build"));

    expect(h.workspace.destroy).toHaveBeenCalledWith("CP-158");
  });

  it("keeps the worktree and names the branch and the pr when the merge fails", async () => {
    const delivery = deliverySpy({
      merge: vi.fn<Delivery["merge"]>().mockRejectedValue(new Error("not mergeable")),
    });
    const h = harness({ createDelivery: vi.fn<PipelineDeps["createDelivery"]>(() => delivery) });
    await runTask(h.deps, merging);

    const reason = h.reporter.failed.mock.calls[0][1];
    expect(reason).toMatch(/not mergeable/);
    expect(reason).toMatch(/Merge failed/);
    expect(h.workspace.destroy).not.toHaveBeenCalled();
  });

  it("names only the branch when the delivery push fails before any pr exists", async () => {
    const delivery = deliverySpy({
      push: vi.fn<Delivery["push"]>().mockRejectedValue(new Error("permission denied")),
    });
    const h = harness({ createDelivery: vi.fn<PipelineDeps["createDelivery"]>(() => delivery) });
    await runTask(h.deps, merging);

    const reason = h.reporter.failed.mock.calls[0][1];
    expect(reason).toMatch(/permission denied/);
    expect(reason).toMatch(/Push failed/);
    expect(delivery.openPr).not.toHaveBeenCalled();
    expect(h.workspace.destroy).not.toHaveBeenCalled();
  });

  // BP-1292
  it("opens no pull request over somebody else's commits, and says whose they are and where the work is", async () => {
    const delivery = deliverySpy({
      push: vi.fn<Delivery["push"]>().mockRejectedValue(new BranchTakenError("`cp-158/worker` holds commits by Jan", "cp-158/worker-2")),
    });
    const h = harness({ createDelivery: vi.fn<PipelineDeps["createDelivery"]>(() => delivery) });
    await runTask(h.deps, merging);

    const reason = h.reporter.failed.mock.calls[0][1];
    expect(reason).toMatch(/by Jan/);
    expect(reason).toContain("This run's work is on `cp-158/worker-2`, with no pull request opened from it");
    expect(reason).not.toContain("BranchTakenError");
    expect(h.recordRun.mock.calls[0][1]).toMatchObject({ outcome: "failed", stoppedAtMerge: false, pullRequests: [] });
    expect(delivery.openPr).not.toHaveBeenCalled();
    expect(delivery.merge).not.toHaveBeenCalled();
    expect(h.workspace.destroy).not.toHaveBeenCalled();
  });

  it("never rejects, even when the cleanup itself throws", async () => {
    const workspace = {
      create: vi.fn<Workspace["create"]>().mockResolvedValue(worktreeAt("base1")),
      destroy: vi.fn<Workspace["destroy"]>(() => {
        throw new Error("worktree is locked");
      }),
      keepStart: vi.fn(async () => null),
      listWorktrees: vi.fn<Workspace["listWorktrees"]>().mockResolvedValue([]),
    };
    const h = harness({ workspace });

    await expect(runTask(h.deps, merging)).resolves.toBeUndefined();
    expect(h.reporter.merged).toHaveBeenCalled();
  });

  it("runs the entries in the order the agent lists them", async () => {
    const seen: string[] = [];
    const h = harness({
      gateFor: (entry) => ({
        name: entry.key,
        run: vi.fn(async () => {
          seen.push(`gate:${entry.key}`);
          return { ok: true, reason: "" };
        }),
      }),
      executor: {
        execute: vi.fn<Executor["execute"]>(async () => {
          seen.push("step:implement");
          return { kind: "result", result: completed };
        }),
      },
    });

    await runTask(h.deps, running("review", "implement", "diff-size"));

    expect(seen).toEqual(["gate:review", "step:implement", "gate:diff-size"]);
  });

  // Skipping it would run a shorter agent than the one somebody composed, and a missing check looks
  // exactly like a check that passed
  it("refuses a gate kind this worker does not implement, naming it", async () => {
    const h = harness({ gateFor: () => null });
    await runTask(h.deps, running("implement", "invented"));

    expect(h.reporter.failed.mock.calls[0][1]).toMatch(/invented/);
    expect(h.delivery.push).not.toHaveBeenCalled();
    expect(h.workspace.destroy).not.toHaveBeenCalled();
  });

  // With several writing steps an unclean tree poisons everything after it, so the check runs after
  // each of them rather than once after the first
  it("ends the run when a later writing step leaves the tree unclean", async () => {
    let calls = 0;
    const runner = {
      run: vi.fn<Runner["run"]>(async (_command, args) => {
        // The pre-staging config scan is not one of the calls this fixture counts. Skipped by
        // shape rather than counted: BP-403 added one call to it and BP-346 a second, and each
        // time the numbering below moved while still reading as though it named the checks
        if (args.includes("--list")) return shell("");
        if (args.includes("ls-files") || args.includes("ls-tree")) return shell("");
        calls += 1;
        // 1: the first commit's status, 2: the check after step one, 3: the second commit's status,
        // 4: the check after step two — the one that only exists because steps can follow steps
        return shell(calls >= 4 ? " M src/a.ts\n" : "");
      }),
    };
    const second: SnapshotEntry = {
      key: "polish",
      kind: "step",
      name: "Polish",
      prompt: "tidy it",
      capability: "edit",
    };
    const h = harness({ runner });
    const twoWrites = { ...task, agent: agentOf([KNOWN.get("implement")!, second, MERGE]) };

    await runTask(h.deps, twoWrites);

    expect(h.reporter.failed.mock.calls[0][1]).toMatch(/Polish left the worktree unclean/);
    expect(h.delivery.merge).not.toHaveBeenCalled();
  });

  it.each([[true, "clean"], [false, "unclean"]])("promises the work of a step that asked: %s, when its commit leaves the tree %s (BP-1268)", async (promised, tree) => {
    const git = defaultRunner();
    const runner = {
      run: vi.fn<Runner["run"]>(async (command, args, opts) => {
        const answer = await git.run(command, args, opts);
        return tree === "unclean" && args.includes("status") && answer.stdout === "" ? shell(" M src/b.ts\n") : answer;
      }),
    };
    const keptWorks = { of: () => null, keep: vi.fn(() => true), giveUpEarlier: vi.fn(), whyGivenUp: () => "" };
    const h = harness({ runner, keptWorks });
    h.executor.execute.mockResolvedValue({ kind: "result", result: { ...completed, status: "needs_answer", question: { text: "Which database?" } } });

    await runTask(h.deps, running("implement"));

    expect(keptWorks.keep).toHaveBeenCalledTimes(promised ? 1 : 0);
    expect(h.reporter.asked.mock.calls[0][1].workKept ?? false).toBe(promised);
    expect(h.workspace.destroy).toHaveBeenCalledTimes(promised ? 1 : 0);
  });

  // A gate that runs npm ci or the project's suite leaves build output behind; failing the run over
  // an artifact the target repo does not gitignore would be a refusal of nothing
  it("does not judge the tree after a gate, only after a step that could write", async () => {
    let calls = 0;
    const runner = {
      run: vi.fn<Runner["run"]>(async (_command, args) => {
        // The provenance guard's rev-list/rev-parse are not the "is the tree dirty" check this
        // test is about — an untampered range with no commits made must still pass it.
        if (args.includes("rev-list")) return shell("");
        if (args.includes("rev-parse")) return shell("base1");
        // The pre-staging config scan (BP-403) is not one of the calls this fixture counts
        if (args.includes("--list")) return shell("");
        if (args.includes("ls-files") || args.includes("ls-tree")) return shell("");
        calls += 1;
        return shell(calls > 2 ? "?? dist/main.js\n" : "");
      }),
    };
    const h = harness({ runner });

    await runTask(h.deps, running("implement", "build", "push", "pull-request"));

    expect(h.reporter.failed).not.toHaveBeenCalled();
    expect(h.delivery.push).toHaveBeenCalled();
  });

  // A pushed branch carrying .github/workflows/*.yml runs in Actions with the repository's secrets,
  // whatever the verdict said
  it("does not push when protected-paths refuses, and says where the work is", async () => {
    const h = harness({
      gateFor: () => rejectingGate("protected-paths", "it edits .github/workflows/ci.yml"),
    });

    await runTask(h.deps, running("implement", "protected-paths"));

    expect(h.delivery.push).not.toHaveBeenCalled();
    expect(h.reporter.gateRejected.mock.calls[0][5]).toMatch(/on purpose/);
    // No branch, so the comment cannot promise one that is not on the remote
    expect(h.reporter.gateRejected.mock.calls[0][3]).toBe("");
    expect(h.workspace.destroy).not.toHaveBeenCalled();
  });

  /**
   * BP-381. The work exists only as a commit in a worktree on whichever machine claimed the task,
   * and twice in one afternoon good work went to sit on a laptop. This is the reply: the change is
   * offered to a person, from the one branch that already decides `withholdsPush`.
   */
  describe("offering the refused change to a person", () => {
    it("opens a decision, naming the gate and the change it judged", async () => {
      const openDecision = vi.fn<NonNullable<PipelineDeps["openDecision"]>>().mockResolvedValue(undefined);
      const own = { ...config, testCommand: "./bin/test" };
      const h = harness({
        config: own,
        openDecision,
        gateFor: () => rejectingGate("protected-paths", "it edits package.json"),
      });

      await runTask(h.deps, running("implement", "protected-paths"));

      expect(openDecision).toHaveBeenCalledTimes(1);
      expect(openDecision.mock.calls[0][0]).toMatchObject({
        gate: "protected-paths",
        diff,
        worktreePath: "/wt",
        worktreeRoot: config.worktreeRoot,
        baseSha: "base1",
        commands: gateCommandsOf(own),
      });
    });

    /**
     * The comment moves the task out of the active column, and a person who follows it there has
     * to find the panel already offering the reply. Ordering is the entitlement, not a nicety.
     */
    it("writes the record before the report that sends somebody to look at it", async () => {
      const order: string[] = [];
      const h = harness({
        openDecision: vi.fn(async () => {
          order.push("decision");
        }),
        gateFor: () => rejectingGate("protected-paths", "it edits package.json"),
      });
      h.reporter.gateRejected.mockImplementation(async () => {
        order.push("report");
      });

      await runTask(h.deps, running("implement", "protected-paths"));

      expect(order).toEqual(["decision", "report"]);
    });

    it("hands the decision the commit a continued run goes on from, beside the base", async () => {
      const openDecision = vi.fn<NonNullable<PipelineDeps["openDecision"]>>().mockResolvedValue(undefined);
      const h = harness({ openDecision, gateFor: () => rejectingGate("protected-paths", "it edits package.json") });
      h.workspace.create.mockResolvedValue({ ...worktreeAt("base1"), continuedFrom: "start1" });
      const delivery = h.deps.createDelivery(h.deps.runner);

      await runTask({ ...h.deps, createDelivery: () => ({ ...delivery, continuing: () => delivery }) }, running("implement", "protected-paths"));

      expect(openDecision.mock.calls[0][0]).toMatchObject({ baseSha: "base1", continuedFrom: "start1" });
    });

    // The single condition that keeps this out of every other gate's rejection
    it("offers nothing for a gate whose branch is pushed anyway", async () => {
      const openDecision = vi.fn<NonNullable<PipelineDeps["openDecision"]>>().mockResolvedValue(undefined);
      const h = harness({
        openDecision,
        gateFor: () => rejectingGate("diff-size", "1200 lines"),
      });

      await runTask(h.deps, running("implement", "diff-size"));

      expect(openDecision).not.toHaveBeenCalled();
      expect(h.delivery.push).toHaveBeenCalled();
    });

    it("offers nothing for a run that passes its gates", async () => {
      const openDecision = vi.fn<NonNullable<PipelineDeps["openDecision"]>>().mockResolvedValue(undefined);
      const h = harness({ openDecision });

      await runTask(h.deps, running("implement", "protected-paths", "push"));

      expect(openDecision).not.toHaveBeenCalled();
    });

    // The board had the patch in the comment before any of this existed, and still does
    it("still reports the refusal when the offer cannot be made", async () => {
      const h = harness({
        openDecision: vi.fn().mockRejectedValue(new Error("state directory is read-only")),
        gateFor: () => rejectingGate("protected-paths", "it edits package.json"),
        logError: vi.fn(),
      });

      await runTask(h.deps, running("implement", "protected-paths"));

      expect(h.reporter.gateRejected).toHaveBeenCalled();
      expect(h.workspace.destroy).not.toHaveBeenCalled();
      expect(h.deps.logError).toHaveBeenCalledWith(expect.stringMatching(/read-only/));
    });
  });

  // Nothing read the timeout a step or a gate was handed, so folding both onto the gate's cap cut
  // every model step from thirty minutes to ten without a single test noticing
  it("bounds a model step by the project's step timeout, and a gate by the gate cap", async () => {
    const h = harness({ config: { ...config, taskTimeoutMs: 1_800_000 } });

    await runTask(h.deps, running("implement", "build"));

    expect(h.executor.execute.mock.calls[0][0].brief.timeoutMs).toBe(1_800_000);
    expect(h.gateFor.mock.calls[0][2]).toBe(600_000);
  });

  it("gives an entry only what is left of the ceiling when that is less than its cap", async () => {
    let now = 0;
    const h = harness({
      config: { ...config, taskTimeoutMs: 1_800_000, runCeilingMs: 900_000 },
      now: () => now,
      executor: {
        execute: vi.fn<Executor["execute"]>(async () => {
          now = 600_000;
          return { kind: "result", result: completed };
        }),
      },
    });

    await runTask(h.deps, running("implement", "build"));

    expect(h.gateFor.mock.calls[0][2]).toBe(300_000);
  });

  it("requeues when the run's ceiling passes mid-sequence", async () => {
    let now = 0;
    const h = harness({
      config: { ...config, runCeilingMs: 1000 },
      now: () => now,
      executor: {
        execute: vi.fn<Executor["execute"]>(async () => {
          now = 5000;
          return { kind: "result", result: completed };
        }),
      },
    });

    await runTask(h.deps, running("implement", "build"));

    expect(h.reporter.requeued.mock.calls[0][1]).toMatch(/ceiling/);
    expect(h.gateFor).not.toHaveBeenCalled();
  });

  // execution.runId lives on the task and every exit clears it, so without this a finished run is
  // one nobody can ask about afterwards
  it("leaves a record on a delivered run, naming the agent that ran", async () => {
    const h = harness();
    await runTask(h.deps, task);

    expect(h.recordRun).toHaveBeenCalledWith(
      "CP",
      expect.objectContaining({ taskKey: "CP-158", agentName: "Default", outcome: "delivered" })
    );
  });

  it("leaves one on every other exit too, naming the block that refused", async () => {
    const h = harness({ gateFor: () => rejectingGate("diff-size", "too big") });
    await runTask(h.deps, running("implement", "diff-size"));

    expect(h.recordRun.mock.calls[0][1]).toMatchObject({
      outcome: "refused",
      refusedBy: "diff-size",
    });
  });

  // Every other exit settles; this one returned bare, so the menubar showed the run parked in
  // "claiming" for ever and no record was written for a task that was claimed and handed back
  it("leaves a record when the board cannot route the outcome", async () => {
    const boardColumns = vi
      .fn<PipelineDeps["boardColumns"]>()
      .mockResolvedValue(board.filter((column) => column.id !== "shipped"));
    const h = harness({ boardColumns });

    await runTask(h.deps, task);

    expect(h.recordRun).toHaveBeenCalledWith("CP", expect.objectContaining({ taskKey: "CP-158" }));
  });

  // A gate handed the last few seconds fails on the clock and is reported as its own refusal —
  // "blocked the merge at the build gate" for a build that never ran
  it("calls the ceiling rather than starting an entry that cannot finish", async () => {
    let now = 0;
    const h = harness({
      config: { ...config, runCeilingMs: 600_000 },
      now: () => now,
      executor: {
        execute: vi.fn<Executor["execute"]>(async () => {
          now = 599_000;
          return { kind: "result", result: completed };
        }),
      },
    });

    await runTask(h.deps, running("implement", "build"));

    expect(h.gateFor).not.toHaveBeenCalled();
    expect(h.reporter.gateRejected).not.toHaveBeenCalled();
    expect(h.reporter.requeued.mock.calls[0][1]).toMatch(/ceiling/);
  });

  // The record is a durable sink and the detail is model-authored prose, the same as a comment
  it("redacts a credential in the detail it records", async () => {
    const credential = `cpw_${"9f3c".repeat(16)}`;
    const executor = {
      execute: vi.fn<Executor["execute"]>().mockResolvedValue({
        kind: "result",
        result: { ...completed, status: "blocked", blockedReason: `no token like ${credential}` },
      }),
    };
    const h = harness({ executor });

    await runTask(h.deps, running("implement"));

    expect(h.recordRun.mock.calls[0][1].detail).not.toContain("cpw_");
  });

  it("keeps what the coding step was told around the task, and says nothing when none ran (BP-1275)", async () => {
    const sent = { epic: true, links: 2, fields: 1, cut: false, characters: 900 };
    const execute = vi.fn<Executor["execute"]>(async ({ onContext }) => {
      onContext?.(sent);
      return { kind: "result", result: completed };
    });
    const ran = harness({ executor: { execute } });
    await runTask(ran.deps, running("implement"));
    expect(ran.recordRun.mock.calls[0][1].taskContext).toEqual(sent);

    const neverRan = harness({ executor: { execute } });
    neverRan.workspace.create.mockRejectedValue(new Error("no space left"));
    await runTask(neverRan.deps, running("implement"));
    expect(neverRan.recordRun.mock.calls[0][1].taskContext).toBeUndefined();
  });

  const spending = (...costs: (number | undefined)[]) => ({
    execute: vi.fn<Executor["execute"]>(async ({ onCost }) => {
      for (const cost of costs) onCost?.(cost);
      return { kind: "result", result: completed };
    }),
  });

  it("adds up what every model call of the run cost, the reviewer's included", async () => {
    const reviewer: Gate = {
      name: "review",
      run: async (context) => {
        context.onCost?.(0.5);
        return { ok: true, reason: "" };
      },
    };
    const h = harness({ executor: spending(0.25), gateFor: gateForOnly("review", reviewer) });

    await runTask(h.deps, running("implement", "review"));

    expect(h.recordRun.mock.calls[0][1]).toMatchObject({ costUsd: 0.75, costReported: true });
  });

  it("counts the reviewer that refused the change", async () => {
    const reviewer: Gate = {
      name: "review",
      run: async (context) => {
        context.onCost?.(0.5);
        return { ok: false, reason: "wrong" };
      },
    };
    const h = harness({ executor: spending(0.25), gateFor: gateForOnly("review", reviewer) });

    await runTask(h.deps, running("implement", "review"));

    expect(h.recordRun.mock.calls[0][1]).toMatchObject({ outcome: "refused", costUsd: 0.75, costReported: true });
  });

  it("says the cost is not all there when one call named no price", async () => {
    const h = harness({ executor: spending(0.25, undefined) });

    await runTask(h.deps, running("implement"));

    expect(h.recordRun.mock.calls[0][1]).toMatchObject({ costUsd: 0.25, costReported: false });
  });

  it("keeps the pull request and the commit pushed to it, whether or not the merge was refused", async () => {
    const pullRequests = [{ url: "https://x/pull/7", commit: IMPLEMENT_COMMIT_SHA }];
    const delivered = harness();
    await runTask(delivered.deps, task);
    expect(delivered.recordRun.mock.calls[0][1]).toMatchObject({ outcome: "delivered", stoppedAtMerge: false, pullRequests });

    const delivery = deliverySpy({ merge: vi.fn<Delivery["merge"]>().mockRejectedValue(new Error("gh pr merge failed (exit 1): blocked")) });
    const refused = harness({ createDelivery: () => delivery });
    await runTask(refused.deps, merging);
    expect(refused.recordRun.mock.calls[0][1]).toMatchObject({ outcome: "failed", stoppedAtMerge: true, pullRequests });
  });

  it("does not say it stopped at the merge when the pull request is what failed", async () => {
    const delivery = deliverySpy({ openPr: vi.fn<Delivery["openPr"]>().mockRejectedValue(new Error("gh pr create failed (exit 1)")) });
    const h = harness({ createDelivery: () => delivery });

    await runTask(h.deps, merging);

    expect(h.recordRun.mock.calls[0][1]).toMatchObject({ outcome: "failed", stoppedAtMerge: false, pullRequests: [] });
  });

  describe("when the run pushes again after its pull request is open", () => {
    const polish: SnapshotEntry = { key: "polish", kind: "step", name: "Polish", capability: "edit" };
    const byJan = (savedTo: string) => new BranchTakenError("`cp-158/worker` holds commits by Jan", savedTo, "remote hung up");

    function committing() {
      const made: string[] = [];
      let dirty = false;
      const run = vi.fn<Runner["run"]>(async (_command, args) => {
        if (args.includes("status")) return shell(dirty ? " M a.ts\n" : "");
        if (args.includes("commit")) {
          made.push(`sha-${made.length + 1}`);
          dirty = false;
        }
        if (args.includes("rev-list")) return shell(made.map((sha) => `${sha}\n`).join(""));
        if (args.includes("rev-parse")) return shell(made.at(-1) ?? "base1");
        return shell();
      });
      return { run, writes: () => { dirty = true; }, head: () => made.at(-1) ?? "base1" };
    }

    async function recordOf(last: string, secondPush: Error | null) {
      const runner = committing();
      const push = vi.fn<Delivery["push"]>().mockResolvedValueOnce(undefined);
      if (secondPush) push.mockRejectedValue(secondPush);
      const h = harness({
        runner,
        createDelivery: () => deliverySpy({ push }),
        executor: { execute: vi.fn<Executor["execute"]>(async () => { runner.writes(); return { kind: "result", result: completed }; }) },
        gateFor: () => rejectingGate("diff-size", "too big"),
        collectDiff: vi.fn<PipelineDeps["collectDiff"]>(async () => ({ ...diff, headSha: runner.head() })),
      });
      const sequence = [...running("implement", "push", "pull-request").agent!.sequence, polish, ...running(last).agent!.sequence];
      await runTask(h.deps, { ...task, agent: agentOf(sequence) });
      expect(push.mock.calls.map(([, , commit]) => commit)).toEqual(["sha-1", "sha-2"]);
      return h.recordRun.mock.calls[0][1];
    }

    const at = (commit: string, checks: RunCheck[] = []) => [{ url: "https://x/pull/7", commit, checks }];

    it("records the commit a push step moved it to", async () => {
      expect((await recordOf("push", null)).pullRequests).toEqual(at("sha-2"));
    });

    it("records the commit a rejected change was pushed there for inspection", async () => {
      expect(await recordOf("diff-size", null)).toMatchObject({ outcome: "refused", pullRequests: at("sha-2", [{ name: "diff-size", result: "refused" }]) });
    });

    it.each([["push", "failed"], ["diff-size", "refused"]])(
      "keeps the commit the pull request still has when %s finds somebody's commits there",
      async (last, outcome) => {
        for (const savedTo of ["cp-158/worker-2", ""]) {
          expect(await recordOf(last, byJan(savedTo))).toMatchObject({ outcome, stoppedAtMerge: false, pullRequests: at("sha-1") });
        }
      },
    );
  });

  it("names no pull request for a run that opened none", async () => {
    const h = harness({ gateFor: () => rejectingGate("diff-size", "too big") });

    await runTask(h.deps, running("implement", "diff-size"));

    expect(h.recordRun.mock.calls[0][1].pullRequests).toEqual([]);
  });

  // With one step this could not happen — a step that blocks never reaches its commit. With two,
  // the first one's work is committed and only the worktree holds it: nothing is pushed, and the
  // branch ref the parent clone keeps is reset by the next attempt's `git worktree add -B`.
  it("keeps the worktree when a later step blocks after an earlier one committed", async () => {
    let calls = 0;
    const runner = {
      run: vi.fn<Runner["run"]>(async (_command, args) => {
        // The pre-staging config scan (BP-403) is not one of the calls this fixture counts
        if (args.includes("--list")) return shell("");
        if (args.includes("ls-files") || args.includes("ls-tree")) return shell("");
        calls += 1;
        // rev-parse HEAD is what commitAll hands back as the sha it made — a real commit always
        // resolves it, so a mock that left it empty would prove nothing about state.committed
        // beyond what an unconditional flag already faked.
        if (args.includes("rev-parse")) return shell(IMPLEMENT_COMMIT_SHA);
        // 1: the commit's status, dirty so a commit happens; the rest clean
        return calls === 1 ? shell(" M src/a.ts\n") : shell("");
      }),
    };
    const second: SnapshotEntry = {
      key: "polish",
      kind: "step",
      name: "Polish",
      capability: "edit",
    };
    let step = 0;
    const executor = {
      execute: vi.fn<Executor["execute"]>(async () => {
        step += 1;
        return step === 1
          ? { kind: "result", result: completed }
          : {
              kind: "result",
              result: { ...completed, status: "blocked", blockedReason: "unclear" },
            };
      }),
    };
    const h = harness({ runner, executor });

    await runTask(h.deps, { ...task, agent: agentOf([KNOWN.get("implement")!, second]) });

    expect(h.reporter.blocked).toHaveBeenCalled();
    expect(h.workspace.destroy).not.toHaveBeenCalled();
    expect(h.reporter.blocked.mock.calls[0].slice(1)).toEqual(["unclear", expect.stringMatching(/not pushed/)]);
  });

  describe("with a Plan step first (BP-1276)", () => {
    const plan = { basis: "a".repeat(64), approved: null, previous: null };
    const PLAN: SnapshotEntry = { key: "plan", kind: "step", name: "Plan", capability: "plan" };
    const agent = agentOf([PLAN, KNOWN.get("implement")!]);

    it("ends there, recorded as blocked in one sentence, and the next step never starts", async () => {
      const execute = vi.fn<Executor["execute"]>().mockResolvedValue({ kind: "result", result: { ...completed, plan: "1. Change a.ts" } });
      const h = harness({ executor: { execute } });
      await runTask(h.deps, { ...task, agent, plan });

      expect(h.reporter.asked).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ kind: "plan", text: "1. Change a.ts" }), expect.any(String));
      expect(execute).toHaveBeenCalledOnce();
      expect(h.reporter.requeued).not.toHaveBeenCalled();
      expect(h.workspace.destroy).toHaveBeenCalled();
      expect(h.deps.recordRun).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outcome: "blocked", detail: STOPPED_WITH_A_PLAN }));
    });

    it("can ask a person instead of writing a plan", async () => {
      const question = { text: 'May the axis break "Money is in cents."?', reason: "", options: [], recommended: "" };
      const execute = vi.fn<Executor["execute"]>().mockResolvedValue({ kind: "result", result: { ...completed, status: "needs_answer", question } });
      const h = harness({ executor: { execute } });
      await runTask(h.deps, { ...task, agent, plan });

      expect(h.reporter.asked).toHaveBeenCalledOnce();
      expect(h.reporter.asked.mock.calls[0][1]).toMatchObject({ text: question.text });
      expect(h.reporter.asked.mock.calls[0][1]).not.toMatchObject({ kind: "plan" });
      expect(execute).toHaveBeenCalledOnce();
    });

    it("starts with the step after it once the plan is approved", async () => {
      const execute = vi.fn<Executor["execute"]>().mockResolvedValue({ kind: "result", result: completed });
      const h = harness({ executor: { execute } });
      await runTask(h.deps, { ...task, agent, plan: { ...plan, approved: { text: "1. Change a.ts", remarks: "", by: "Anna", username: "anna", at: "2027-01-02T10:00:00Z" } } });

      expect(execute.mock.calls.map(([asked]) => asked.brief.capability)).toEqual(["edit"]);
      expect(h.reporter.asked).not.toHaveBeenCalled();
    });
  });

  it("says that a question asked after a commit leaves that work in the worktree, unpushed", async () => {
    let calls = 0;
    const runner = {
      run: vi.fn<Runner["run"]>(async (_command, args) => {
        // The pre-staging config scan (BP-403) is not one of the calls this fixture counts
        if (args.includes("--list")) return shell("");
        if (args.includes("ls-files")) return shell("");
        // rev-parse HEAD is what commitAll hands back as the sha it made — a real commit always
        // resolves it, so a mock that left it empty would prove nothing about state.committed
        // beyond what an unconditional flag already faked.
        if (args.includes("rev-parse")) return shell(IMPLEMENT_COMMIT_SHA);
        if (args.includes("ls-tree")) return shell("");
        calls += 1;
        // 1: the commit's status, dirty so a commit happens; the rest clean
        return calls === 1 ? shell(" M src/a.ts\n") : shell("");
      }),
    };
    const second: SnapshotEntry = {
      key: "polish",
      kind: "step",
      name: "Polish",
      capability: "edit",
    };
    let step = 0;
    const executor = {
      execute: vi.fn<Executor["execute"]>(async () => {
        step += 1;
        return step === 1
          ? { kind: "result", result: completed }
          : {
              kind: "result",
              result: { ...completed, status: "needs_answer", question: { text: "Which database?" } },
            };
      }),
    };
    const h = harness({ runner, executor });

    await runTask(h.deps, { ...task, agent: agentOf([KNOWN.get("implement")!, second]) });

    expect(h.reporter.asked).toHaveBeenCalled();
    expect(h.workspace.destroy).not.toHaveBeenCalled();
    expect(h.reporter.asked.mock.calls[0][2]).toMatch(/^What this run had committed is not pushed\. It is only on the worker host, in `.+`/);
  });

  // gh pr merge deliberately runs with no signal, so a stop pressed during it is only observed
  // afterwards. Releasing there puts a task whose change is already on the base branch back in the
  // queue, and the next claim runs the whole agent again over work that has landed.
  it("reports a merged run as merged even when the stop lands during the merge", async () => {
    const controller = new AbortController();
    const delivery = deliverySpy({
      merge: vi.fn<Delivery["merge"]>(async () => {
        controller.abort();
        return "merged";
      }),
    });
    const h = harness({
      createDelivery: vi.fn<PipelineDeps["createDelivery"]>(() => delivery),
      signal: controller.signal,
    });

    await runTask(h.deps, merging);

    expect(h.reporter.merged).toHaveBeenCalled();
    expect(h.reporter.released).not.toHaveBeenCalled();
    expect(h.reporter.requeued).not.toHaveBeenCalled();
  });

  // BP-1127: GitHub merges an armed pull request on its own, so releasing it would run the work twice
  it("does not release a run whose merge was left armed when the stop landed", async () => {
    const controller = new AbortController();
    const delivery = deliverySpy({
      merge: vi.fn<Delivery["merge"]>(async () => {
        controller.abort();
        return "queued";
      }),
    });
    const h = harness({
      createDelivery: vi.fn<PipelineDeps["createDelivery"]>(() => delivery),
      signal: controller.signal,
    });

    await runTask(h.deps, merging);

    expect(h.reporter.delivered).toHaveBeenCalledWith(merging, "https://x/pull/7", "did it", true, []);
    expect(h.reporter.released).not.toHaveBeenCalled();
    expect(h.reporter.requeued).not.toHaveBeenCalled();
  });

  it("requeues and runs no executor when the worktree cannot be created", async () => {
    const workspace = {
      create: vi.fn<Workspace["create"]>().mockRejectedValue(new Error("disk full")),
      destroy: vi.fn<Workspace["destroy"]>().mockResolvedValue(undefined),
      keepStart: vi.fn(async () => null),
      listWorktrees: vi.fn<Workspace["listWorktrees"]>().mockResolvedValue([]),
    };
    const h = harness({ workspace });
    await runTask(h.deps, task);

    expect(h.reporter.requeued.mock.calls[0][1]).toMatch(/disk full/);
    expect(h.executor.execute).not.toHaveBeenCalled();
  });
});

describe("what the run says it is doing", () => {
  function watched(overrides: Partial<PipelineDeps> = {}) {
    const telemetry = createTelemetry();
    const seen: TelemetryUpdate[] = [];
    telemetry.subscribe((update) => seen.push(update));
    const h = harness({ telemetry, ...overrides });
    const progress = () =>
      seen.filter((update): update is Progress => !isQuota(update) && !isOutcome(update));
    return {
      h,
      seen,
      phases: () => progress().map((update) => update.phase),
      outcomes: () => seen.filter(isOutcome),
    };
  }

  it("names every stage boundary, in order, all the way through a merge", async () => {
    const { h, phases } = watched();

    await runTask(h.deps, running("implement", "build", "review", "push", "pull-request", "merge"));

    expect(phases()).toEqual([
      "claiming",
      "worktree",
      "step:implement",
      "gates:build",
      "gates:review",
      "push",
      "pr",
      "merge",
    ]);
  });

  it("names the task on every phase, so a panel can say what is running", async () => {
    const { h, seen } = watched();

    await runTask(h.deps, merging);

    expect(seen).toContainEqual({ phase: "claiming", taskKey: "CP-158" });
    expect(seen).toContainEqual({ phase: "merge", taskKey: "CP-158" });
  });

  it("emits exactly one merged outcome when the run completes", async () => {
    const { h, outcomes } = watched();

    await runTask(h.deps, merging);

    expect(outcomes()).toEqual([{ outcome: "merged", taskKey: "CP-158" }]);
  });

  it("emits a gateRejected outcome that names the gate", async () => {
    const { h, outcomes } = watched({
      gateFor: () => rejectingGate("test-presence", "no test file was added"),
    });

    await runTask(h.deps, running("implement", "test-presence"));

    expect(outcomes()).toEqual([
      { outcome: "gateRejected", taskKey: "CP-158", detail: "test-presence" },
    ]);
  });

  it("emits a blocked outcome, the one the operator has to act on", async () => {
    const executor = {
      execute: vi.fn<Executor["execute"]>().mockResolvedValue({
        kind: "result",
        result: { ...completed, status: "blocked", blockedReason: "the scope is ambiguous" },
      }),
    };
    const { h, outcomes } = watched({ executor });

    await runTask(h.deps, task);

    expect(outcomes()).toEqual([
      { outcome: "blocked", taskKey: "CP-158", detail: "the scope is ambiguous" },
    ]);
  });

  // BP-1271. Another agent on this machine can read the socket these go to
  it.each([
    ["a question", { question: { text: "Which database?" } }, STOPPED_WITH_A_QUESTION],
    ["a question with options", { question: { text: "Which database?", options: ["Postgres"] } }, STOPPED_WITH_A_QUESTION],
  ])("says that %s was asked, never what it says", async (_what, asked, detail) => {
    const execute = vi.fn<Executor["execute"]>().mockResolvedValue({ kind: "result", result: { ...completed, status: "needs_answer", ...asked } });
    const { h, outcomes } = watched({ executor: { execute } });

    await runTask(h.deps, task);

    expect(outcomes()).toEqual([{ outcome: "blocked", taskKey: "CP-158", detail }]);
    expect(h.recordRun.mock.calls[0][1].detail).toContain("Which database?");
  });

  it("emits a released outcome when the usage limit ends the run", async () => {
    const executor = {
      execute: vi.fn<Executor["execute"]>().mockResolvedValue({ kind: "usage_limit" }),
    };
    const { h, outcomes } = watched({ executor });

    await runTask(h.deps, task);

    expect(outcomes()).toEqual([
      { outcome: "released", taskKey: "CP-158", detail: "usage limit reached" },
    ]);
  });

  // The detail reaches a Notification Center database that outlives the run, so it takes the same
  // route as board-bound text rather than a shorter one.
  it("scrubs a secret out of an outcome detail", async () => {
    const executor = {
      execute: vi.fn<Executor["execute"]>().mockResolvedValue({
        kind: "result",
        result: {
          ...completed,
          status: "blocked",
          blockedReason: "could not auth with cpw_deadbeef0123456789abcdef01234567",
        },
      }),
    };
    const { h, outcomes } = watched({ executor });

    await runTask(h.deps, task);

    // Asserted positively first: an empty outcome list would satisfy the negative on its own
    expect(outcomes()).toHaveLength(1);
    expect(outcomes()[0]).toMatchObject({ outcome: "blocked", taskKey: "CP-158" });
    expect(JSON.stringify(outcomes())).not.toContain("cpw_deadbeef");
  });

  // Asserted only that runTask resolved, with no bus attached to count outcomes on — it could not
  // fail for the property it names. Counting them on a bus that IS attached is the real question.
  it("emits exactly one outcome for a run, never a second after it settles", async () => {
    const { h, outcomes } = watched({ gateFor: () => rejectingGate("build", "it does not build") });

    await runTask(h.deps, running("implement", "build"));

    expect(outcomes()).toHaveLength(1);
    expect(outcomes()[0]).toMatchObject({ outcome: "gateRejected" });
  });

  it("stops at the gate that rejected, which is the phase a human needs to see", async () => {
    const { h, phases } = watched({
      gateFor: (entry) =>
        entry.key === "test-presence"
          ? rejectingGate("test-presence", "no test file was added")
          : passingGate(entry.key),
    });

    await runTask(h.deps, running("implement", "diff-size", "test-presence", "push"));

    expect(h.reporter.gateRejected).toHaveBeenCalled();
    expect(phases().at(-1)).toBe("gates:test-presence");
  });

  it("says nothing beyond the stage it never got past when the worktree cannot be created", async () => {
    const workspace = {
      create: vi.fn<Workspace["create"]>().mockRejectedValue(new Error("disk full")),
      destroy: vi.fn<Workspace["destroy"]>().mockResolvedValue(undefined),
      keepStart: vi.fn(async () => null),
      listWorktrees: vi.fn<Workspace["listWorktrees"]>().mockResolvedValue([]),
    };
    const { h, phases } = watched({ workspace });

    await runTask(h.deps, task);

    expect(phases()).toEqual(["claiming", "worktree"]);
  });

  // The run's only agent-authored input, and the only route it may take: summarise() bounds it into
  // a name and a path. Handing the raw event to a sink instead would put file bodies on the board.
  it("puts the agent's own stream on the bus through the summarising entry point", async () => {
    const execute = vi.fn<Executor["execute"]>(async ({ onEvent }) => {
      onEvent?.({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "Edit",
              input: { file_path: "src/a.ts", content: "TOKEN=cpw_deadbeef0123456789abcdef01234567" },
            },
          ],
        },
      } as never);
      return { kind: "result", result: completed };
    });
    const { h, seen } = watched({ executor: { execute } });

    await runTask(h.deps, task);

    expect(seen).toContainEqual({ phase: "agent", tool: { name: "Edit", target: "src/a.ts" } });
    expect(JSON.stringify(seen)).not.toContain("cpw_deadbeef");
  });

  it("asks the executor for its cost even with no bus attached", async () => {
    const h = harness();

    await runTask(h.deps, task);

    expect(h.executor.execute.mock.calls[0][0].onCost).toBeTypeOf("function");
    expect(h.reporter.delivered).toHaveBeenCalled();
  });
});

// Merging is a property of the composition now: the default agent pushes and opens a pull request,
// and only an agent carrying a Merge step merges. There is no flag to turn on.
describe("whether a run merges", () => {
  it("opens the pull request and stops when the agent carries no merge step", async () => {
    const h = harness();

    await runTask(h.deps, task);

    expect(h.delivery.push).toHaveBeenCalled();
    expect(h.delivery.openPr).toHaveBeenCalled();
    expect(h.delivery.merge).not.toHaveBeenCalled();
  });

  it("reports it as delivered for review, never as merged", async () => {
    const h = harness();

    await runTask(h.deps, task);

    expect(h.reporter.delivered).toHaveBeenCalledWith(task, "https://x/pull/7", "did it", false, []);
    expect(h.reporter.merged).not.toHaveBeenCalled();
  });

  it("never reaches the merge phase", async () => {
    const telemetry = createTelemetry();
    const seen: TelemetryUpdate[] = [];
    telemetry.subscribe((u) => seen.push(u));
    const h = harness({ telemetry });

    await runTask(h.deps, task);

    const phases = seen.filter((u): u is Progress => !isQuota(u) && !isOutcome(u)).map((u) => u.phase);
    expect(phases).toContain("pr");
    expect(phases).not.toContain("merge");
  });

  it("emits a delivered outcome carrying the pull request url", async () => {
    const telemetry = createTelemetry();
    const seen: TelemetryUpdate[] = [];
    telemetry.subscribe((u) => seen.push(u));
    const h = harness({ telemetry });

    await runTask(h.deps, task);

    expect(seen.filter(isOutcome)).toEqual([
      { outcome: "delivered", taskKey: "CP-158", detail: "https://x/pull/7" },
    ]);
  });

  it("merges when the agent carries the step", async () => {
    const h = harness();

    await runTask(h.deps, merging);

    expect(h.delivery.merge).toHaveBeenCalled();
    expect(h.reporter.merged).toHaveBeenCalled();
    expect(h.reporter.delivered).not.toHaveBeenCalled();
  });
});

/**
 * BP-609. Every one of these paths hands the task back the same way — `reporter.released`, attempt
 * refunded — and before this they recorded the same word for it. So the runs list, the fleet
 * history and the menubar could not separate "this machine is broken and is taking no work" from
 * "this account is waiting for a clock", which is the one fact the operator has to act on.
 *
 * Driven through `recordRun` and the telemetry bus together because they are read by different
 * people: the record is what the board keeps, the emission is what the menubar switches on, and
 * only the record goes through OUTCOMES.
 */
describe("what a machine fault is recorded as", () => {
  function watchedOutcomes(overrides: Partial<PipelineDeps> = {}) {
    const telemetry = createTelemetry();
    const seen: TelemetryUpdate[] = [];
    telemetry.subscribe((update) => seen.push(update));
    const h = harness({ telemetry, ...overrides });
    return { h, outcomes: () => seen.filter(isOutcome) };
  }

  async function settledBy(overrides: Partial<PipelineDeps> = {}) {
    const { h, outcomes } = watchedOutcomes(overrides);
    const disposition = await runTask(h.deps, task);
    const [, record] = h.recordRun.mock.calls.at(-1)!;
    return { disposition, record, emitted: outcomes().at(-1), reporter: h.reporter };
  }

  it("records a step the machine could not run as a machine fault, not a release", async () => {
    const execute = vi
      .fn<Executor["execute"]>()
      .mockResolvedValue({ kind: "machine_fault", message: "this machine has no sandbox" });

    const settled = await settledBy({ executor: { execute } });

    expect(settled.disposition).toBe("machine-fault");
    expect(settled.record).toMatchObject({
      outcome: "machineFault",
      detail: "this machine has no sandbox",
    });
    expect(settled.emitted).toMatchObject({ outcome: "machineFault" });
    // The board action is unchanged: the task goes back to the queue with its attempt refunded
    expect(settled.reporter.released).toHaveBeenCalled();
  });

  it("records a gate the machine could not run as a machine fault", async () => {
    const settled = await settledBy({
      gateFor: () => ({
        name: "review",
        run: async () => ({ ok: false, reason: "this machine has no sandbox", machineFault: true }),
      }),
    });

    expect(settled.disposition).toBe("machine-fault");
    expect(settled.record).toMatchObject({ outcome: "machineFault" });
    expect(settled.emitted).toMatchObject({ outcome: "machineFault" });
  });

  /**
   * The record's detail is the only durable account of a fault: the card's comment is not reachable
   * from the run history, and the menubar keeps no reason once its notification is gone. Two of the
   * four paths had the reason in hand and passed a fixed sentence instead, so every DNS outage and
   * every broken checkout read identically (found in review).
   */
  /**
   * The cap is where the reason was being lost. `settle` cuts the emitted detail at 200 characters
   * and git's stderr — the half that says what broke — is last. Against this repository's own
   * remote the URL and the wrapping that used to go in front of it reached 200 before the cause
   * began, so the operator got boilerplate. workspace.ts no longer wraps one BaseUnavailableError
   * in another (BP-619); the cap is still what this test is about, which is why it stayed.
   *
   * Built from the real message rather than a short stand-in, because a short one fits either way
   * and proves nothing (found in review).
   */
  it("keeps git's own answer inside the cap the menubar reads", async () => {
    const url = "git@github-rafalpodles:rafalpodles/board-planner.git";
    // The shape `workspace.create` throws since BP-619: one clause, naming the branch, the remote
    // and git's own answer once each. It used to arrive wrapped in a sentence that said the first
    // of those a second time.
    const { h, outcomes } = watchedOutcomes();
    h.workspace.create.mockRejectedValue(
      new BaseUnavailableError(
        `could not read refs/heads/main from ${url} (fatal: Could not read from remote repository.)`
      )
    );

    await runTask(h.deps, task);

    const emitted = outcomes().at(-1) as { detail: string };
    expect(emitted.detail).toContain("Could not read from remote repository");
    expect(emitted.detail).toContain("could not read refs/heads/main");
    // This shape composes to 172, under the cap, so `fitDetail` returns on its first line and the
    // assertions above pass against the head-only version they were written to reject. Said here
    // rather than fixed by lengthening it: the point of THIS test is the class-name strip and the
    // dropped prefix, and the neighbour below is where the cut is exercised (found in review).
    expect(emitted.detail).not.toContain("…");
    expect(emitted.detail.length).toBeLessThan(200);
  });

  /**
   * The same bug one remote longer, and the test where the cut is actually exercised: this shape
   * composes to 272. Over https git echoes the remote a second time inside its own stderr, so the
   * URL is in the sentence twice and a head-only cut loses the cause entirely — see `fitDetail` for
   * the measured thresholds and the string they were measured against. The first fix moved that
   * cliff; keeping both ends removes it (found in review, twice, and the figure that used to stand
   * in this docblock was the third copy of one that never reproduced).
   */
  it("keeps the cause even when the remote is long enough to fill the cap twice", async () => {
    const url = "https://github.com/acme-engineering-platform/deployment-service.git";
    const { h, outcomes } = watchedOutcomes();
    h.workspace.create.mockRejectedValue(
      new BaseUnavailableError(
        `could not read refs/heads/main from ${url} (fatal: unable to access '${url}/': ` +
          `Could not resolve host: github.com)`
      )
    );

    await runTask(h.deps, task);

    const emitted = outcomes().at(-1) as { detail: string };
    // Both ends: what was being attempted, and what went wrong. The middle is git echoing the
    // remote a second time inside its own stderr — which BP-619 could not remove, and this cut
    // is what keeps it from costing the cause.
    expect(emitted.detail).toContain("could not read refs/heads/main");
    expect(emitted.detail).toContain("Could not resolve host");
    expect(emitted.detail.length).toBeLessThanOrEqual(200);
    // And the head stops at a word boundary. Cut mid-URL the head reads as a real, shorter remote,
    // which is the one way this can mislead rather than merely shorten — an operator checks the
    // address first (found in review). Since BP-619 the sentence is short enough that the cut
    // lands inside the first URL rather than after it, so the address exception is what holds
    // this now and the 60% budget rule no longer reaches the case.
    expect(emitted.detail).not.toMatch(/https:\/\/\S*…/);
  });

  // The address exception, against the rule it overrides: a cut inside a URL is backed up even
  // when the space before it is early enough that the budget rule would keep the raw cut.
  it("never shows half an address, whatever that costs the budget", async () => {
    const execute = vi.fn<Executor["execute"]>().mockResolvedValue({
      kind: "machine_fault",
      message: `at https://github.com/${"a".repeat(300)} (fatal: Could not resolve host)`,
    });
    const { h, outcomes } = watchedOutcomes({ executor: { execute } });

    await runTask(h.deps, task);

    const { detail } = outcomes().at(-1) as { detail: string };
    expect(detail).not.toMatch(/https:\/\/\S*…/);
    expect(detail.startsWith("at…")).toBe(true);
  });

  // Backing up to a space is only worth it while it leaves a head worth reading: a long unbroken
  // token after a short prefix would otherwise spend five characters of a two-hundred budget.
  it("does not throw away the budget backing up to an early space", async () => {
    const execute = vi.fn<Executor["execute"]>().mockResolvedValue({
      kind: "machine_fault",
      message: `abcde fghij${"x".repeat(400)}`,
    });
    const { h, outcomes } = watchedOutcomes({ executor: { execute } });

    await runTask(h.deps, task);

    expect((outcomes().at(-1) as { detail: string }).detail.length).toBe(200);
  });

  // A lone surrogate at either seam renders as a replacement character, and the tail is an offset
  // so it can land inside a pair. The head cannot, once it has backed up to a space.
  it("does not cut a character in half at either seam", async () => {
    const execute = vi.fn<Executor["execute"]>().mockResolvedValue({
      kind: "machine_fault",
      // One ASCII character first, so the head's slice lands mid-pair. Without it the head falls
      // exactly on a pair boundary and only the tail guard is exercised — dropping the head's left
      // the whole suite green (found in review).
      message: `x${"𝄞".repeat(200)}`,
    });
    const { h, outcomes } = watchedOutcomes({ executor: { execute } });

    await runTask(h.deps, task);

    const { detail } = outcomes().at(-1) as { detail: string };
    expect(detail).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(detail).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  // The control on the same cut: a 403 and a DNS failure against the same long remote must not
  // arrive as the same sentence, which is what head-only truncation made them.
  it("tells two failures of one long remote apart", async () => {
    const url = "https://github.com/acme-engineering-platform/deployment-service.git";
    const against = async (stderr: string) => {
      const { h, outcomes } = watchedOutcomes();
      h.workspace.create.mockRejectedValue(
        new BaseUnavailableError(
          `could not read refs/heads/main from ${url} (fatal: unable to access '${url}/': ${stderr})`
        )
      );
      await runTask(h.deps, task);
      return (outcomes().at(-1) as { detail: string }).detail;
    };

    expect(await against("Could not resolve host: github.com")).not.toBe(
      await against("The requested URL returned error: 403")
    );
  });

  /**
   * `fitDetail(scrub(detail))` and not the other way round, and nothing enforced the order: swapped,
   * the whole worker suite stayed green while a token straddling a cut point reached the
   * notification (found in review). The two-ended cut makes this bite harder than the old head-only
   * slice — two places a redaction can be split rather than one — and every length-bounded shape in
   * `SECRET` has the same property: neither half still matches, so neither half is redacted.
   */
  it("redacts before it cuts, so a secret on a cut point is not published in halves", async () => {
    const token = `ghp_${"A".repeat(40)}`;
    // Positioned so the TAIL boundary lands inside it, because the tail is a fixed offset and is
    // the cut point no detail can avoid. The head can split a token too, and the neighbour below
    // pins that: its backup only runs when the first half holds a space past 60% of the head, so a
    // space-free detail and a detail whose only early space is git's own `fatal: ` both take a raw
    // cut. Swapped, the tail keeps a run of the token with its `ghp_` prefix left behind in the
    // discarded middle, so `SECRET` matches neither half and a real credential fragment ships.
    const detail = `${"x".repeat(150)} ${token} ${"y".repeat(70)}`;
    const execute = vi
      .fn<Executor["execute"]>()
      .mockResolvedValue({ kind: "machine_fault", message: detail });
    const { h, outcomes } = watchedOutcomes({ executor: { execute } });

    await runTask(h.deps, task);

    const emitted = outcomes().at(-1) as { detail: string };
    expect(emitted.detail).not.toContain("ghp_");
    expect(emitted.detail).not.toContain("AAAAAAAAAA");
    expect(emitted.detail).toContain("[redacted]");
  });

  // `\w+`, not `\w*`: the star matched empty, so a bare `Error: ` in git's own output was stripped
  // along with the wrapper's class names. A stated behaviour change that nothing pinned (found in
  // review).
  it("strips the wrapper's class names and leaves git's own words alone", async () => {
    const { h, outcomes } = watchedOutcomes();
    h.workspace.create.mockRejectedValue(
      // The class name the strip removes is the one `String(error)` puts on the FRONT of this
      // message at the pipeline seam — since BP-619 there is no second one nested inside it.
      new BaseUnavailableError(
        "could not read refs/heads/main (remote: Error: repository not found)"
      )
    );

    await runTask(h.deps, task);

    const { detail } = outcomes().at(-1) as { detail: string };
    expect(detail).not.toContain("BaseUnavailableError");
    expect(detail).toContain("remote: Error: repository not found");
  });

  // The other seam, and the shape that has no space to back up to at all: `delivered` carries a
  // bare URL, and BP-306 records `gh pr create` putting a credential into one.
  it("redacts a secret straddling the head cut of a detail with no spaces in it", async () => {
    const token = `ghp_${"A".repeat(40)}`;
    const execute = vi.fn<Executor["execute"]>().mockResolvedValue({
      kind: "machine_fault",
      message: `https://example.invalid/${"a".repeat(60)}/${token}/${"b".repeat(120)}`,
    });
    const { h, outcomes } = watchedOutcomes({ executor: { execute } });

    await runTask(h.deps, task);

    const { detail } = outcomes().at(-1) as { detail: string };
    expect(detail).not.toContain("ghp_");
    expect(detail).not.toContain("AAAAAAAAAA");
  });

  it("carries the reason into the record, on the two paths that had it in hand", async () => {
    const gate = await settledBy({
      gateFor: () => ({
        name: "review",
        run: async () => ({
          ok: false,
          reason: "cannot confine the agent to /wt: ENOENT",
          machineFault: true,
        }),
      }),
    });
    // The whole sentence, not a substring of it: `stringContaining("ENOENT")` is equally happy with
    // `settle("machineFault", verdict.reason)`, which keeps the reason and loses which gate it was
    // (found in review).
    expect(gate.record).toMatchObject({
      detail: "the review gate could not run: cannot confine the agent to /wt: ENOENT",
    });

    const { h } = watchedOutcomes();
    h.workspace.create.mockRejectedValue(new BaseUnavailableError("no route to host"));
    await runTask(h.deps, task);
    expect(h.recordRun.mock.calls.at(-1)![1]).toMatchObject({
      detail: "no route to host",
    });
  });

  it("records an unreachable base branch as a machine fault", async () => {
    const { h, outcomes } = watchedOutcomes();
    h.workspace.create.mockRejectedValue(new BaseUnavailableError("no route to host"));

    await runTask(h.deps, task);

    expect(h.recordRun.mock.calls.at(-1)![1]).toMatchObject({ outcome: "machineFault" });
    expect(outcomes().at(-1)).toMatchObject({ outcome: "machineFault" });
  });

  it("records a checkout whose git config cannot be trusted as a machine fault", async () => {
    const { h, outcomes } = watchedOutcomes();
    h.workspace.create.mockRejectedValue(new PoisonedCheckoutError("core.hooksPath=/tmp/x"));

    await runTask(h.deps, task);

    expect(h.recordRun.mock.calls.at(-1)![1]).toMatchObject({ outcome: "machineFault" });
    expect(outcomes().at(-1)).toMatchObject({ outcome: "machineFault" });
  });

  // The controls. These are the two releases the new outcome has to stay distinct from — read as
  // faulted, an operator would be sent to fix a machine that is working.
  it("leaves a usage limit recorded as released", async () => {
    const execute = vi.fn<Executor["execute"]>().mockResolvedValue({ kind: "usage_limit" });

    const settled = await settledBy({ executor: { execute } });

    expect(settled.disposition).toBeUndefined();
    expect(settled.record).toMatchObject({ outcome: "released", detail: "usage limit reached" });
  });

  /**
   * The nearest overshoot, and the one nothing else in this suite can see. A gate that hit the
   * usage limit settles eight lines below the gate-fault branch and carries the same sentence; the
   * existing test on that path asserts `reporter.released`, which BOTH branches call, so moving
   * that `settle` to machineFault passed all 1332 worker tests (found in review).
   */
  it("leaves a gate that hit the usage limit recorded as released", async () => {
    const { h, outcomes } = watchedOutcomes({
      gateFor: () => ({
        name: "review",
        run: async () => ({
          ok: false,
          reason:
            "the review could not be completed: claude exited 1\nClaude AI usage limit reached|1754006400",
        }),
      }),
    });

    const disposition = await runTask(h.deps, running("implement", "review"));

    expect(disposition).toBeUndefined();
    expect(h.recordRun.mock.calls.at(-1)![1]).toMatchObject({ outcome: "released" });
    expect(outcomes().at(-1)).toMatchObject({ outcome: "released" });
  });

  it("leaves a misconfigured base branch recorded as requeued", async () => {
    const { h } = watchedOutcomes();
    h.workspace.create.mockRejectedValue(
      new BaseUnavailableError("did not report refs/heads/main", "configuration")
    );

    await runTask(h.deps, task);

    expect(h.recordRun.mock.calls.at(-1)![1]).toMatchObject({ outcome: "requeued" });
  });
});

// BP-780. The pull request used to carry only the agent's summary, which — the agent having no
// shell — ended "the tests were not run" while the worker had just run them.
describe("the checks a pull request lists", () => {
  it("hands delivery every gate the run passed, in order, with what each ran and how long it took", async () => {
    let clock = 1_000;
    const h = harness({
      now: () => (clock += 1_500),
      gateFor: (entry) =>
        entry.key === "build"
          ? {
              name: "build",
              run: vi.fn<Gate["run"]>().mockResolvedValue({
                ok: true,
                reason: "",
                commands: ["npm ci --ignore-scripts", "npm run build"],
              }),
            }
          : passingGate(entry.key),
    });

    await runTask(h.deps, task);

    const checks = vi.mocked(h.delivery.openPr).mock.calls[0][4];
    expect(checks?.map((check) => check.name)).toEqual([
      "protected-paths",
      "diff-size",
      "test-presence",
      "build",
      "test-run",
      "review",
    ]);
    expect(checks?.[3]).toEqual({
      name: "build",
      result: "passed",
      commit: IMPLEMENT_COMMIT_SHA,
      commands: ["npm ci --ignore-scripts", "npm run build"],
      durationMs: 1_500,
    });
  });

  // Every edit step commits, as sha-edit-1, sha-edit-2…, and a gate judges the newest of them
  function committing(...keys: string[]) {
    let dirty = true;
    const shas: string[] = [];
    const runner = {
      run: vi.fn<Runner["run"]>(async (_command, args) => {
        if (args.includes("status")) return shell(dirty ? " M a.ts\n" : "");
        if (args.includes("commit")) {
          dirty = false;
          shas.push(`sha-edit-${shas.length + 1}`);
          return shell();
        }
        if (args.includes("rev-list")) return shell(shas.length ? `${[...shas].reverse().join("\n")}\n` : "");
        if (args.includes("rev-parse")) return shell(shas.at(-1) ?? "base1");
        return shell();
      }),
    };
    const execute = vi.fn<Executor["execute"]>(async () => {
      dirty = true;
      return { kind: "result", result: completed };
    });
    const implement = DEFAULT_SEQUENCE[0];
    const collectDiff = vi.fn<PipelineDeps["collectDiff"]>(async () => ({ ...diff, headSha: shas.at(-1) ?? "base1" }));
    const sequence = keys.map((key) => (key === "polish" ? { ...implement, key, name: "Polish" } : running(key).agent.sequence[0]));
    return { shas, over: { runner, executor: { execute }, collectDiff }, task: { ...task, agent: agentOf(sequence) } };
  }
  const recorded = (h: ReturnType<typeof harness>) => h.recordRun.mock.calls.at(-1)![1];

  it("are recorded beside what the run was told around its task", async () => {
    const sent = { epic: true, links: 1, fields: 2, cut: false, characters: 640 };
    const run = committing("implement", "build", "push", "pull-request");
    const edit = run.over.executor.execute;
    const execute = vi.fn<Executor["execute"]>(async (options) => { options.onContext?.(sent); return edit(options); });
    const h = harness({ ...run.over, executor: { execute } });

    await runTask(h.deps, run.task);

    expect(recorded(h)).toMatchObject({
      outcome: "delivered",
      taskContext: sent,
      pullRequests: [{ url: "https://x/pull/7", commit: "sha-edit-1", checks: [{ name: "build", result: "passed" }] }],
      pushedCommits: [],
    });
  });

  // Review of BP-780: a gate that ran before a later edit step never saw the code delivered
  it("lists only the gates that ran after the last commit, and records the same", async () => {
    const run = committing("implement", "test-run", "polish", "diff-size", "push", "pull-request");
    const h = harness(run.over);

    await runTask(h.deps, run.task);

    expect(run.shas).toHaveLength(2);
    expect(vi.mocked(h.delivery.openPr).mock.calls[0][4]?.map((check) => check.name)).toEqual([
      "diff-size",
    ]);
    expect(recorded(h).pullRequests).toEqual([
      { url: "https://x/pull/7", commit: "sha-edit-2", checks: [{ name: "diff-size", result: "passed" }] },
    ]);
  });

  // BP-1257
  it("records each gate the delivered commit passed, by name and result alone", async () => {
    const h = harness();

    await runTask(h.deps, task);

    expect(recorded(h).pullRequests).toEqual([
      {
        url: "https://x/pull/7",
        commit: IMPLEMENT_COMMIT_SHA,
        checks: ["protected-paths", "diff-size", "test-presence", "build", "test-run", "review"].map((name) => ({ name, result: "passed" })),
      },
    ]);
  });

  it("never lends the pull request a check that judged a commit made after the push", async () => {
    const run = committing("implement", "build", "push", "pull-request", "polish", "test-run");
    const h = harness(run.over);

    await runTask(h.deps, run.task);

    expect(run.shas).toHaveLength(2);
    expect(recorded(h)).toMatchObject({
      outcome: "delivered",
      pullRequests: [{ commit: "sha-edit-1", checks: [{ name: "build", result: "passed" }] }],
    });
  });

  it("records a gate that refused the commit an open pull request carries", async () => {
    const run = committing("implement", "build", "push", "pull-request", "review", "test-run");
    const h = harness({ ...run.over, gateFor: gateForOnly("review", rejectingGate("review", "no")) });

    await runTask(h.deps, run.task);

    expect(recorded(h)).toMatchObject({ outcome: "refused", refusedBy: "review" });
    expect(recorded(h).pullRequests?.[0].checks).toEqual([
      { name: "build", result: "passed" },
      { name: "review", result: "refused" },
    ]);
  });

  it("names the refused commit once it is pushed to the open pull request's branch", async () => {
    const run = committing("implement", "build", "push", "pull-request", "polish", "review");
    const h = harness({ ...run.over, gateFor: gateForOnly("review", rejectingGate("review", "no")) });

    await runTask(h.deps, run.task);

    expect(vi.mocked(h.delivery.push).mock.calls.map((call) => call[2])).toEqual(["sha-edit-1", "sha-edit-2"]);
    expect(recorded(h).pullRequests).toEqual([
      { url: "https://x/pull/7", commit: "sha-edit-2", checks: [{ name: "review", result: "refused" }] },
    ]);
  });

  it("keeps the delivered commit's checks when the refused one could not be pushed", async () => {
    const run = committing("implement", "build", "push", "pull-request", "polish", "review");
    const push = vi.fn<Delivery["push"]>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("git push failed (exit 1)"));
    const delivery = deliverySpy({ push });
    const h = harness({ ...run.over, createDelivery: () => delivery, gateFor: gateForOnly("review", rejectingGate("review", "no")) });

    await runTask(h.deps, run.task);

    expect(recorded(h).pullRequests).toEqual([
      { url: "https://x/pull/7", commit: "sha-edit-1", checks: [{ name: "build", result: "passed" }] },
    ]);
  });

  it("keeps the delivered commit's checks when the refused one is withheld on purpose", async () => {
    const run = committing("implement", "build", "push", "pull-request", "polish", "protected-paths");
    const h = harness({ ...run.over, gateFor: gateForOnly("protected-paths", rejectingGate("protected-paths", "no")) });

    await runTask(h.deps, run.task);

    expect(run.shas).toHaveLength(2);
    expect(h.delivery.push).toHaveBeenCalledTimes(1);
    expect(recorded(h)).toMatchObject({
      outcome: "refused",
      pullRequests: [{ commit: "sha-edit-1", checks: [{ name: "build", result: "passed" }] }],
    });
  });

  // Which gate changed the tree does not matter, and a status git could not give is no proof of a clean one
  const changing = (key: string, status: CommandResult, refuses?: string) => {
    const last = key === "build" ? "test-run" : "build";
    const run = committing("implement", key, "diff-size", last, "push", "pull-request");
    let changed = false;
    const clean = run.over.runner.run.getMockImplementation()!;
    run.over.runner.run.mockImplementation(async (command, args, options) =>
      changed && args.includes("status") ? status : clean(command, args, options),
    );
    const logError = vi.fn();
    const h = harness({
      ...run.over,
      logError,
      gateFor: (entry) => ({
        name: entry.key,
        run: async () => {
          if (entry.key === key) changed = true;
          return entry.key === refuses ? { ok: false, reason: "no" } : { ok: true, reason: "" };
        },
      }),
    });
    return { h, run, logError };
  };

  it.each([
    ["test-run", "holds a changed file", "build", shell(" M package-lock.json\n")],
    ["build", "holds a changed file", "test-run", shell(" M package-lock.json\n")],
    ["test-run", "holds a new file", "build", shell("?? src/generated.ts\n")],
    ["test-run", "cannot be compared", "build", { ...shell(), code: 128, stderr: "fatal: index file corrupt" }],
    ["test-run", "takes too long to compare", "build", { ...shell(), timedOut: true }],
  ])("lists no pass of %s over a tree that %s after %s, and delivers as before", async (gate, _what, earlier, status) => {
    const { h, run, logError } = changing(earlier, status);

    await runTask(h.deps, run.task);

    expect(recorded(h)).toMatchObject({ outcome: "delivered" });
    expect(recorded(h).pullRequests?.[0].checks).toEqual([
      { name: earlier, result: "passed" },
      { name: "diff-size", result: "passed" },
    ]);
    expect(vi.mocked(h.delivery.openPr).mock.calls[0][4]?.map(({ name, result }) => [name, result])).toEqual([
      [earlier, "passed"],
      ["diff-size", "passed"],
      [gate, "files-changed"],
    ]);
    expect(logError.mock.calls.flat().filter((line) => line.includes(`the ${running(gate).agent.sequence[0].name} gate runs on files`))).toHaveLength(1);
  });

  it("still records a refusal of a gate that ran over changed files", async () => {
    const { h, run } = changing("build", shell(" M package-lock.json\n"), "test-run");
    const sequence = run.task.agent.sequence;
    const early = [sequence[0], ...sequence.slice(-2), ...sequence.slice(1, -2)];

    await runTask(h.deps, { ...run.task, agent: agentOf(early) });

    expect(recorded(h).pullRequests?.[0].checks.at(-1)).toEqual({ name: "test-run", result: "refused" });
  });

  it.each([
    ["the machine could not run", { ok: false, reason: "no sandbox", machineFault: true }],
    ["the usage limit stopped", { ok: false, reason: "the review could not be completed: usage limit reached" }],
    ["found a tampered checkout", { ok: false, reason: "", tampered: "another .git" }],
  ])("gives no result to a gate %s, nor to the ones after it", async (_why, verdict) => {
    const run = committing("implement", "build", "push", "pull-request", "review", "test-run");
    const h = harness({ ...run.over, gateFor: gateForOnly("review", { name: "review", run: async () => verdict }) });

    await runTask(h.deps, run.task);

    expect(recorded(h).pullRequests?.[0].checks).toEqual([{ name: "build", result: "passed" }]);
  });

  describe("a commit pushed with no pull request of the run's own", () => {
    const refusing = (key: string) => gateForOnly(key, rejectingGate(key, "no"));
    const passed = (name: string) => ({ name, result: "passed" });

    it("is named with what refused it, and is no pull request", async () => {
      const run = committing("implement", "build", "review", "push", "pull-request");
      const h = harness({ ...run.over, gateFor: refusing("review") });

      await runTask(h.deps, run.task);

      expect(vi.mocked(h.delivery.push).mock.calls.map((call) => call[2])).toEqual(["sha-edit-1"]);
      expect(recorded(h)).toMatchObject({ outcome: "refused", pullRequests: [] });
      expect(recorded(h).pushedCommits).toEqual([{ commit: "sha-edit-1", checks: [passed("build"), { name: "review", result: "refused" }] }]);
    });

    it("is named when the pull request could not be opened", async () => {
      const run = committing("implement", "build", "push", "pull-request");
      const delivery = deliverySpy({ openPr: vi.fn(async () => { throw new Error("gh pr create failed (exit 1)"); }) });
      const h = harness({ ...run.over, createDelivery: () => delivery });

      await runTask(h.deps, run.task);

      expect(recorded(h)).toMatchObject({ outcome: "failed", pullRequests: [] });
      expect(recorded(h).pushedCommits).toEqual([{ commit: "sha-edit-1", checks: [passed("build")] }]);
    });

    it("is the last one pushed, not a later one that was withheld", async () => {
      const run = committing("implement", "build", "push", "polish", "protected-paths");
      const h = harness({ ...run.over, gateFor: refusing("protected-paths") });

      await runTask(h.deps, run.task);

      expect(run.shas).toHaveLength(2);
      expect(recorded(h).pushedCommits).toEqual([{ commit: "sha-edit-1", checks: [passed("build")] }]);
    });

    it.each([
      ["nothing of the run reached the branch before", ["implement", "review"], []],
      ["an earlier push did", ["implement", "build", "push", "polish", "review"], [{ commit: "sha-edit-1", checks: [passed("build")] }]],
    ])("is never one put aside on another branch, where %s", async (_when, keys, pushedCommits) => {
      const run = committing(...keys);
      const push = vi.fn<Delivery["push"]>(async () => {
        if (run.shas.length === keys.filter((key) => key === "implement" || key === "polish").length) {
          throw new BranchTakenError("`cp-158/worker` holds commits by Jan", "cp-158/worker-2");
        }
      });
      const h = harness({ ...run.over, createDelivery: () => deliverySpy({ push }), gateFor: refusing("review") });

      await runTask(h.deps, run.task);

      expect(push.mock.calls.at(-1)![2]).toBe(run.shas.at(-1));
      expect(recorded(h)).toMatchObject({ outcome: "refused", pullRequests: [] });
      expect(recorded(h).pushedCommits).toEqual(pushedCommits);
    });

    // BP-1295
    describe("when the tests were already failing on base", () => {
      const suite: SuiteFailure = { code: 1, tests: ["a > b"], lines: new Map(), fingerprint: "", lastLines: [] };
      const red: BaseTestsAnswer = { kind: "red-on-base", remote: "r", baseSha: "base1", tests: ["a > b"], lastLines: [], sincePassed: 1, entries: [] };
      const base = { remote: "r", branch: "main", checkoutBase: vi.fn(), changedOnBase: vi.fn(async () => ({ head: "base1", files: [] })), baseHead: vi.fn(), fetchBase: vi.fn() };
      const refusedTests = { name: "test-run", result: "refused" };
      const onRedBase = (keys: string[], over: Partial<PipelineDeps> = {}, ask = async (): Promise<BaseTestsAnswer> => red) => {
        const run = committing(...keys);
        const failing = { name: "test-run", run: vi.fn<Gate["run"]>(async () => ({ ok: false, reason: "the test suite failed", suite })) };
        return { run, h: harness({ ...run.over, base, baseTests: { ask, runOnBase: vi.fn(), passed: vi.fn() }, gateFor: gateForOnly("test-run", failing), ...over }) };
      };

      it("is named with its tests refused, never passed, in a run that is a machine fault", async () => {
        const { run, h } = onRedBase(["implement", "build", "test-run", "push", "pull-request"]);
        await runTask(h.deps, run.task);
        expect(h.recordRun).toHaveBeenCalledTimes(1);
        expect(recorded(h)).toMatchObject({ outcome: "machineFault", refusedBy: "", pullRequests: [], detail: "the tests were already failing on base base1: 1 test, a > b" });
        expect(recorded(h).pushedCommits).toEqual([{ commit: "sha-edit-1", checks: [passed("build"), refusedTests] }]);
      });

      it("is not claimed by the record or the comment when the push got no answer", async () => {
        const silent = vi.fn<Delivery["push"]>().mockRejectedValue(new UnansweredPushError("git push timed out after 120000ms"));
        const { run, h } = onRedBase(["implement", "test-run"], { createDelivery: () => deliverySpy({ push: silent }) });
        await runTask(h.deps, run.task);
        expect(recorded(h)).toMatchObject({ outcome: "machineFault", pullRequests: [] });
        expect(recorded(h)).not.toHaveProperty("pushedCommits");
        const where = h.reporter.redOnBase.mock.calls[0][3];
        expect(where).toContain("could not confirm that the work was pushed: Error: git push timed out after 120000ms. `cp-158/worker` may or may not have it; it is also in the worktree at `");
        expect(where).not.toContain("was not pushed");
        expect(h.workspace.destroy).not.toHaveBeenCalled();
      });

      it("is still named when the run is stopped while base is asked", async () => {
        const stop = new AbortController();
        const { run, h } = onRedBase(["implement", "build", "push", "test-run"], { signal: stop.signal }, async () => (stop.abort("cancelled"), { kind: "undecided", reason: "stopped", why: "the run was stopped" }));
        await runTask(h.deps, run.task);
        expect(h.recordRun).toHaveBeenCalledTimes(1);
        expect(recorded(h)).toMatchObject({ outcome: "released", detail: "the run was stopped" });
        expect(recorded(h).pushedCommits).toEqual([{ commit: "sha-edit-1", checks: [passed("build"), refusedTests] }]);
      });
    });

    describe("and the run ends after that", () => {
      const pushedFirst = "`cp-158/worker` was pushed by an earlier step, and nothing since. The commit pushed is `sha-edit-1`";
      const suite: SuiteFailure = { code: 1, tests: ["a > b"], lines: new Map(), fingerprint: "", lastLines: [] };
      const red: BaseTestsAnswer = { kind: "red-on-base", remote: "r", baseSha: "base1", tests: ["a > b"], lastLines: [], sincePassed: 1, entries: [] };
      const base = { remote: "r", branch: "main", checkoutBase: vi.fn(), changedOnBase: vi.fn(async () => ({ head: "base1", files: [] })), baseHead: vi.fn(), fetchBase: vi.fn() };
      const offlineAfterTheFirst = () => deliverySpy({ push: vi.fn<Delivery["push"]>().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("offline")) });

      it.each([
        ["", ["implement", "push"]],
        [", which https://x/pull/7 now carries", ["implement", "push", "pull-request"]],
      ])("is said when a gate is one this worker does not have%s", async (opened, keys) => {
        const run = committing(...keys, "review");
        const h = harness({ ...run.over, gateFor: () => null });
        await runTask(h.deps, run.task);
        expect(h.reporter.failed.mock.calls[0][1]).toContain(`as it was composed. ${pushedFirst}${opened}. The worktree is kept`);
      });

      it("is said when a later step leaves the worktree unclean", async () => {
        const run = committing("implement", "push", "polish");
        const git = run.over.runner.run;
        const runner = { run: vi.fn<Runner["run"]>(async (...args) => {
          const answer = await git(...args);
          return run.shas.length === 2 && args[1].includes("status") ? shell(" M left.ts\n") : answer;
        }) };
        const h = harness({ ...run.over, runner });
        await runTask(h.deps, run.task);
        expect(h.reporter.failed.mock.calls[0][1]).toMatch(/Polish left the worktree unclean/);
        expect(h.reporter.failed.mock.calls[0][1]).toContain(`${pushedFirst}. The worktree is kept`);
      });

      it.each([["that commit", ["implement", "push", "test-run"]], ["a later one", ["implement", "push", "polish", "test-run"]]])("is said when the tests were red on base and %s could not be pushed", async (judged, keys) => {
        const run = committing(...keys);
        const failing = { name: "test-run", run: vi.fn<Gate["run"]>(async () => ({ ok: false, reason: "failed", suite })) };
        const h = harness({ ...run.over, createDelivery: offlineAfterTheFirst, base, baseTests: { ask: async () => red, runOnBase: vi.fn(), passed: vi.fn() }, gateFor: gateForOnly("test-run", failing) });
        await runTask(h.deps, run.task);
        expect(h.reporter.redOnBase.mock.calls[0][3]).toMatch(/^The work was not pushed again: .*offline/);
        expect(h.reporter.redOnBase.mock.calls[0][3]).toContain(`${pushedFirst}. This gate judged ${judged}. It is in the worktree`);
      });

      it.each([["that commit", ["implement", "push", "review"]], ["a later one", ["implement", "push", "polish", "review"]]])("is said when a gate refuses and %s could not be pushed", async (judged, keys) => {
        const run = committing(...keys);
        const h = harness({ ...run.over, createDelivery: offlineAfterTheFirst, gateFor: refusing("review") });
        await runTask(h.deps, run.task);
        const reason = h.reporter.gateRejected.mock.calls[0][5];
        expect(reason).toContain(`**The branch was not pushed again**: Error: offline. ${pushedFirst}. This gate judged ${judged}. The work is in the worktree`);
        expect(reason).not.toMatch(/not on the remote|exists only/);
      });

      it("is said when the gate is one whose refusal withholds the branch", async () => {
        const run = committing("implement", "push", "protected-paths");
        const h = harness({ ...run.over, gateFor: refusing("protected-paths") });
        await runTask(h.deps, run.task);
        expect(h.reporter.gateRejected.mock.calls[0][5]).toContain(`**The branch was not pushed again**, on purpose: what it carries is exactly what this gate refused. ${pushedFirst}. This gate judged that commit. The work is in the worktree`);
      });
    });

    describe("when what refused the change printed more than a comment holds", () => {
      const printed = `the test suite failed (exit 1):\n${"x".repeat(2000)}`;
      const atLength = `git push failed (exit 1):\n${"remote: no ".repeat(200)}\nfatal: offline`;
      const suite: SuiteFailure = { code: 1, tests: ["a > b"], lines: new Map(), fingerprint: "", lastLines: [] };
      const base = { remote: "r", branch: "main", checkoutBase: vi.fn(), changedOnBase: vi.fn(async () => ({ head: "base1", files: [] })), baseHead: vi.fn(), fetchBase: vi.fn() };
      const earlier = "`cp-158/worker` was pushed by an earlier step, and nothing since. The commit pushed is `sha-edit-1`, which https://x/pull/7 now carries.";

      it.each<[string, string, Error, string[]]>([
        ["a second push failed", "test-run", new Error("offline"), ["**The branch was not pushed again**: Error: offline.", earlier, "This gate judged a later one."]],
        ["a second push failed at length", "test-run", new Error(atLength), ["**The branch was not pushed again**: Error: git push failed (exit 1):", "fatal: offline.", earlier, "This gate judged a later one."]],
        ["the push was withheld", "protected-paths", new Error("never asked"), ["**The branch was not pushed again**, on purpose", earlier, "This gate judged a later one."]],
        ["a second push got no answer", "test-run", new UnansweredPushError("git push timed out"), ["**The worker could not confirm that the branch was pushed**: Error: git push timed out. `cp-158/worker` may or may not have this work;"]],
      ])("the comment still says where the work is when %s", async (_when, gate, error, said) => {
        const run = committing("implement", "push", "pull-request", "polish", gate);
        const push = vi.fn<Delivery["push"]>().mockResolvedValueOnce(undefined).mockRejectedValue(error);
        const failing = { name: gate, run: vi.fn<Gate["run"]>(async () => ({ ok: false, reason: printed, suite })) };
        const ask = async (): Promise<BaseTestsAnswer> => ({ kind: "only-with-change", newlyRed: ["a > b"], alreadyRed: ["c > d"] });
        const h = harness({
          ...run.over,
          createReporter: (api, ids) => createReporter(api as ApiClient, ids),
          createDelivery: () => deliverySpy({ push }),
          base,
          baseTests: { ask, runOnBase: vi.fn(), passed: vi.fn() },
          gateFor: gateForOnly(gate, failing),
        });

        await runTask(h.deps, run.task);

        const comment = h.api.comment.mock.calls.at(-1)![2];
        for (const sentence of [...said, "the worktree at `/wt`"]) expect(comment).toContain(sentence);
        expect(comment).toContain("1 of these tests fails on the base branch too. Only with this change:\n\n- `a > b`");
      });

      const told = (h: ReturnType<typeof harness>) => h.api.comment.mock.calls.at(-1)![2];
      const onTheBoard = { createReporter: (api: unknown, ids: StatusIds) => createReporter(api as ApiClient, ids) };

      it("the comment still says it when a later step leaves a long git status", async () => {
        const run = committing("implement", "push", "pull-request", "polish");
        const git = run.over.runner.run;
        const status = Array.from({ length: 200 }, (_, at) => `?? generated/file-${at}.ts`).join("\n");
        const runner = { run: vi.fn<Runner["run"]>(async (...args) => {
          const answer = await git(...args);
          return run.shas.length === 2 && args[1].includes("status") ? shell(status) : answer;
        }) };
        const h = harness({ ...run.over, ...onTheBoard, runner });

        await runTask(h.deps, run.task);

        for (const sentence of ["Polish left the worktree unclean", "?? generated/file-0.ts", "file-199.ts", earlier, "The worktree is kept at `/wt`"]) expect(told(h)).toContain(sentence);
      });

      it("the comment still says it when the Push step itself fails at length", async () => {
        const run = committing("implement", "push", "pull-request", "polish", "push");
        const push = vi.fn<Delivery["push"]>().mockResolvedValueOnce(undefined).mockRejectedValue(new Error(atLength));
        const h = harness({ ...run.over, ...onTheBoard, createDelivery: () => deliverySpy({ push }) });

        await runTask(h.deps, run.task);

        for (const sentence of ["Push failed: `cp-158/worker` is pushed and https://x/pull/7 is open", "Error: git push failed (exit 1):", "fatal: offline", "The worktree is kept at `/wt`"]) expect(told(h)).toContain(sentence);
      });

      const AT_LENGTH = `It starts here. ${"and goes on ".repeat(400)}It ends here.`;
      const secondStep = (outcome: RunOutcome) => (run: ReturnType<typeof committing>): Partial<PipelineDeps> => {
        const { execute } = run.over.executor;
        return { executor: { execute: vi.fn(async (options) => (run.shas.length === 0 ? execute(options) : outcome)) } };
      };
      const reviewer = (verdict: () => Promise<GateResult>) => () => ({ gateFor: gateForOnly("review", { name: "review", run: verdict }) });

      it.each<[string, (run: ReturnType<typeof committing>) => Partial<PipelineDeps>, string]>([
        ["a step fails at length", secondStep({ kind: "error", message: AT_LENGTH }), "failed: It starts here."],
        ["this machine cannot run a step, at length", secondStep({ kind: "machine_fault", message: AT_LENGTH }), "The worker stopped working on the task: It starts here."],
        ["this machine cannot run a gate, at length", reviewer(async () => ({ ok: false, reason: AT_LENGTH, machineFault: true })), "the review gate could not run: It starts here."],
        ["something unforeseen is thrown at length", reviewer(async () => Promise.reject(new Error(AT_LENGTH))), "the worker hit an unexpected error: Error: It starts here."],
      ])("the comment still says where the worktree is when %s", async (_when, over, said) => {
        const run = committing("implement", "polish", "review");
        const h = harness({ ...run.over, ...onTheBoard, ...over(run) });

        await runTask(h.deps, run.task);

        for (const sentence of [said, "It ends here.", "he worktree is kept at `/wt` on the worker host"]) expect(told(h)).toContain(sentence);
        expect(told(h)).not.toContain("[truncated");
      });

      it("the comment shows a long reason for stopping from its start, and then where the worktree is", async () => {
        const run = committing("implement", "polish", "review");
        const h = harness({ ...run.over, ...onTheBoard, ...secondStep({ kind: "result", result: { ...completed, status: "blocked", blockedReason: AT_LENGTH } })(run) });

        await runTask(h.deps, run.task);

        expect(told(h)).toMatch(/could not finish\.\n\n```question\nIt starts here\.[^`]*\n```\n\n\[truncated to 2000 characters\]\n\nAn earlier step .* the worktree is kept at `\/wt` on the worker host\.$/);
      });

      it("a long reason with no worktree to name is cut where it always was", async () => {
        const blocked: ExecutionResult = { ...completed, status: "blocked", blockedReason: AT_LENGTH };
        const h = harness({ ...onTheBoard, executor: { execute: vi.fn(async () => ({ kind: "result" as const, result: blocked })) } });
        await runTask(h.deps, task);
        expect(told(h)).toContain("[truncated to 2000 characters]");
      });

      it("no half of a token is left where what a push printed is cut", async () => {
        const token = "ghp_0123456789abcdefghijABCDEFGHIJ012345";
        for (const [before, after] of [[270, 2000], [280, 2000], [2000, 270], [2000, 285]]) {
          const error = new Error(`${"=".repeat(before)}${token}${"=".repeat(after)}`);
          const run = committing("implement", "push", "test-run");
          const push = vi.fn<Delivery["push"]>().mockRejectedValue(error);
          const gates = committing("implement", "test-run");
          const refused = harness({ ...gates.over, ...onTheBoard, createDelivery: () => deliverySpy({ push }), gateFor: refusing("test-run") });
          const failed = harness({ ...run.over, ...onTheBoard, createDelivery: () => deliverySpy({ push }) });
          await runTask(refused.deps, gates.task);
          await runTask(failed.deps, run.task);

          for (const h of [refused, failed]) {
            expect(told(h)).toContain("=…");
            expect(told(h)).not.toMatch(/ghp_|0123456789|ABCDEFGHIJ|012345/);
          }
        }
      });

      it("what follows the reason starts with the push, and goes on with the agent and then with base", async () => {
        const run = committing("implement", "push", "pull-request", "polish", "test-run");
        const push = vi.fn<Delivery["push"]>().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("offline"));
        const failing = { name: "test-run", run: vi.fn<Gate["run"]>(async () => ({ ok: false, reason: printed, suite, repairable: true })) };
        const ask = async (): Promise<BaseTestsAnswer> => ({ kind: "only-with-change", newlyRed: ["a > b"], alreadyRed: ["c > d"] });
        const h = harness({ ...run.over, createDelivery: () => deliverySpy({ push }), base, baseTests: { ask, runOnBase: vi.fn(), passed: vi.fn() }, gateFor: gateForOnly("test-run", failing) });

        await runTask(h.deps, run.task);

        expect(h.reporter.gateRejected.mock.calls[0][5]!.split("\n\n").map((part) => part.slice(0, 34))).toEqual([
          "**The branch was not pushed again**",
          "The worker did not send this back to",
          "1 of these tests fails on the base",
          "- `a > b`",
        ].map((part) => part.slice(0, 34)));
      });

      it("the comment on a red base still says it after a push that failed at length", async () => {
        const run = committing("implement", "push", "pull-request", "polish", "test-run");
        const push = vi.fn<Delivery["push"]>().mockResolvedValueOnce(undefined).mockRejectedValue(new Error(atLength));
        const red: BaseTestsAnswer = { kind: "red-on-base", remote: "r", baseSha: "base1", tests: ["a > b"], lastLines: [], sincePassed: 1, entries: [] };
        const failing = { name: "test-run", run: vi.fn<Gate["run"]>(async () => ({ ok: false, reason: printed, suite })) };
        const h = harness({
          ...run.over,
          createReporter: (api, ids) => createReporter(api as ApiClient, ids),
          createDelivery: () => deliverySpy({ push }),
          base,
          baseTests: { ask: async () => red, runOnBase: vi.fn(), passed: vi.fn() },
          gateFor: gateForOnly("test-run", failing),
        });

        await runTask(h.deps, run.task);

        const comment = h.api.comment.mock.calls.at(-1)![2];
        for (const sentence of ["fatal: offline.", earlier, "It is in the worktree at `/wt`"]) expect(comment).toContain(sentence);
      });
    });

    describe("when a push got no answer and reading the remote did not settle it", () => {
      const silent = () => vi.fn<Delivery["push"]>().mockRejectedValue(new UnansweredPushError("git push timed out after 120000ms"));

      it.each([
        ["the push step", ["implement", "push", "pull-request"], "failed"],
        ["the push of a refused commit", ["implement", "review"], "refused"],
      ])("says nothing of pushed commits after %s", async (_what, keys, outcome) => {
        const run = committing(...keys);
        const h = harness({ ...run.over, createDelivery: () => deliverySpy({ push: silent() }), gateFor: refusing("review") });

        await runTask(h.deps, run.task);

        expect(recorded(h)).toMatchObject({ outcome, pullRequests: [] });
        expect(recorded(h)).not.toHaveProperty("pushedCommits");
      });

      it.each([
        ["the push step", ["implement", "build", "push", "pull-request", "polish", "push"]],
        ["the push of a refused commit", ["implement", "build", "push", "pull-request", "polish", "review"]],
      ])("does not say which commit the pull request has after %s", async (_what, keys) => {
        const run = committing(...keys);
        const h = harness({ ...run.over, createDelivery: () => deliverySpy({ push: silent().mockResolvedValueOnce(undefined) }), gateFor: refusing("review") });

        await runTask(h.deps, run.task);

        expect(recorded(h).pullRequests).toEqual([{ url: "https://x/pull/7", commit: "", checks: [] }]);
        expect(recorded(h)).not.toHaveProperty("pushedCommits");
      });

      it.each([
        ["that was the run's first", ["implement", "push", "pull-request"], 1, []],
        ["its pull request was already open", ["implement", "push", "pull-request", "polish", "push"], 2, [{ url: "https://x/pull/7", commit: "", checks: [] }]],
      ])("still leaves a record when the run is stopped during it and %s", async (_when, keys, unansweredAt, pullRequests) => {
        const controller = new AbortController();
        const run = committing(...keys);
        const push = vi.fn<Delivery["push"]>(async () => {
          if (push.mock.calls.length < unansweredAt) return;
          controller.abort();
          throw new UnansweredPushError("git push timed out after 120000ms");
        });
        const h = harness({ ...run.over, createDelivery: () => deliverySpy({ push }), signal: controller.signal });

        await runTask(h.deps, run.task);

        expect(h.recordRun).toHaveBeenCalledTimes(1);
        expect(recorded(h)).toMatchObject({ outcome: "released", detail: "the run was stopped" });
        expect(recorded(h).pullRequests).toEqual(pullRequests);
        expect(recorded(h)).not.toHaveProperty("pushedCommits");
      });

      it("tells the person that the branch may have a refused commit, and keeps the worktree", async () => {
        const reasonWhen = async (error: Error) => {
          const run = committing("implement", "review");
          const h = harness({ ...run.over, createDelivery: () => deliverySpy({ push: vi.fn<Delivery["push"]>().mockRejectedValue(error) }), gateFor: refusing("review") });
          await runTask(h.deps, run.task);
          expect(h.workspace.destroy).not.toHaveBeenCalled();
          expect(h.reporter.gateRejected.mock.calls[0][3]).toBe("");
          return h.reporter.gateRejected.mock.calls[0][5];
        };

        const unknown = await reasonWhen(new UnansweredPushError("git push timed out after 120000ms"));
        expect(unknown).toContain("**The worker could not confirm that the branch was pushed**: Error: git push timed out after 120000ms. `cp-158/worker` may or may not have this work; it is also in the worktree at `");
        expect(unknown).not.toMatch(/was not pushed|not on the remote/);

        const failed = await reasonWhen(new Error("git push failed (exit 1)"));
        expect(failed).toContain("**The branch was not pushed**: Error: git push failed (exit 1). This work is not on the remote;");
        expect(failed).not.toContain("could not confirm");
      });
    });

    describe("when the run is stopped", () => {
      async function stopped(at: string, reason: unknown, ...keys: string[]) {
        const controller = new AbortController();
        const stop = (here: string) => { if (here === at) controller.abort(reason); };
        const run = committing(...keys);
        const edit = run.over.executor.execute;
        const git = run.over.runner.run;
        const telemetry = createTelemetry();
        const endings: TelemetryUpdate[] = [];
        telemetry.subscribe((update) => { if (isOutcome(update)) endings.push(update); });
        const h = harness({
          ...run.over,
          runner: { run: vi.fn<Runner["run"]>(async (...args) => {
            const answer = await git(...args);
            if (args[1].includes("status") && run.shas.length === 2 && answer.stdout === "") stop("tree");
            return answer;
          }) },
          executor: { execute: vi.fn<Executor["execute"]>(async (...args) => { if (edit.mock.calls.length > 0) stop("polish"); return edit(...args); }) },
          createDelivery: () => deliverySpy({
            push: vi.fn<Delivery["push"]>(async () => stop("push")),
            openPr: vi.fn<Delivery["openPr"]>(async () => { stop("pull-request"); return "https://x/pull/7"; }),
          }),
          gateFor: (entry) => ({ name: entry.key, run: vi.fn<Gate["run"]>(async () => { stop(entry.key); return { ok: entry.key !== at, reason: "killed" }; }) }),
          signal: controller.signal,
          telemetry,
        });
        await runTask(h.deps, run.task);
        return { h, endings };
      }

      const first = { commit: "sha-edit-1", checks: [passed("build")] };

      it.each([
        ["in the push step", "push", ["implement", "build", "push", "pull-request"]],
        ["in the next step", "polish", ["implement", "build", "push", "polish", "pull-request"]],
        ["in a later gate, which then has no verdict", "review", ["implement", "build", "push", "review", "pull-request"]],
        ["before the next step", "tree", ["implement", "build", "push", "polish", "pull-request"]],
        ["after the last step", "tree", ["implement", "build", "push", "polish"]],
      ])("is named in one record when that is %s", async (_when, at, keys) => {
        for (const [reason, outcome] of [[undefined, "released"], [SHUTDOWN_SIGNAL, "requeued"]] as const) {
          const { h, endings } = await stopped(at, reason, ...keys);

          expect(h.recordRun).toHaveBeenCalledTimes(1);
          expect(recorded(h)).toMatchObject({ outcome, detail: "the run was stopped", pullRequests: [], stoppedAtMerge: false });
          expect(recorded(h).pushedCommits).toEqual([first]);
          expect(endings).toEqual([{ outcome, taskKey: task.taskKey, detail: "the run was stopped" }]);
          expect(h.reporter[outcome]).toHaveBeenCalledTimes(1);
        }
      });

      it("is named under the pull request that carries it", async () => {
        const { h } = await stopped("pull-request", undefined, "implement", "build", "push", "pull-request", "merge");

        expect(recorded(h)).toMatchObject({ outcome: "released", pushedCommits: [] });
        expect(recorded(h).pullRequests).toEqual([{ url: "https://x/pull/7", ...first }]);
      });

      // BP-1278
      it.each([
        ["in the next step", "polish", ["implement", "build", "push", "polish", "pull-request"]],
        ["in a later gate", "review", ["implement", "build", "push", "review", "pull-request"]],
      ])("is named in the one record of a run a person stopped %s", async (_when, at, keys) => {
        const { h, endings } = await stopped(at, new StoppedByPerson("Ann"), ...keys);

        expect(h.recordRun).toHaveBeenCalledTimes(1);
        expect(recorded(h)).toMatchObject({ outcome: "stopped", pullRequests: [], pushedCommits: [first] });
        expect(endings).toEqual([{ outcome: "stopped", taskKey: task.taskKey, detail: "stopped by Ann" }]);
        expect(h.reporter.released).not.toHaveBeenCalled();
      });

      it("claims neither a branch nor its absence when a person stopped it and the push got no answer", async () => {
        const controller = new AbortController();
        const run = committing("implement", "build");
        const push = vi.fn<Delivery["push"]>().mockRejectedValue(new UnansweredPushError("git push timed out after 120000ms"));
        const h = harness({
          ...run.over,
          createDelivery: () => deliverySpy({ push }),
          gateFor: (entry) => ({ name: entry.key, run: async () => { controller.abort(new StoppedByPerson("Ann")); return { ok: false, reason: "killed" }; } }),
          signal: controller.signal,
        });

        await runTask(h.deps, run.task);

        expect(h.reporter.stopped.mock.calls[0][2]).toContain("The worker could not confirm that what it had committed was pushed, so `cp-158/worker` may or may not have it");
        expect(h.workspace.destroy).not.toHaveBeenCalled();
        expect(recorded(h)).not.toHaveProperty("pushedCommits");
      });

      it("does not say the merge failed when a stop kept it from being sent", async () => {
        const controller = new AbortController();
        const run = committing("implement", "push", "pull-request", "merge");
        const merge = vi.fn<Delivery["merge"]>(async () => { controller.abort(new StoppedByPerson("Ann")); throw new Error(STOPPED_BEFORE_MERGE); });
        const h = harness({ ...run.over, createDelivery: () => deliverySpy({ merge }), signal: controller.signal });

        await runTask(h.deps, run.task);

        expect(recorded(h)).toMatchObject({ outcome: "stopped", stoppedAtMerge: false });
      });

      it("leaves no record of a run that had pushed nothing", async () => {
        const { h, endings } = await stopped("build", undefined, "implement", "build", "push");

        expect(h.recordRun).not.toHaveBeenCalled();
        expect(h.reporter.released).toHaveBeenCalledTimes(1);
        expect(endings).toEqual([{ outcome: "released", taskKey: task.taskKey, detail: "the run was stopped" }]);
      });
    });

    it.each([
      ["beside the question", ["implement", "build", "push", "polish"], (commit: object) => ({ pullRequests: [], pushedCommits: [commit] })],
      ["under its pull request", ["implement", "build", "push", "pull-request", "polish"], (commit: object) => ({ pullRequests: [{ url: "https://x/pull/7", ...commit }], pushedCommits: [] })],
    ])("is named %s when a later step asks one", async (_where, keys, reached) => {
      const run = committing(...keys);
      const edit = run.over.executor.execute;
      const execute = vi.fn<Executor["execute"]>(async (options) => {
        await edit(options);
        const asks = edit.mock.calls.length > 1;
        return { kind: "result", result: asks ? { ...completed, status: "needs_answer", question: { text: "Which database?" } } : completed };
      });
      const h = harness({ ...run.over, executor: { execute } });

      await runTask(h.deps, run.task);

      expect(h.reporter.asked).toHaveBeenCalledTimes(1);
      expect(h.recordRun).toHaveBeenCalledTimes(1);
      expect(recorded(h)).toMatchObject({ outcome: "blocked", detail: expect.stringContaining("Which database?"), stoppedAtMerge: false });
      expect(recorded(h)).toMatchObject(reached({ commit: "sha-edit-1", checks: [passed("build")] }));
    });

    it.each([
      ["the refused commit was withheld", ["implement", "protected-paths"], "protected-paths", undefined],
      ["the push failed", ["implement", "review"], "review", new Error("git push failed (exit 1)")],
      ["the run's own pull request carries it", ["implement", "push", "pull-request", "review"], "review", undefined],
    ])("is none when %s", async (_why, keys, gate, error) => {
      const run = committing(...keys);
      const delivery = deliverySpy(error ? { push: vi.fn<Delivery["push"]>().mockRejectedValue(error) } : {});
      const h = harness({ ...run.over, createDelivery: () => delivery, gateFor: refusing(gate) });

      await runTask(h.deps, run.task);

      expect(recorded(h)).toMatchObject({ outcome: "refused", pushedCommits: [] });
    });
  });

  it("lists no gate that refused", async () => {
    const h = harness({ gateFor: gateForOnly("review", rejectingGate("review", "no")) });

    await runTask(h.deps, task);

    expect(h.delivery.openPr).not.toHaveBeenCalled();
  });
});
