import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ApiClient, DecisionSettlement } from "./api.js";
import { createBaseTests } from "./base-tests.js";
import { createMarkerStore, openDecision, settleDecisions, sha256 } from "./decisions.js";
import { createDelivery } from "./delivery.js";
import { collectDiff } from "./diff.js";
import { createRunner, Runner } from "./exec.js";
import { Executor } from "./executor.js";
import { PipelineDeps, RunDisposition, runTask } from "./pipeline.js";
import { runTaskInRepositories } from "./pipeline-several.js";
import { markOf } from "./picture-leak.js";
import { STOPPED_WITH_A_PLAN } from "./plan.js";
import { createPushedCommits } from "./pushed-commits.js";
import { createReporter, Reporter } from "./reporter.js";
import { StoppedByPerson } from "./run-stops.js";
import { createKeptWorks, KeptWorks } from "./kept-work.js";
import { handOverSkills, Skill } from "./skills.js";
import { ClaimedTask, DiffStats, SnapshotEntry } from "./types.js";
import { BaseAccess, createWorkspace, Workspace } from "./workspace.js";
import { workerConfig } from "./__fixtures__/config.js";
import { serveRepositories } from "./__fixtures__/git-daemon.js";
import { claimedTask } from "./__fixtures__/task.js";
import { installedToolPath } from "./__fixtures__/tool-paths.js";

const gitPath = installedToolPath("git");
const BRANCH = "bp-1/worker";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "Jan", GIT_AUTHOR_EMAIL: "jan@example.com", GIT_COMMITTER_NAME: "Jan", GIT_COMMITTER_EMAIL: "jan@example.com" },
  }).trim();
}

const IMPLEMENT: SnapshotEntry = { key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit" };
const PLAN: SnapshotEntry = { ...IMPLEMENT, key: "plan", name: "Plan", capability: "plan" };
const POLISH: SnapshotEntry = { ...IMPLEMENT, key: "polish", name: "Polish" };
const TESTS: SnapshotEntry = { key: "test-run", kind: "gate", name: "Tests", gateKind: "test-run" };
const BUILD: SnapshotEntry = { key: "build", kind: "gate", name: "Builds", gateKind: "build" };
const SIZE: SnapshotEntry = { key: "diff-size", kind: "gate", name: "Size", gateKind: "diff-size" };
const PUSH: SnapshotEntry = { key: "push", kind: "step", name: "Push", deterministic: true };
const MERGE: SnapshotEntry = { key: "merge", kind: "step", name: "Merge", deterministic: true };
const PR: SnapshotEntry = { key: "pull-request", kind: "step", name: "Pull request", deterministic: true };

const COLUMNS = [
  { id: "todo", role: "approved" },
  { id: "in_progress", role: "active" },
  { id: "in_review", role: "review" },
  { id: "done", role: "done" },
];

/** BP-1293. Real clones, worktrees, commits and pushes; only the agent, `gh` and the board are stood in for. */
describe.each(["one repository", "several repositories"] as const)("a run that continues from a commit, in %s", (pipeline) => {
  const names = pipeline === "one repository" ? ["api"] : ["api", "web"];
  let dir: string;
  let served: Awaited<ReturnType<typeof serveRepositories>>;
  let gh: string;

  const clone = (name = "api") => join(dir, name);
  const origin = (name = "api") => join(dir, `${name}.git`);
  const person = (name = "api") => join(dir, `${name}-person`);
  const remoteBranches = (name = "api") => git(origin(name), "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
  const remoteHead = (branch = BRANCH, name = "api") => git(origin(name), "for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`);
  const subjects = (range: string, name = "api") => git(origin(name), "log", "--format=%s", "--reverse", range).split("\n").filter(Boolean);
  const mainOf = (name = "api") => remoteHead("main", name);

  function commit(cwd: string, file: string, text: string): string {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
    git(cwd, "add", "--all");
    git(cwd, "commit", "--quiet", "-m", `${file} by Jan`);
    return git(cwd, "rev-parse", "HEAD");
  }
  function personPushes(file: string, text: string, branch = BRANCH, name = "api"): string {
    git(person(name), "fetch", "--quiet", "origin");
    const exists = remoteBranches(name).includes(branch);
    git(person(name), "checkout", "--quiet", "-B", branch, exists ? `origin/${branch}` : "origin/main");
    const made = commit(person(name), file, text);
    git(person(name), "push", "--quiet", "origin", branch);
    return made;
  }

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bp1293-run-")));
    for (const name of names) {
      execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin(name)]);
      execFileSync("git", ["init", "--quiet", "-b", "main", person(name)]);
      commit(person(name), "a.txt", "base\n");
      git(person(name), "push", "--quiet", origin(name), "main");
    }
    served = await serveRepositories(dir, "api.git");
    for (const name of names) {
      git(person(name), "remote", "add", "origin", served.url(`${name}.git`));
      execFileSync("git", ["clone", "--quiet", served.url(`${name}.git`), clone(name)], { stdio: "pipe" });
    }
    gh = join(dir, "gh");
    writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' "$@" >> "${join(dir, "gh.log")}"\n[ "$2" = view ] && echo '{"body":"Changed it."}' || echo https://github.com/acme/api/pull/7\n`);
    chmodSync(gh, 0o755);
  });
  afterEach(() => {
    served.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  function workspaceOf(name: string, onBaseFetch?: () => void): Workspace & BaseAccess {
    const real = createRunner();
    return createWorkspace(
      workerConfig({ repoPath: clone(name), worktreeRoot: join(dir, "worktrees"), baseBranch: "main" }),
      {
        run: (command, args, options) => {
          if (!onBaseFetch || !args.includes("fetch")) return real.run(command, args, options);
          onBaseFetch();
          return Promise.resolve({ code: 143, stdout: "", stderr: "stopped", timedOut: false });
        },
      },
      gitPath,
      () => ({}),
      served.url(`${name}.git`),
      { name: "worker", email: "worker@example.com" },
      undefined,
      undefined,
      record(name),
    );
  }
  const state = () => join(dir, "pushed-commits.json");
  const record = (name: string) =>
    createPushedCommits(
      { read: () => (existsSync(state()) ? readFileSync(state(), "utf8") : ""), write: (text) => writeFileSync(state(), text) },
      () => {},
    )(`acme/${name}`);

  async function run(
    over: { startFrom?: string; startBranch?: string; writes?: Record<string, string>; sequence?: SnapshotEntry[]; gateSays?: string; repairable?: boolean; onStep?: (path: string, all: string[]) => void; into?: number; openDecision?: PipelineDeps["openDecision"]; picture?: string; asksAtStep?: number; signal?: AbortSignal; onTests?: (run: number) => void; plan?: ClaimedTask["plan"]; refuses?: string; keptWorks?: KeptWorks; task?: Partial<ClaimedTask>; now?: () => number; checks?: (entry: SnapshotEntry) => void; testsPass?: boolean; blocksAtStep?: number; commands?: Parameters<typeof workerConfig>[0]; chosen?: Skill[]; onBaseFetch?: () => void } = {},
  ) {
    const reporter = {
      blocked: vi.fn<Reporter["blocked"]>(async () => {}),
      asked: vi.fn<Reporter["asked"]>(async () => {}),
      gateRejected: vi.fn<Reporter["gateRejected"]>(async () => {}),
      released: vi.fn<Reporter["released"]>(async () => {}),
      requeued: vi.fn<Reporter["requeued"]>(async () => {}),
      merged: vi.fn<Reporter["merged"]>(async () => {}),
      delivered: vi.fn<Reporter["delivered"]>(async () => {}),
      failed: vi.fn<Reporter["failed"]>(async () => {}),
      settingsFault: vi.fn<Reporter["settingsFault"]>(async () => {}),
      startUnavailable: vi.fn<Reporter["startUnavailable"]>(async () => {}),
      unchanged: vi.fn<Reporter["unchanged"]>(async () => {}),
      redOnBase: vi.fn<Reporter["redOnBase"]>(async () => {}),
      stopped: vi.fn<Reporter["stopped"]>(async () => {}),
      noted: vi.fn<Reporter["noted"]>(async () => {}),
    };
    const pushes: string[][] = [];
    const real = createRunner();
    const runner: Runner = {
      run: (command, args, options) => {
        if (args.includes("push")) pushes.push(args);
        return real.run(command, args, options);
      },
    };
    const judged: DiffStats[] = [];
    const tested: string[][] = [];
    const briefs: { prompt: string; goesOnFrom?: string[]; files: string[] }[] = [];
    const recordRun = vi.fn<NonNullable<PipelineDeps["recordRun"]>>();
    const ran: string[] = [];
    const skillsGiven: string[][] = [];
    let steps = 0;
    const executor: Executor = {
      execute: async ({ worktreePath, repositories, onPictures, onSkills, brief, skills }) => {
        briefs.push({ prompt: brief.prompt, goesOnFrom: brief.goesOnFrom, files: readdirSync(worktreePath).filter((file) => file !== ".git").sort() });
        const handed = handOverSkills(skills ?? []);
        handed.cleanup();
        onSkills?.(handed.given);
        skillsGiven.push((skills ?? []).map(({ name, files }) => `${name}: ${files[0].content}`));
        if (over.picture) onPictures?.([{ fileId: "6a9d0f0b5d781bded2cb9901", from: "description", path: "/tmp/p/picture-1.png", mark: markOf(Buffer.from(over.picture)) }]);
        ran.push(brief.capability);
        if (brief.capability === "plan") {
          over.onStep?.(worktreePath, repositories?.map((each) => each.path) ?? [worktreePath]);
          return { kind: "result", result: { status: "completed", summary: "", filesChanged: [], testsAdded: [], blockedReason: "", plan: "1. Change agent.txt" } };
        }
        const path = repositories?.[over.into ?? 0].path ?? worktreePath;
        for (const [file, text] of Object.entries(over.writes ?? { "agent.txt": "by the agent\n" })) {
          mkdirSync(dirname(join(path, file)), { recursive: true });
          writeFileSync(join(path, file), text);
        }
        over.onStep?.(path, repositories?.map((each) => each.path) ?? [worktreePath]);
        steps += 1;
        if (steps === over.blocksAtStep) {
          return { kind: "result", result: { status: "blocked", summary: "", filesChanged: [], testsAdded: [], blockedReason: "no licence for it" } };
        }
        if (steps === over.asksAtStep) {
          return { kind: "result", result: { status: "needs_answer", summary: "", filesChanged: [], testsAdded: [], blockedReason: "", question: { text: "Which database?" } } };
        }
        return { kind: "result", result: { status: "completed", summary: "Changed it.", filesChanged: [], testsAdded: [], blockedReason: "" } };
      },
    };
    const config = workerConfig({ repoPath: clone(), worktreeRoot: join(dir, "worktrees"), stateDir: join(dir, "state"), baseBranch: "main", ...over.commands });
    const shared = {
      config,
      api: {
        comment: vi.fn(async () => {}),
        release: vi.fn(async () => {}),
        statusIds: async () => ({ approved: "todo", review: "in_review", done: "done" }),
      } as unknown as ApiClient,
      boardColumns: async () => COLUMNS,
      createReporter: () => reporter,
      executor,
      collectDiff: (used: Runner, path: string, baseSha: string) => collectDiff(used, gitPath, path, baseSha),
      gateFor: ((entry) => ({
        name: entry.name,
        run: async ({ diff, worktreePath }) => {
          judged.push(diff);
          over.checks?.(entry);
          if (entry.gateKind === "test-run") {
            tested.push(readdirSync(worktreePath).filter((file) => file !== ".git"));
            over.onTests?.(tested.length);
            if (over.testsPass) return { ok: true, reason: "" };
            return { ok: false, reason: "a test failed", suite: { code: 1, tests: ["a test"], lines: new Map(), fingerprint: "", lastLines: [] } };
          }
          if (entry.key === over.refuses) return { ok: false, reason: "it does not build" };
          return { ok: over.gateSays === undefined, reason: over.gateSays ?? "", repairable: over.repairable };
        },
      })) as PipelineDeps["gateFor"],
      runner,
      gitPath,
      recordRun,
      baseTests: createBaseTests(),
      signal: over.signal,
      now: over.now,
    };
    const base = claimedTask({ projectId: "p1", taskKey: "BP-1", taskNumber: 1, plan: over.plan ?? null });
    const task: ClaimedTask = { ...base, ...over.task, agent: { ...base.agent, sequence: over.sequence ?? [IMPLEMENT, SIZE, PUSH, PR], skills: over.chosen } };
    const delivery = (name: string) => (used: Runner) => createDelivery(used, gitPath, gh, "main", undefined, record(name));

    let disposition: RunDisposition;
    if (pipeline === "one repository") {
      const workspace = workspaceOf("api", over.onBaseFetch);
      disposition = await runTask(
        { ...shared, workspace, base: workspace, startFrom: over.startFrom, startBranch: over.startBranch, keptWorks: over.keptWorks, openDecision: over.openDecision, createDelivery: delivery("api"), quarantineProject: () => {} },
        task,
      );
    } else {
      disposition = await runTaskInRepositories(
        {
          ...shared,
          quarantineCheckout: () => {},
          repositories: names.map((name) => {
            const workspace = workspaceOf(name, over.onBaseFetch);
            return {
              id: name,
              name,
              remote: served.url(`${name}.git`),
              config: workerConfig({ repoPath: clone(name), worktreeRoot: join(dir, "worktrees"), baseBranch: "main" }),
              workspace,
              base: workspace,
              startFrom: name === "api" ? over.startFrom : undefined,
              startBranch: over.startBranch,
              createDelivery: delivery(name),
            };
          }),
        },
        task,
      );
    }
    const refused = reporter.gateRejected.mock.calls[0];
    const failure = reporter.failed.mock.calls[0]?.[1] ?? reporter.startUnavailable.mock.calls[0]?.[1] ?? [refused?.[6], refused?.[2], refused?.[5]].filter(Boolean).join("\n\n");
    return { disposition, reporter, pushes, ran, skillsGiven, judged, tested, briefs, failure, record: recordRun.mock.calls[0]?.[1], notes: reporter.noted.mock.calls.map((call) => call[1]), pr: existsSync(join(dir, "gh.log")) ? readFileSync(join(dir, "gh.log"), "utf8") : "" };
  }
  /** The protected-files gate refuses the run's change, a person accepts it, and the worker's next pass settles it. */
  async function acceptedLater(over: Parameters<typeof run>[0], meanwhile = () => {}): Promise<DecisionSettlement[]> {
    const markers = createMarkerStore(join(dir, "state"));
    let patch = "";
    await run({
      ...over,
      sequence: [IMPLEMENT, { key: "protected-paths", kind: "gate", name: "Protected files", gateKind: "protected-paths" }, PUSH, PR],
      gateSays: "it edits package.json",
      openDecision: async (input) => {
        patch = input.diff.patch;
        await openDecision({ markers, api: { createDecision: async () => {} }, scrub: (text) => text }, { ...input, baseBranch: "main" });
      },
    });
    meanwhile();
    const { taskId, projectId, taskKey, commit, worktreeRoot } = markers.list()[0];
    const settled: DecisionSettlement[] = [];
    const runner = createRunner();
    await settleDecisions(
      {
        markers,
        contextFor: async () => ({
          worktreeRoot,
          destroyWorktree: async () => {},
          delivery: createDelivery(runner, gitPath, gh, "main", undefined, record("api")),
          runner,
          gitPath,
          collectDiff: (used, path, base) => collectDiff(used, gitPath, path, base),
        }),
        settle: async (each) => Boolean(settled.push(each)),
        note: () => {},
        log: () => {},
      },
      [{ taskId, projectId, taskKey, commit, patchSha256: sha256(patch), state: "accepted", title: "t" }],
      Date.now(),
    );
    return settled;
  }
  const forces = (pushes: string[][]) => pushes.flat().filter((arg) => arg.startsWith("--force") || arg === "-f" || arg.startsWith("+"));

  it("keeps a person's commit and adds its own, judges both, and pushes without force", async () => {
    const start = personPushes("theirs.txt", "theirs\n");
    personPushes("main.txt", "main moved on\n", "main");

    const done = await run({ startFrom: start });

    expect(done.reporter.delivered).toHaveBeenCalledOnce();
    expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(start);
    expect(done.judged[0].changedFiles.sort()).toEqual(["agent.txt", "theirs.txt"]);
    expect(done.pushes).toHaveLength(1);
    expect(forces(done.pushes)).toEqual([]);
    expect(done.pr).toContain(`This run continued from \`${start.slice(0, 10)}\``);
  });

  it("gives the plan, the step and its repairs the skills of the base commit, not those of the commits it continues", async () => {
    personPushes(".claude/skills/deploy/SKILL.md", "as base has it", "main");
    const start = personPushes(".claude/skills/deploy/SKILL.md", "as the branch has it");

    const done = await run({ startFrom: start, sequence: [PLAN, IMPLEMENT, SIZE], gateSays: "too big", repairable: true, plan: { basis: "a".repeat(64), approved: null, previous: null } });
    expect(done.ran).toEqual(["plan"]);
    expect(done.skillsGiven).toEqual([["deploy: as base has it"]]);

    const repaired = await run({ startFrom: start, sequence: [IMPLEMENT, SIZE], gateSays: "too big", repairable: true });
    expect(repaired.record?.repairs).toBeGreaterThan(0);
    expect(repaired.skillsGiven).toEqual(repaired.ran.map(() => ["deploy: as base has it"]));
  });

  it("gives every step the skills chosen for the agent beside the repository's, and records each with its source and version", async () => {
    personPushes(".claude/skills/deploy/SKILL.md", "the repository's", "main");
    const origin = { kind: "manual", address: "", commit: "" };
    const chosen = [{ name: "deploy", description: "How", from: "skill library/deploy", chosen: true, origin, revision: 4, files: [{ path: "SKILL.md", content: Buffer.from("the library's") }] }];

    const done = await run({ sequence: [IMPLEMENT, POLISH, SIZE], chosen });

    expect(done.skillsGiven).toEqual(Array.from({ length: 2 }, () => ["deploy: the library's", "deploy: the repository's"]));
    expect(done.record?.skills).toEqual([
      { name: "deploy", source: origin, revision: 4 },
      { name: "deploy", source: { kind: "repository", address: served.url("api.git"), path: ".claude/skills/deploy", commit: mainOf() } },
    ]);
    const { record: withoutAStep } = await run({ sequence: [SIZE], chosen });
    expect(withoutAStep).toBeDefined();
    expect(withoutAStep?.skills).toBeUndefined();
  });

  it("pushes on top of a person's change of a workflow, and does not merge it", async () => {
    const start = personPushes(".github/workflows/ci.yml", "on: push\n");

    const done = await run({ startFrom: start, sequence: [IMPLEMENT, PUSH, PR, MERGE] });

    expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(start);
    expect(done.pr).not.toMatch(/^merge$/m);
    expect(done.failure).toMatch(/refusing to merge: .*the change edits CI workflows or actions/);
  });

  it("names a file of the commits it continued that the base branch changed since they left it", async () => {
    const before = mainOf();
    const start = personPushes("theirs.txt", "theirs\n");
    personPushes("theirs.txt", "another\n", "main");

    const done = await run({ startFrom: start });

    expect(done.pr).toContain(`\`main\` moved from \`${before.slice(0, 10)}\` to \`${mainOf().slice(0, 10)}\``);
    expect(done.pr).toContain("- `theirs.txt`");
    expect(done.notes).toEqual([]);
  });

  // One run, and then one that must not differ from it in anything but the content
  it("leaves a run from base as it was: one commit on base, leased, judged from base", async () => {
    personPushes("main.txt", "main moved on\n", "main");

    const first = await run();
    const firstHead = remoteHead();
    const second = await run({ writes: { "agent.txt": "again\n" } });

    expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(mainOf());
    expect(subjects(`main..${BRANCH}`)).toHaveLength(1);
    expect(remoteHead()).not.toBe(firstHead);
    expect(first.judged[0].changedFiles).toEqual(["agent.txt"]);
    expect(forces(first.pushes)).toEqual([`--force-with-lease=refs/heads/${BRANCH}:`]);
    expect(forces(second.pushes)).toEqual([`--force-with-lease=refs/heads/${BRANCH}:${firstHead}`]);
    expect(second.pr).not.toContain("continued from");
    expect([...first.notes, ...second.notes]).toEqual([]);
    expect(remoteBranches()).toEqual([BRANCH, "main"]);
  });

  it("does not let a later run from base drop the person's commit it continued from", async () => {
    const start = personPushes("theirs.txt", "theirs\n");
    await run({ startFrom: start });
    const continued = remoteHead();

    const rerun = await run();

    expect(remoteHead()).toBe(continued);
    expect(git(origin(), "merge-base", "--is-ancestor", start, BRANCH)).toBe("");
    expect(rerun.failure).toContain(`${BRANCH}-2`);
    expect(subjects(`main..${BRANCH}-2`)).toHaveLength(1);
  });

  it("does not let it after a chain of continued runs either", async () => {
    const start = personPushes("theirs.txt", "theirs\n");
    await run({ startFrom: start });
    await run({ startFrom: remoteHead(), writes: { "more.txt": "more\n" } });
    const continued = remoteHead();
    expect(subjects(`main..${BRANCH}`)).toHaveLength(3);

    await run();

    expect(remoteHead()).toBe(continued);
  });

  it("lets a later run from base replace a chain that is the worker's own from the base up", async () => {
    await run();
    await run({ startFrom: remoteHead(), writes: { "more.txt": "more\n" } });
    expect(subjects(`main..${BRANCH}`)).toHaveLength(2);

    const rerun = await run();

    expect(rerun.failure).toBe("");
    expect(subjects(`main..${BRANCH}`)).toHaveLength(1);
    expect(remoteBranches()).toEqual([BRANCH, "main"]);
  });

  it("pushes to another branch, without force, when somebody rewrote the branch meanwhile", async () => {
    const start = personPushes("theirs.txt", "theirs\n");
    git(person(), "commit", "--quiet", "--amend", "-m", "reworded");
    git(person(), "push", "--quiet", "--force", "origin", BRANCH);
    const reworded = remoteHead();

    const done = await run({ startFrom: start });

    expect(remoteHead()).toBe(reworded);
    expect(git(origin(), "rev-parse", `${BRANCH}-2~1`)).toBe(start);
    expect(forces(done.pushes)).toEqual([]);
    expect(done.failure).toContain("holds commits that are not under what this run continued from");
    expect(done.failure).toContain("by Jan");
  });

  // Its own commit too: a continued run has no right to replace anything
  function personRewrites(): string {
    git(person(), "commit", "--quiet", "--amend", "-m", "without the secret");
    git(person(), "push", "--quiet", "--force", "origin", BRANCH);
    return remoteHead();
  }

  it("does not bring back a commit a person took off the branch meanwhile, when it added none there", async () => {
    const start = personPushes("theirs.txt", "a secret\n");
    const rewritten = personRewrites();

    const done = await run({ startFrom: start, into: 1, ...(pipeline === "one repository" ? { writes: {} } : {}) });

    expect(remoteHead()).toBe(rewritten);
    expect(remoteBranches()).toEqual([BRANCH, "main"]);
    if (pipeline === "one repository") {
      expect(done.failure).toContain(`the agent changed nothing: this run added nothing to \`${start.slice(0, 10)}\`, and \`${BRANCH}\` on the remote is at \`${rewritten.slice(0, 10)}\``);
      expect(done.pushes).toEqual([]);
    } else {
      expect(done.reporter.delivered).toHaveBeenCalledOnce();
      expect(subjects(`main..${BRANCH}`, "web")).toHaveLength(1);
      expect(remoteBranches("web")).toEqual([BRANCH, "main"]);
      expect(done.pr.match(/^create$/gm)).toHaveLength(1);
      expect(done.notes).toEqual([expect.stringMatching(/^api is left out: this run added nothing to `[0-9a-f]{10}`, and .*by Jan, so it was left as it is\.$/)]);
    }
  });

  it("does not bring it back either when a gate refused the change", async () => {
    const start = personPushes("theirs.txt", "a secret\n");
    const rewritten = personRewrites();

    const done = await run({ startFrom: start, writes: {}, gateSays: "too big" });

    expect(remoteHead()).toBe(rewritten);
    expect(remoteBranches()).toEqual([BRANCH, "main"]);
    expect(done.failure).toContain("too big");
  });

  it.runIf(pipeline === "several repositories")("does not bring it back with a repair that was taken back, and pushes what was refused beside it", async () => {
    const start = personPushes("theirs.txt", "a secret\n");
    const rewritten = personRewrites();
    let steps = 0;

    const done = await run({
      startFrom: start,
      into: 1,
      gateSays: "too big",
      repairable: true,
      onStep: (_path, [api]) => { if ((steps += 1) === 2) writeFileSync(join(api, "repair.txt"), "by the repair\n"); },
    });

    expect(steps).toBe(2);
    expect(remoteHead()).toBe(rewritten);
    expect(remoteBranches()).toEqual([BRANCH, "main"]);
    expect(subjects(`main..${BRANCH}`, "web")).toHaveLength(1);
    expect(done.failure).toContain("and the same check then failed in the same way. The work is kept as it was when this was refused.");
    expect(done.failure).toMatch(/The work is pushed to `bp-1\/worker` in web, for inspection\. api is left out: this run added nothing to `.{10}`, and .*by Jan/);
  });

  it("ends a run that added nothing anywhere once the branch moved off what it continued from", async () => {
    const start = personPushes("theirs.txt", "a secret\n");
    personRewrites();

    const done = await run({ startFrom: start, writes: {} });

    expect(done.failure).toContain("the agent changed nothing");
    expect(done.failure).toContain("by Jan, so it was left as it is");
    expect(done.notes).toEqual([]);
    expect(done.pushes).toEqual([]);
  });

  function replacedBySomebody(): string {
    git(person(), "fetch", "--quiet", "origin");
    git(person(), "checkout", "--quiet", "-B", BRANCH, "origin/main");
    commit(person(), "other.txt", "something else\n");
    git(person(), "push", "--quiet", "--force", "origin", BRANCH);
    return remoteHead();
  }

  // BP-1278. What the run continued from and added nothing to, once the branch holds something else
  describe("when the branch is somebody else's by the push", () => {
    const addsNothing = () => ({ into: 1, ...(pipeline === "one repository" ? { writes: {} } : {}) });
    const noBranchBeside = () => expect(remoteBranches()).toEqual([BRANCH, "main"]);
    async function workersOwn(): Promise<string> {
      await run({ sequence: [IMPLEMENT] });
      expect(remoteHead()).toBe("");
      return git(clone(), "rev-parse", BRANCH);
    }
    function commitInClone(from: string, file: string): string {
      git(clone(), "checkout", "--quiet", from);
      const made = commit(clone(), file, "by Jan\n");
      git(clone(), "checkout", "--quiet", "main");
      git(clone(), "branch", "--force", BRANCH, made);
      return made;
    }

    it("pushes the worker's own commit aside when it was never pushed, and names where it is", async () => {
      const made = await workersOwn();
      const theirs = replacedBySomebody();

      const done = await run({ startFrom: made, ...addsNothing() });

      expect(remoteHead()).toBe(theirs);
      expect(remoteHead(`${BRANCH}-2`)).toBe(made);
      expect(done.failure).toContain(`\`${BRANCH}-2\``);
      await run({ sequence: [IMPLEMENT], writes: { "fresh.txt": "from base\n" } });
      expect(remoteHead(`${BRANCH}-2`)).toBe(made);
    });

    it("keeps it in the clone when a person's unpushed commit is on top of it", async () => {
      const top = commitInClone(await workersOwn(), "on-top.txt");
      replacedBySomebody();

      const done = await run({ startFrom: top, ...addsNothing() });

      noBranchBeside();
      const kept = `bp-1/kept-${top.slice(0, 10)}`;
      expect(git(clone(), "rev-parse", kept)).toBe(top);
      expect(done.failure).toContain(`\`${kept}\``);
    });

    it("leaves out the worker's own commit that somebody took off the branch", async () => {
      await run();
      const made = remoteHead();
      const theirs = replacedBySomebody();

      const done = await run({ startFrom: made, ...addsNothing() });

      expect(remoteHead()).toBe(theirs);
      noBranchBeside();
      expect([done.failure, ...done.notes].join()).toContain(`this run added nothing to \`${made.slice(0, 10)}\``);
    });

    it("leaves out the worker's own commit that an earlier run had pushed aside", async () => {
      const made = await workersOwn();
      replacedBySomebody();
      await run({ startFrom: made, writes: {} });
      git(origin(), "update-ref", "-d", `refs/heads/${BRANCH}-2`);

      const done = await run({ startFrom: made, ...addsNothing() });

      noBranchBeside();
      expect([done.failure, ...done.notes].join()).toContain("added nothing to");
    });

    it("leaves out a person's commit that was never pushed, and the next run from base keeps it", async () => {
      const theirs = commitInClone("main", "local.txt");
      replacedBySomebody();

      const done = await run({ startFrom: theirs, ...addsNothing() });

      noBranchBeside();
      expect([done.failure, ...done.notes].join()).toContain(`\`${theirs.slice(0, 10)}\``);
      await run({ sequence: [IMPLEMENT] });
      expect(git(clone(), "rev-parse", `bp-1/kept-${theirs.slice(0, 10)}`)).toBe(theirs);
    });

    it("refuses the push, and merges nothing, when this run had already opened a pull request there", async () => {
      const made = await workersOwn();
      let theirs = "";
      let steps = 0;

      const done = await run({
        startFrom: made,
        ...addsNothing(),
        sequence: [IMPLEMENT, PUSH, PR, POLISH, PUSH, MERGE],
        onStep: (path) => {
          if (++steps < 2) return;
          if (pipeline === "several repositories") writeFileSync(join(path, "more.txt"), "more\n");
          theirs = replacedBySomebody();
        },
      });

      expect(done.pr).toContain("create");
      expect(done.pr).not.toMatch(/^merge$/m);
      expect(remoteHead()).toBe(theirs);
      noBranchBeside();
      expect(done.failure).toContain(`this run added nothing to \`${made.slice(0, 10)}\``);
      expect(done.reporter.delivered).not.toHaveBeenCalled();
      if (pipeline === "several repositories") expect(remoteBranches("web")).toEqual([BRANCH, `${BRANCH}-2`, "main"]);
    });

    it("names the commit, wherever it is, when a gate refused the change", async () => {
      const made = await workersOwn();
      replacedBySomebody();
      const refused = { writes: {}, gateSays: "too big" };

      const own = await run({ startFrom: made, ...refused });
      expect(remoteHead(`${BRANCH}-2`)).toBe(made);
      expect([own.failure, ...own.notes].join()).toContain(`\`${BRANCH}-2\``);
      expect(own.failure).not.toContain("nothing to push");

      const again = await run({ startFrom: made, ...refused });
      expect(again.failure).toMatch(/nothing to push|Nothing was pushed/);
      expect(again.failure).toContain(`this run added nothing to \`${made.slice(0, 10)}\`, and`);
    });
  });

  // BP-1335
  describe("when a person's commit under it is not on the branch by the push", () => {
    let own: string;
    let theirs: string;
    const LINES = Array.from({ length: 9 }, (_, index) => `line ${index + 1}\n`).join("");
    beforeEach(async () => {
      personPushes("list.txt", LINES, "main");
      await run();
      own = remoteHead();
      theirs = personPushes("list.txt", LINES.replace("line 1", "a secret"));
    });
    const takenOff = () => void git(origin(), "update-ref", `refs/heads/${BRANCH}`, own);
    const branchDeleted = () => void git(origin(), "update-ref", "-d", `refs/heads/${BRANCH}`);
    const changes = { writes: { "more.txt": "more\n" } };
    const told = (done: Awaited<ReturnType<typeof run>>) => [done.failure, ...done.notes].join("\n");
    const keptBranches = (name = "api") => git(clone(name), "for-each-ref", "--format=%(refname:short)", "refs/heads/bp-1/kept-*").split("\n").filter(Boolean);

    function expectKeptHere(done: Awaited<ReturnType<typeof run>>, on = own, named = theirs): void {
      expect(remoteHead()).toBe(on);
      expect(remoteBranches()).toEqual(on ? [BRANCH, "main"] : ["main"]);
      expect(git(origin(), "for-each-ref", "--contains", theirs)).toBe("");
      const [kept] = keptBranches();
      expect(git(clone(), "rev-parse", `${kept}~1`)).toBe(theirs);
      expect(git(clone(), "show", `${kept}:more.txt`)).toBe("more");
      expect(told(done)).toContain(`\`${kept}\``);
      expect(told(done)).toContain(`\`${named.slice(0, 10)}\` by Jan, which is not on \`${BRANCH}\` now`);
      expect(told(done)).toContain(`To go on from it, push what you want of it to \`${BRANCH}\``);
      expect(told(done).match(/it stands on/g)).toHaveLength(1);
      expect(told(done)).not.toContain("exists only in the worktree");
      expect(done.reporter.delivered).not.toHaveBeenCalled();
      expect(done.pr).not.toContain("--head");
    }

    it.each([
      ["was taken off it", takenOff, () => own],
      ["went with the whole branch", branchDeleted, () => ""],
    ])("keeps its work in the clone, and names the branch, when the commit %s", async (_, gone, left) => {
      const done = await run({ startFrom: theirs, ...changes, onStep: gone });

      expectKeptHere(done, left());
      expect(done.pushes).toEqual([]);
      expect(done.record?.pushedCommits ?? []).toEqual([]);
    });

    it("keeps it there when a gate refused the change", async () => {
      expectKeptHere(await run({ startFrom: theirs, ...changes, gateSays: "too big", onStep: takenOff }));
    });

    it("keeps it there after a repair", async () => {
      let steps = 0;
      const done = await run({
        startFrom: theirs,
        ...changes,
        gateSays: "too big",
        repairable: true,
        onStep: (path) => {
          if ((steps += 1) === 2) writeFileSync(join(path, "repair.txt"), "by the repair\n");
          takenOff();
        },
      });

      expect(steps).toBe(2);
      expectKeptHere(done);
    });

    it("keeps the worker's own unpushed commit there too, and the next run says nothing of it again", async () => {
      await run({ startFrom: theirs, ...changes, sequence: [IMPLEMENT] });
      const unpushed = git(clone(), "rev-parse", BRANCH);
      takenOff();

      expectKeptHere(await run({ startFrom: unpushed, writes: {} }));
      const next = await run({ writes: { "fresh.txt": "from base\n" } });

      expect(next.failure).toBe("");
      expect(next.notes).toEqual([]);
      expect(keptBranches()).toHaveLength(1);
    });

    it("pushes it once the person has pushed it to the branch the comment names, and not under its own name", async () => {
      await run({ startFrom: theirs, ...changes, onStep: takenOff });
      const [kept] = keptBranches();
      git(clone(), "push", "--quiet", "origin", kept);
      await run({ startFrom: git(clone(), "rev-parse", kept), writes: { "last.txt": "last\n" } });
      expect(remoteHead()).toBe(own);
      git(clone(), "push", "--quiet", "origin", `${kept}:${BRANCH}`);

      const done = await run({ startFrom: git(clone(), "rev-parse", kept), writes: { "after.txt": "after\n" } });

      expect(done.reporter.delivered).toHaveBeenCalledOnce();
      expect(git(origin(), "merge-base", "--is-ancestor", theirs, BRANCH)).toBe("");
    });

    it.each([
      ["was merged and its branch deleted", () => {
        git(person(), "checkout", "--quiet", "main");
        git(person(), "merge", "--quiet", "--no-ff", "-m", "merged", theirs);
        git(person(), "push", "--quiet", "origin", "main");
        branchDeleted();
      }],
    ])("pushes as before when the commit %s", async (_, moved) => {
      const done = await run({ startFrom: theirs, ...changes, onStep: moved });

      expect(done.reporter.delivered).toHaveBeenCalledOnce();
      expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(theirs);
      expect(keptBranches()).toEqual([]);
    });

    it.each([
      ["rebased over a change to the same file", () => {
        personPushes("list.txt", LINES.replace("line 9", "line nine"), "main");
        git(person(), "checkout", "--quiet", "-B", BRANCH, theirs);
        git(person(), "rebase", "--quiet", "origin/main");
      }],
      ["reworded the worker's commit under it", () => {
        git(person(), "checkout", "--quiet", "-B", BRANCH, own);
        git(person(), "commit", "--quiet", "--amend", "-m", "reworded by Jan");
        git(person(), "cherry-pick", theirs);
      }],
    ])("goes to another branch when the person only %s, so that the same change has another id", async (_, rewrites) => {
      const done = await run({
        startFrom: theirs,
        ...changes,
        onStep: () => {
          rewrites();
          git(person(), "push", "--quiet", "--force", "origin", BRANCH);
        },
      });

      expect(git(origin(), "for-each-ref", "--format=%(refname:short)", "--contains", theirs)).toBe(`${BRANCH}-2`);
      expect(told(done)).toContain(`\`${BRANCH}-2\``);
      expect(keptBranches()).toEqual([]);
    });

    it.each([
      ["was merged with the worker's as one squashed commit and the branch deleted", () => {
        git(person(), "checkout", "--quiet", "main");
        git(person(), "merge", "--quiet", "--squash", theirs);
        git(person(), "commit", "--quiet", "-m", "squashed");
        git(person(), "push", "--quiet", "origin", "main");
        branchDeleted();
      }],
      ["was squashed with the worker's on the branch", () => {
        git(person(), "checkout", "--quiet", "-B", BRANCH, theirs);
        git(person(), "reset", "--quiet", "--soft", "origin/main");
        git(person(), "commit", "--quiet", "-m", "both");
        git(person(), "push", "--quiet", "--force", "origin", BRANCH);
      }],
      ["is only on another branch", () => {
        elsewhere("elsewhere");
        takenOff();
      }],
      ["is only on a branch beside it", () => {
        elsewhere(`${BRANCH}-2`);
        takenOff();
      }],
    ])("keeps it there when the commit %s", async (_, moved) => {
      const done = await run({ startFrom: theirs, ...changes, onStep: moved });

      expect(done.pushes).toEqual([]);
      expect(git(clone(), "rev-parse", `${keptBranches()[0]}~1`)).toBe(theirs);
      expect(told(done)).toContain(`\`${theirs.slice(0, 10)}\` by Jan, which is not on \`${BRANCH}\` now`);
    });

    it("pushes as before when the branch the run was started from has the commit", async () => {
      const onIts = () => {
        elsewhere("jan/fix");
        branchDeleted();
      };

      const done = await run({ startFrom: theirs, startBranch: "jan/fix", ...changes, onStep: onIts });

      expect(done.reporter.delivered).toHaveBeenCalledOnce();
      expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(theirs);
      expect(keptBranches()).toEqual([]);
    });

    it.runIf(pipeline === "one repository")("pushes a change a person accepts later when the branch the run was started from has the commit", async () => {
      elsewhere("jan/fix");
      branchDeleted();

      const settled = await acceptedLater({ startFrom: theirs, startBranch: "jan/fix", ...changes });

      expect(settled).toEqual([expect.objectContaining({ state: "delivered" })]);
      expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(theirs);
      expect(keptBranches()).toEqual([]);
    });

    it("keeps it there when that branch does not have it either", async () => {
      git(origin(), "branch", "jan/fix", "main");

      expectKeptHere(await run({ startFrom: theirs, startBranch: "jan/fix", ...changes, onStep: () => {
        takenOff();
        git(origin(), "branch", "-D", "jan/fix");
      } }));
    });

    it("keeps it there when it was put into the worker's file and taken out again, and both commits went", async () => {
      const list = theirs;
      personPushes("agent.txt", "a secret\n");
      theirs = personPushes("agent.txt", "by the agent\n");

      expectKeptHere(await run({ startFrom: theirs, ...changes, onStep: () => void git(origin(), "update-ref", `refs/heads/${BRANCH}`, list) }), list);
    });

    it("keeps it there when it went in a squash of the person's own commits", async () => {
      personPushes("notes.txt", "a secret\n");
      theirs = personPushes("notes.txt", "notes\n");
      const before = git(person(), "rev-parse", `${theirs}~2`);

      const done = await run({ startFrom: theirs, ...changes, onStep: () => {
        git(person(), "checkout", "--quiet", "-B", BRANCH, theirs);
        git(person(), "reset", "--quiet", "--soft", before);
        git(person(), "commit", "--quiet", "-m", "notes");
        git(person(), "push", "--quiet", "--force", "origin", BRANCH);
      } });

      expectKeptHere(done, git(person(), "rev-parse", BRANCH));
    });

    it("keeps each new attempt on the same branch, and what somebody added to it", async () => {
      const again = (text: string) => run({ startFrom: theirs, writes: { "more.txt": text }, gateSays: "too big" });
      takenOff();
      await again("first\n");
      const [kept] = keptBranches();

      const second = await again("second\n");

      expect(keptBranches()).toEqual([kept]);
      expect(git(clone(), "show", `${kept}:more.txt`)).toBe("second");
      expect(second.notes.join()).not.toContain("held");

      git(clone(), "checkout", "--quiet", kept);
      const added = commit(clone(), "added.txt", "by Jan\n");
      git(clone(), "checkout", "--quiet", "main");
      await again("third\n");

      expect(git(clone(), "rev-parse", kept)).toBe(added);
      expect(keptBranches()).toHaveLength(2);
    });

    function elsewhere(name: string): void {
      git(origin(), "branch", "--force", name, theirs);
      git(person(), "checkout", "--quiet", "-B", name, theirs);
      commit(person(), "on-top.txt", "on top\n");
      git(person(), "push", "--quiet", "origin", name);
    }
    function rebuilt(...picked: string[]): void {
      git(person(), "checkout", "--quiet", "-B", BRANCH, own);
      for (const each of picked) git(person(), "cherry-pick", each);
      git(person(), "push", "--quiet", "--force", "origin", BRANCH);
    }
    function deletes(file: string): string {
      git(person(), "rm", "--quiet", file);
      git(person(), "commit", "--quiet", "-m", `no ${file}`);
      git(person(), "push", "--quiet", "origin", BRANCH);
      return git(person(), "rev-parse", "HEAD");
    }

    it("keeps it there when the commits taken off had added a file and deleted it again", async () => {
      personPushes("secret.txt", "a secret\n");
      theirs = deletes("secret.txt");

      expectKeptHere(await run({ startFrom: theirs, ...changes, onStep: takenOff }));
    });

    it("keeps it there when the commit taken off had changed nothing", async () => {
      git(person(), "commit", "--quiet", "--allow-empty", "-m", "a secret in the message");
      git(person(), "push", "--quiet", "origin", BRANCH);
      theirs = git(person(), "rev-parse", "HEAD");

      const done = await run({ startFrom: theirs, ...changes, onStep: () => {
        rebuilt(git(person(), "rev-parse", `${theirs}~1`));
        git(person(), "commit", "--quiet", "--allow-empty", "-m", "another one without a change");
        git(person(), "push", "--quiet", "origin", BRANCH);
      } });

      expectKeptHere(done, git(person(), "rev-parse", BRANCH));
    });

    it("keeps it there when such commits went and a later one was put on the branch again", async () => {
      const added = personPushes("secret.txt", "a secret\n");
      const deleted = deletes("secret.txt");
      const list = theirs;
      theirs = personPushes("later.txt", "later\n");
      const later = theirs;

      const done = await run({ startFrom: theirs, ...changes, onStep: () => rebuilt(list, later) });

      expectKeptHere(done, git(person(), "rev-parse", BRANCH), deleted);
      expect(git(origin(), "for-each-ref", "--contains", added)).toBe("");
    });

    it("keeps it there when the commit taken off had deleted what the worker wrote", async () => {
      rebuilt();
      theirs = deletes("agent.txt");

      const done = await run({ startFrom: theirs, ...changes, onStep: takenOff });

      expectKeptHere(done);
      expect(git(origin(), "show", `${BRANCH}:agent.txt`)).toBe("by the agent");
    });

    it("keeps it there when what went was added by a merge commit itself", async () => {
      personPushes("main.txt", "main moved on\n", "main");
      git(person(), "checkout", "--quiet", BRANCH);
      git(person(), "merge", "--quiet", "--no-ff", "--no-commit", "origin/main");
      const merge = commit(person(), "secret.txt", "a secret\n");
      git(person(), "push", "--quiet", "origin", BRANCH);
      const list = theirs;
      theirs = personPushes("later.txt", "later\n");
      const later = theirs;

      const done = await run({ startFrom: theirs, ...changes, onStep: () => rebuilt(list, later) });

      expectKeptHere(done, git(person(), "rev-parse", BRANCH), merge);
    });

    it("pushes as before when it was merged by a rebase, and the base branch changed the same file since", async () => {
      const done = await run({
        startFrom: theirs,
        ...changes,
        onStep: () => {
          personPushes("main.txt", "main moved on\n", "main");
          git(person(), "cherry-pick", own, theirs);
          git(person(), "push", "--quiet", "origin", "main");
          personPushes("list.txt", LINES.replace("line 1", "a secret").replace("line 9", "line nine"), "main");
          branchDeleted();
        },
      });

      expect(done.reporter.delivered).toHaveBeenCalledOnce();
      expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(theirs);
      expect(keptBranches()).toEqual([]);
    });

    it("pushes as before when only the repository it fetches from has the commit, and it pushes to another", async () => {
      execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin("other")]);
      git(person(), "push", "--quiet", origin("other"), "origin/main:refs/heads/main");
      git(clone(), "config", "remote.origin.pushurl", served.url("other.git"));

      await run({ startFrom: theirs, ...changes });

      expect(git(origin("other"), "rev-parse", `${BRANCH}~1`)).toBe(theirs);
      expect(keptBranches()).toEqual([]);
    });

    it.each([
      ["keeps it there when the commit was taken off", takenOff, 0],
      ["pushes it to another branch when the person only rebased", () => {
        personPushes("list.txt", LINES.replace("line 9", "line nine"), "main");
        git(person(), "checkout", "--quiet", "-B", BRANCH, theirs);
        git(person(), "rebase", "--quiet", "origin/main");
        git(person(), "push", "--quiet", "--force", "origin", BRANCH);
      }, 1],
    ])("%s, in a partial clone", async (_, moved, pushed) => {
      git(origin(), "config", "uploadpack.allowFilter", "true");
      rmSync(clone(), { recursive: true });
      execFileSync("git", ["clone", "--quiet", "--filter=blob:none", served.url("api.git"), clone()], { stdio: "pipe" });

      await run({ startFrom: theirs, ...changes, onStep: moved });

      expect(remoteBranches().filter((each) => each === `${BRANCH}-2`)).toHaveLength(pushed);
      expect(keptBranches()).toHaveLength(1 - pushed);
    });

    it("says it once, and where the work is, when the tests it ran fail on base as well", async () => {
      const done = await run({ startFrom: theirs, ...changes, sequence: [IMPLEMENT, TESTS, PUSH], onStep: takenOff });

      const [[, , , where]] = done.reporter.redOnBase.mock.calls;
      const [kept] = keptBranches();
      expect(where).toContain(`\`${kept}\``);
      expect(where).not.toContain("is in the worktree at");
      expect([where, ...done.notes].join("\n").match(/it stands on/g)).toHaveLength(1);
      expect(remoteHead()).toBe(own);
    });

    it("keeps it there when the person rewrote the branch without the commit's change", async () => {
      const done = await run({
        startFrom: theirs,
        ...changes,
        onStep: () => {
          git(person(), "checkout", "--quiet", "-B", BRANCH, own);
          commit(person(), "list.txt", LINES.replace("line 1", "no secret"));
          git(person(), "push", "--quiet", "--force", "origin", BRANCH);
        },
      });

      expectKeptHere(done, git(person(), "rev-parse", BRANCH));
    });

    it.runIf(pipeline === "several repositories")("puts the change of the other repository on a branch beside the usual one", async () => {
      const done = await run({
        startFrom: theirs,
        ...changes,
        onStep: (_path, [, web]) => {
          writeFileSync(join(web, "web.txt"), "by the agent\n");
          takenOff();
        },
      });

      expectKeptHere(done);
      expect(subjects(`main..${BRANCH}-2`, "web")).toHaveLength(1);
      expect(keptBranches("web")).toEqual([]);
      expect(done.failure).toContain(`web \`${BRANCH}-2\``);
    });
  });

  describe("when the worker's own commit under it was taken off the branch", () => {
    let own: string;
    beforeEach(async () => {
      await run();
      own = remoteHead();
    });
    const changes = { writes: { "more.txt": "more\n" } };
    const told = (done: Awaited<ReturnType<typeof run>>) => [done.failure, ...done.notes].join("\n");
    const keptBranches = () => git(clone(), "for-each-ref", "--format=%(refname:short)", "refs/heads/bp-1/kept-*").split("\n").filter(Boolean);
    const setBackTo = (commit: string) => void git(origin(), "update-ref", `refs/heads/${BRANCH}`, commit);
    const branchDeleted = () => void git(origin(), "update-ref", "-d", `refs/heads/${BRANCH}`);
    function onMain(...args: string[]): void {
      git(person(), "fetch", "--quiet", "origin");
      git(person(), "checkout", "--quiet", "main");
      git(person(), "merge", "--quiet", ...args, own);
      if (args.includes("--squash")) git(person(), "commit", "--quiet", "-m", "squashed");
      git(person(), "push", "--quiet", "origin", "main");
      branchDeleted();
    }
    function amended(): void {
      git(person(), "fetch", "--quiet", "origin");
      git(person(), "checkout", "--quiet", "-B", BRANCH, own);
      writeFileSync(join(person(), "agent.txt"), "corrected by Jan\n");
      git(person(), "commit", "--quiet", "--amend", "--all", "--no-edit");
      git(person(), "push", "--quiet", "--force", "origin", BRANCH);
    }

    function two() {
      let steps = 0;
      return (path: string) => writeFileSync(join(path, `${(steps += 1) === 1 ? "first" : "second"}.txt`), "by the agent\n");
    }
    function dropsFirstOf(second: string): void {
      git(person(), "fetch", "--quiet", "origin");
      git(person(), "checkout", "--quiet", "-B", BRANCH, `${second}~2`);
      git(person(), "cherry-pick", second);
      git(person(), "push", "--quiet", "--force", "origin", BRANCH);
    }

    function expectKeptHere(done: Awaited<ReturnType<typeof run>>, named: string, start = named): void {
      const gone = git(clone(), "rev-parse", named);
      expect(git(origin(), "for-each-ref", "--contains", gone)).toBe("");
      expect(remoteBranches()).not.toContain(`${BRANCH}-2`);
      const [kept] = keptBranches();
      expect(git(clone(), "rev-parse", `${kept}~1`)).toBe(start);
      expect(git(clone(), "show", `${kept}:more.txt`)).toBe("more");
      expect(told(done)).toContain(`\`${kept}\``);
      expect(told(done)).toContain(`it stands on \`${gone.slice(0, 10)}\`, which is not on \`${BRANCH}\` now`);
      expect(done.reporter.delivered).not.toHaveBeenCalled();
    }

    it.each([
      ["was set back to the base", () => setBackTo(mainOf())],
      ["was deleted", branchDeleted],
      ["holds something else", () => void replacedBySomebody()],
      ["holds it with another content", amended],
    ])("keeps its work in the clone when the branch %s", async (_, gone) => {
      const done = await run({ startFrom: own, ...changes, onStep: gone });

      expectKeptHere(done, own);
      expect(done.pushes).toEqual([]);
      expect(done.record?.pushedCommits ?? []).toEqual([]);
    });

    it("keeps it there when a gate refused the change", async () => {
      expectKeptHere(await run({ startFrom: own, ...changes, gateSays: "too big", onStep: () => setBackTo(mainOf()) }), own);
    });

    it("keeps it there when only the newest of several was taken off", async () => {
      await run({ startFrom: own, writes: { "second.txt": "second\n" } });
      const second = remoteHead();

      const done = await run({ startFrom: second, ...changes, onStep: () => setBackTo(own) });

      expectKeptHere(done, second);
      expect(remoteHead()).toBe(own);
    });

    it("keeps it there when the first of two commits of one push was dropped and the second kept", async () => {
      await run({ startFrom: own, sequence: [IMPLEMENT, POLISH, PUSH], writes: {}, onStep: two() });
      const second = remoteHead();

      const done = await run({ startFrom: second, ...changes, onStep: () => dropsFirstOf(second) });

      expect(subjects(`main..${BRANCH}`)).toHaveLength(2);
      expectKeptHere(done, `${second}~1`, second);
    });

    it("keeps it there when the run never heard that its push had landed", async () => {
      const entries = JSON.parse(readFileSync(state(), "utf8"));
      writeFileSync(state(), JSON.stringify(entries.map((entry: object) => ({ ...entry, published: [] }))));

      expectKeptHere(await run({ startFrom: own, ...changes, onStep: () => setBackTo(mainOf()) }), own);
    });

    it("keeps it there when what was taken off is this run's own earlier push", async () => {
      let steps = 0;
      let first = "";
      const done = await run({
        startFrom: own,
        sequence: [IMPLEMENT, PUSH, POLISH, PUSH],
        writes: {},
        onStep: (path) => {
          steps += 1;
          writeFileSync(join(path, steps === 1 ? "first.txt" : "more.txt"), steps === 1 ? "first\n" : "more\n");
          if (steps === 1) return;
          first = remoteHead();
          setBackTo(own);
        },
      });

      expect(first).not.toBe(own);
      expectKeptHere(done, first);
      expect(remoteHead()).toBe(own);
      expect(told(done)).not.toContain("is pushed");
      if (pipeline === "one repository") expect(done.failure).toContain(`an earlier step pushed to \`${BRANCH}\`, which somebody has changed since`);
    });

    it("says that somebody changed the branch since when a gate refused the change after that push", async () => {
      let steps = 0;
      const done = await run({
        startFrom: own,
        sequence: [IMPLEMENT, PUSH, POLISH, SIZE],
        gateSays: "too big",
        writes: {},
        onStep: (path) => {
          writeFileSync(join(path, (steps += 1) === 1 ? "first.txt" : "more.txt"), "more\n");
          if (steps === 2) setBackTo(own);
        },
      });

      expect(done.failure).not.toContain("was pushed by an earlier step, and nothing since");
      if (pipeline === "one repository") expect(done.failure).toContain(`to \`${BRANCH}\`, which somebody has changed since.`);
    });

    it("keeps it there when this machine has lost its record of what it pushed", async () => {
      rmSync(state());

      const done = await run({ startFrom: own, ...changes, onStep: () => setBackTo(mainOf()) });

      expect(git(origin(), "for-each-ref", "--contains", own)).toBe("");
      expect(git(clone(), "rev-parse", `${keptBranches()[0]}~1`)).toBe(own);
      expect(told(done)).toContain(`which is not on \`${BRANCH}\` now`);
    });

    it.runIf(pipeline === "one repository").each([
      ["before it was offered", true],
      ["after it was offered", false],
    ])("does not bring it back when a person accepts the change, and it was taken off %s", async (_, before) => {
      const gone = () => setBackTo(mainOf());
      const settled = await acceptedLater({ startFrom: own, ...changes, onStep: before ? gone : undefined }, before ? undefined : gone);

      expect(git(origin(), "for-each-ref", "--contains", own)).toBe("");
      expect(remoteHead()).toBe(mainOf());
      expect(git(clone(), "rev-parse", `${keptBranches()[0]}~1`)).toBe(own);
      expect(settled).toEqual([expect.objectContaining({ state: "refused", error: expect.stringContaining(`\`${keptBranches()[0]}\``) })]);
    });

    it.each([
      ["was merged and its branch deleted", () => onMain("--no-ff", "-m", "merged")],
      ["was merged as one squashed commit and its branch deleted", () => onMain("--squash")],
      ["is under a commit somebody added", () => void personPushes("theirs.txt", "theirs\n")],
    ])("pushes as before when it %s", async (_, moved) => {
      const done = await run({ startFrom: own, ...changes, onStep: moved });

      expect(git(origin(), "for-each-ref", "--contains", own)).not.toBe("");
      expect(done.pushes).not.toEqual([]);
      expect(keptBranches()).toEqual([]);
    });

    it.each([
      ["an earlier push", { sequence: [IMPLEMENT, PUSH, POLISH, PUSH] }],
      ["a repair", { sequence: [IMPLEMENT, SIZE, PUSH], gateSays: "too big", repairable: true }],
    ])("pushes as before after %s of its own in the same run", async (_, over) => {
      let steps = 0;
      const done = await run({
        startFrom: own,
        writes: {},
        ...over,
        onStep: (path) => writeFileSync(join(path, `step-${(steps += 1)}.txt`), "by the agent\n"),
      });

      expect(steps).toBe(2);
      expect(git(origin(), "merge-base", "--is-ancestor", own, BRANCH)).toBe("");
      expect(remoteBranches()).toEqual([BRANCH, "main"]);
      expect(keptBranches()).toEqual([]);
      expect(done.failure).not.toContain("it stands on");
    });

    it("keeps it there when the worker itself replaced it in a later run", async () => {
      await run({ writes: { "fresh.txt": "from base\n" } });
      const fresh = remoteHead();

      expectKeptHere(await run({ startFrom: own, ...changes }), own);
      expect(remoteHead()).toBe(fresh);
    });
  });

  it("does not replace even its own later push", async () => {
    await run();
    const first = remoteHead();
    await run({ startFrom: first, writes: { "more.txt": "more\n" } });
    const second = remoteHead();

    await run({ startFrom: first, writes: { "other.txt": "other\n" } });

    expect(remoteHead()).toBe(second);
    expect(git(origin(), "rev-parse", `${BRANCH}-2~1`)).toBe(first);
  });

  it("says the agent changed nothing, and claims no push, when it added no commit to what the remote holds", async () => {
    const start = personPushes("theirs.txt", "theirs\n");

    const done = await run({ startFrom: start, writes: {} });

    expect(done.failure).toContain("the agent changed nothing");
    expect(done.pushes).toEqual([]);
    expect(done.pr).toBe("");
    expect(done.reporter.delivered).not.toHaveBeenCalled();
  });

  it("says it too when somebody has added to the branch since the start", async () => {
    const start = personPushes("theirs.txt", "theirs\n");
    const ahead = personPushes("more.txt", "more\n");

    const done = await run({ startFrom: start, writes: {} });

    expect(done.failure).toContain("the agent changed nothing: the branch on the remote already holds");
    expect(done.pushes).toEqual([]);
    expect(remoteHead()).toBe(ahead);
  });

  it("pushes no empty branch when the start is in the base already and the agent wrote nothing", async () => {
    for (const sequence of [[IMPLEMENT, PUSH, PR], [IMPLEMENT, SIZE, PUSH, PR]]) {
      const done = await run({ startFrom: mainOf(), writes: {}, sequence });

      expect(done.failure).toMatch(/changed nothing: the base branch already holds|changed no repository/);
      expect(done.pushes).toEqual([]);
      expect(done.pr).toBe("");
    }
    const refused = await run({ startFrom: mainOf(), writes: {}, gateSays: "no tests" });
    expect(refused.pushes).toEqual([]);
    expect(remoteBranches()).toEqual(["main"]);
  });

  it("delivers a change on top of a start that is in the base already", async () => {
    const start = mainOf();
    personPushes("main.txt", "main moved on\n", "main");

    const done = await run({ startFrom: start });

    expect(done.failure).toBe("");
    expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(start);
  });

  it.runIf(pipeline === "several repositories")("delivers a change to one repository beside another that continued and did not change", async () => {
    const start = personPushes("theirs.txt", "theirs\n");

    const done = await run({ startFrom: start, into: 1 });

    expect(done.failure).toBe("");
    expect(remoteHead()).toBe(start);
    expect(subjects(`main..${BRANCH}`, "web")).toHaveLength(1);
  });

  it("delivers earlier commits that were never pushed, though the agent had nothing to add", async () => {
    await run({ sequence: [IMPLEMENT] });
    const made = git(clone(), "rev-parse", BRANCH);

    const done = await run({ startFrom: made, writes: {} });

    expect(done.failure).toBe("");
    expect(remoteHead()).toBe(made);
  });

  it.each([
    ["delivered", undefined],
    ["refused by a gate after its pull request", "too big"],
  ])("records the commit it continued from as the one delivered when the agent added none and the run was %s", async (_, gateSays) => {
    await run({ sequence: [IMPLEMENT] });
    const made = git(clone(), "rev-parse", BRANCH);

    const done = await run({ startFrom: made, writes: {}, sequence: [IMPLEMENT, PUSH, PR, SIZE], gateSays });

    expect(done.record?.pullRequests).toEqual([{ url: "https://github.com/acme/api/pull/7", commit: made, checks: [{ name: SIZE.name, result: gateSays === undefined ? "passed" : "refused" }] }]);
  });

  it("records the commit it continued from as what it pushed, with what the gate said of it, when no pull request was opened", async () => {
    await run({ sequence: [IMPLEMENT] });
    const made = git(clone(), "rev-parse", BRANCH);

    const done = await run({ startFrom: made, writes: {}, sequence: [IMPLEMENT, PUSH, SIZE], gateSays: "too big" });

    expect(remoteHead()).toBe(made);
    const repository = pipeline === "one repository" ? {} : { repositoryId: "api" };
    expect(done.record?.pushedCommits).toEqual([{ ...repository, commit: made, checks: [{ name: SIZE.name, result: "refused" }] }]);
  });

  it("runs the tests on the commit it is judged from, without the work it continued, when they fail", async () => {
    const before = mainOf();
    const start = personPushes("theirs.txt", "theirs\n");
    personPushes("main.txt", "main moved on\n", "main");

    const done = await run({ startFrom: start, sequence: [IMPLEMENT, TESTS, PUSH, PR] });

    expect(done.tested.map((files) => files.sort())).toEqual([["a.txt", "agent.txt", "theirs.txt"], ["a.txt"]]);
    expect(done.reporter.redOnBase.mock.calls[0][1]).toMatchObject({ kind: "red-on-base", baseSha: before, tests: ["a test"] });
  });

  describe("when a step ends with a question after another had committed", () => {
    async function asking() {
      let worktree = "";
      const done = await run({ asksAtStep: 2, sequence: [IMPLEMENT, POLISH, PUSH], picture: "a screenshot", onStep: (path) => { worktree = path; } });
      if (!worktree) throw new Error(`no step ran: ${done.notes.join()}`);
      return { done, worktree };
    }
    const branches = () => git(clone(), "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");

    it("records the run as blocked with its pictures and no push, and says the commit is in the worktree", async () => {
      const { done, worktree } = await asking();

      expect(done.record).toMatchObject({ outcome: "blocked", detail: "Which database?", pictures: 1, pullRequests: [], pushedCommits: [] });
      expect(done.reporter.asked.mock.calls[0][2]).toMatch(/is not pushed\. It is only on the worker host, in .*The next run replaces it/);
      expect(done.reporter.asked.mock.calls[0][2]).toContain(worktree);
    });

    it("replaces the worker's own commit in the next run, and keeps what somebody added to it", async () => {
      await asking();
      expect((await run({ asksAtStep: 1 })).notes).toEqual([]);
      expect(branches()).toEqual([BRANCH, "main"]);

      const { worktree } = await asking();
      const theirs = commit(worktree, "theirs.txt", "a correction\n");
      const next = await run();

      const kept = `bp-1/kept-${theirs.slice(0, 10)}`;
      expect(git(clone(), "rev-parse", kept)).toBe(theirs);
      expect(next.notes).toEqual([expect.stringContaining(`\`${kept}\``)]);
    });
  });

  if (pipeline === "one repository") describe("when the question of an earlier run was answered (BP-1268)", () => {
    const DAY = 24 * 60 * 60_000;
    const PLAN: SnapshotEntry = { ...IMPLEMENT, key: "plan", name: "Plan", prompt: "plan it", capability: "read-only" };
    const FINISH: SnapshotEntry = { ...IMPLEMENT, key: "finish", name: "Finish", prompt: "finish it" };
    const LINT: SnapshotEntry = { ...SIZE, key: "lint", name: "Lint" };
    const SEQUENCE = [IMPLEMENT, LINT, FINISH, SIZE, PUSH, PR];
    const kept = () => {
      const file = join(dir, "kept-work.json");
      return createKeptWorks({ read: () => (existsSync(file) ? readFileSync(file, "utf8") : ""), write: (text) => writeFileSync(file, text) }, () => {});
    };
    const ANSWERED = { refused: false, askedAt: "2027-01-01T10:00:00.000Z", text: "Which database?", answers: [], olderLeftOut: false, runId: "run-asked", workKept: true };
    const asks = (over: Parameters<typeof run>[0] = {}) =>
      run({ keptWorks: kept(), sequence: SEQUENCE, asksAtStep: 2, task: { runId: "run-asked" }, ...over });
    const goesOn = (over: Parameters<typeof run>[0] = {}) =>
      run({ keptWorks: kept(), sequence: SEQUENCE, writes: { "after.txt": "after the answer\n" }, task: { runId: "run-after", lastQuestion: ANSWERED }, ...over });
    const worktrees = () => git(clone(), "worktree", "list").split("\n").length - 1;

    it("keeps nothing for a plan that waits for approval, which the next run carries out from base", async () => {
      const done = await run({ keptWorks: kept(), sequence: [IMPLEMENT, { ...PLAN, capability: "plan" }, PUSH, PR], task: { runId: "run-asked" } });

      expect(done.reporter.asked).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ kind: "plan" }), expect.anything());
      expect(done.reporter.asked.mock.calls[0][1].workKept).toBeUndefined();
      expect(kept().of("t1")).toBeNull();
      expect(worktrees()).toBe(1);
    });

    it("commits what the asking step wrote, drops the worktree and says how the run goes on", async () => {
      const writes = { "agent.txt": "half of it\n", ".gitignore": "secret.env\n" };
      const done = await asks({ writes });

      expect(worktrees()).toBe(0);
      expect(done.pushes).toEqual([]);
      expect(git(clone(), "show", `${BRANCH}:agent.txt`)).toBe("half of it");
      expect(done.reporter.asked.mock.calls[0][1]).toMatchObject({ text: "Which database?", workKept: true });
      expect(done.reporter.asked.mock.calls[0][2]).toBe("The run goes on from this step once the question is answered, with the files written so far, if the same machine takes it within 7 days.");
    });

    it("keeps the worktree and promises nothing when its commit would not hold all the step wrote", async () => {
      let steps = 0;
      const done = await asks({
        onStep: (path) => {
          writeFileSync(join(path, "agent.txt"), `${++steps}\n`);
          if (steps === 1) return;
          git(path, "update-index", "--skip-worktree", "a.txt");
          writeFileSync(join(path, "a.txt"), "changed out of sight\n");
        },
      });

      expect(kept().of("t1")).toBeNull();
      expect(done.reporter.asked.mock.calls[0][1].workKept).toBeUndefined();
      expect(done.reporter.asked.mock.calls[0][2]).toContain("worktree");
      expect(worktrees()).toBe(1);
    });

    it("goes on at that step with its files, runs nothing before it again, and delivers the whole change", async () => {
      personPushes(".gitignore", "*.env\n", "main");
      let steps = 0;
      await asks({ onStep: (path) => { if (++steps === 2) { writeFileSync(join(path, "asked.txt"), "half\n"); writeFileSync(join(path, "local.env"), "KEY=1\n"); } } });
      const asked = git(clone(), "rev-parse", BRANCH);
      personPushes("main.txt", "main moved on\n", "main");

      const ran: string[] = [];
      const done = await goesOn({ checks: (entry) => ran.push(entry.key) });

      expect(done.briefs).toEqual([{ prompt: "finish it", goesOnFrom: ["agent.txt", "asked.txt"], files: [".gitignore", "a.txt", "agent.txt", "asked.txt"] }]);
      expect(ran).toEqual(["diff-size"]);
      expect(done.judged[0].changedFiles.sort()).toEqual(["after.txt", "agent.txt", "asked.txt"]);
      expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(asked);
      expect(done.reporter.delivered).toHaveBeenCalledOnce();
      expect(done.notes).toEqual([]);
      expect(done.pr).toContain("Size");
      expect(done.pr).not.toContain("Lint");
    });

    it("still lists an earlier check when nothing was committed after it", async () => {
      await asks({ onStep: () => {}, sequence: SEQUENCE });
      const done = await goesOn({ writes: {} });

      expect(done.reporter.delivered).toHaveBeenCalledOnce();
      expect(done.pr).toContain("Lint");
      expect(done.pr).toContain("Size");
    });

    it("runs no finished step again where none had committed, and starts from the base branch of today", async () => {
      const sequence = [PLAN, IMPLEMENT, SIZE, PUSH, PR];
      const asked = await asks({ sequence, writes: {} });
      expect(asked.reporter.asked.mock.calls[0][2]).toBe("The run goes on from this step once the question is answered, if the same machine takes it within 7 days.");
      personPushes("main.txt", "main moved on\n", "main");

      const done = await goesOn({ sequence });

      expect(done.briefs).toMatchObject([{ prompt: "make the change", goesOnFrom: [], files: ["a.txt", "main.txt"] }]);
      expect(done.reporter.delivered).toHaveBeenCalledOnce();
      expect(done.notes).toEqual([]);
    });

    it("keeps nothing for a first step that had written nothing", async () => {
      const done = await asks({ asksAtStep: 1, writes: {} });

      expect(done.reporter.asked.mock.calls[0][1].workKept).toBeUndefined();
      expect(done.reporter.asked.mock.calls[0][2]).toBe("No files of this run are kept: the next run writes them anew.");
      expect(kept().of("t1")).toBeNull();
    });

    it("can ask again, and goes on from the later question", async () => {
      await asks();
      const again = await goesOn({ asksAtStep: 1, writes: { "second.txt": "more\n" } });
      expect(again.reporter.asked.mock.calls[0][1].workKept).toBe(true);

      const done = await goesOn({ task: { runId: "run-3", lastQuestion: { ...ANSWERED, runId: "run-after" } } });

      expect(done.briefs[0].files).toEqual(["a.txt", "agent.txt", "second.txt"]);
      expect(done.reporter.delivered).toHaveBeenCalledOnce();
    });

    it("delivers through a pull request opened before the question, with the same push", async () => {
      const MERGE: SnapshotEntry = { key: "merge", kind: "step", name: "Merge", deterministic: true };
      const sequence = [IMPLEMENT, PUSH, PR, FINISH, PUSH, MERGE];
      await asks({ sequence, onStep: () => {} });
      const pushed = remoteHead();
      expect(git(clone(), "rev-parse", BRANCH)).toBe(pushed);

      const done = await goesOn({ sequence, writes: {} });

      expect(done.failure).toBe("");
      expect(remoteHead()).toBe(pushed);
      expect(done.pr).toContain("https://github.com/acme/api/pull/7");
      expect(done.pr).toMatch(/^merge$/m);
    });

    it.each([
      ["the agent was edited", { sequence: [...SEQUENCE.slice(0, 2), { ...FINISH, prompt: "finish it well" }, ...SEQUENCE.slice(3)] }, "its agent was changed after the question was asked"],
      ["the question is over 7 days old", { now: () => Date.now() + 7 * DAY + 60_000 }, "the question was asked more than 7 days ago"],
      ["another machine kept the work", { keptWorks: createKeptWorks({ read: () => "", write: () => {} }) }, "this machine has no record of that work any more"],
    ])("starts over and says why when %s", async (_what, over, why) => {
      await asks();

      const done = await goesOn(over);

      expect(done.briefs[0]).toMatchObject({ prompt: "make the change", files: ["a.txt"] });
      expect(done.briefs[0].goesOnFrom).toBeUndefined();
      expect(done.notes).toEqual([`This run started over from the base branch instead of going on from the question: ${why}.`]);
      expect(done.reporter.delivered).toHaveBeenCalledOnce();
      expect(remoteBranches()).toEqual([BRANCH, "main"]);
    });

    it("says what is not pushed when a repair asks in a run that had committed nothing of its own", async () => {
      await asks();
      const done = await goesOn({ writes: {}, gateSays: "too big", repairable: true, asksAtStep: 2 });

      expect(done.reporter.asked.mock.calls[0][2]).toContain("while it repaired what a check had refused");
      expect(done.reporter.asked.mock.calls[0][2]).toContain("The refused commit is not pushed. It is only on the worker host");
    });

    it("starts over and says why when the commit is gone, without sending the task to review", async () => {
      await asks();
      const work = kept().of("t1")!;
      kept().keep({ ...work, commit: "0123456789abcdef0123456789abcdef01234567" });

      const done = await goesOn();

      expect(done.reporter.startUnavailable).not.toHaveBeenCalled();
      expect(done.briefs.map((brief) => brief.prompt)).toEqual(["make the change", "finish it"]);
      expect(done.notes).toEqual([expect.stringMatching(/^This run started over .*`0123456789` cannot be used, because this machine does not have that commit/)]);
      expect(done.reporter.delivered).toHaveBeenCalledOnce();
    });

    it("says nothing and starts over after a refusal, or where the board names no run", async () => {
      await asks();
      for (const lastQuestion of [{ ...ANSWERED, refused: true }, { ...ANSWERED, runId: undefined, workKept: undefined }]) {
        const done = await goesOn({ task: { runId: "run-after", lastQuestion }, asksAtStep: 1, keptWorks: kept() });
        expect(done.briefs[0].files).toEqual(["a.txt"]);
        expect(done.notes).toEqual([]);
      }
    });

    it("goes on from the same place again after a run that ended before it pushed, and not after one that did", async () => {
      await asks();
      const refused = await goesOn({ gateSays: undefined, sequence: SEQUENCE, onStep: () => { throw new Error("the disk is full"); } });
      expect(refused.reporter.requeued).toHaveBeenCalledOnce();
      expect(kept().of("t1")?.runId).toBe("run-asked");

      await goesOn();
      expect(kept().of("t1")).toBeNull();
    });

    it.each<[string, (path: string) => void]>([
      ["somebody else's commit is among the run's", (path) => commit(path, "theirs.txt", "a correction\n")],
      ["the change holds a file whose name the next run could not read", (path) => writeFileSync(join(path, 'a"b.txt'), "half\n")],
    ])("keeps the worktree and promises nothing when %s", async (_what, write) => {
      let steps = 0;
      const done = await asks({ onStep: (path) => { if (++steps === 2) write(path); } });

      expect(kept().of("t1")).toBeNull();
      expect(done.reporter.asked.mock.calls[0][1].workKept).toBeUndefined();
      expect(worktrees()).toBe(1);
    });

    it("leaves a test script the asking step removed to the gate that runs it", async () => {
      writeFileSync(join(person(), "t.sh"), "#!/bin/sh\n");
      chmodSync(join(person(), "t.sh"), 0o755);
      personPushes("main.txt", "with a script\n", "main");
      const sequence = [IMPLEMENT, FINISH, TESTS, PUSH, PR];
      const commands = { testCommand: "./t.sh" };
      let steps = 0;
      await asks({ sequence, commands, onStep: (path) => { if (++steps === 2) rmSync(join(path, "t.sh")); } });

      const done = await goesOn({ sequence, commands, testsPass: true });

      expect(done.disposition).toBeUndefined();
      expect(done.reporter.settingsFault).not.toHaveBeenCalled();
      expect(done.tested).toEqual([["a.txt", "after.txt", "agent.txt", "main.txt"]]);
    });

    it("starts over after a run whose work could not be delivered", async () => {
      let steps = 0;
      await asks({ onStep: (path) => { if (++steps === 2) { mkdirSync(join(path, ".github/workflows"), { recursive: true }); writeFileSync(join(path, ".github/workflows/ci.yml"), "on: push\n"); }; } });
      const failed = await goesOn({ writes: {} });
      expect(failed.reporter.failed).toHaveBeenCalledOnce();

      expect(kept().of("t1")).toBeNull();
      const done = await goesOn();
      expect(done.briefs[0]).toMatchObject({ prompt: "make the change", files: ["a.txt"] });
      expect(done.notes).toEqual(["This run started over from the base branch instead of going on from the question: a run after the question could not deliver its work."]);
      expect(done.reporter.delivered).toHaveBeenCalledOnce();
    });

    it.each<[string, boolean, (on: boolean) => void]>([
      ["a hook of the server's declined", true, (on) => {
        const hook = join(origin(), "hooks/pre-receive");
        if (!on) return rmSync(hook);
        mkdirSync(dirname(hook), { recursive: true });
        writeFileSync(hook, "#!/bin/sh\necho 'found a secret'\nexit 1\n");
        chmodSync(hook, 0o755);
      }],
      ["the server could not lock the branch for", false, (on) => {
        const lock = join(origin(), "refs/heads", `${BRANCH}.lock`);
        if (!on) return rmSync(lock);
        mkdirSync(dirname(lock), { recursive: true });
        writeFileSync(lock, "");
      }],
    ])("after a push %s, starts over: %s", async (_what, startsOver, refusing) => {
      await asks();
      refusing(true);
      const refused = await goesOn();
      expect(refused.failure).toContain("[remote rejected]");
      expect(worktrees()).toBe(1);
      refusing(false);

      const done = await goesOn();
      expect(done.briefs.map((brief) => brief.prompt)).toEqual(startsOver ? ["make the change", "finish it"] : ["finish it"]);
      expect(done.reporter.delivered).toHaveBeenCalledOnce();
    });

    it("starts over after a run that found its earlier push taken off the branch, which does not come back", async () => {
      const sequence = [IMPLEMENT, PUSH, FINISH, PUSH];
      let steps = 0;
      await asks({ sequence, onStep: (path) => { if (++steps === 2) writeFileSync(join(path, "asked.txt"), "half\n"); } });
      const first = remoteHead();
      git(origin(), "update-ref", `refs/heads/${BRANCH}`, mainOf());

      const refused = await goesOn({ sequence });
      expect(refused.failure).toContain(`it stands on \`${first.slice(0, 10)}\`, which is not on \`${BRANCH}\` now`);
      expect(remoteHead()).toBe(mainOf());
      expect(git(clone(), "for-each-ref", "--contains", first, "--format=%(refname:short)", "refs/heads/bp-1/kept-*")).not.toBe("");

      const done = await goesOn({ sequence });
      expect(done.notes).toEqual(["This run started over from the base branch instead of going on from the question: a run after the question could not deliver its work."]);
      expect(done.failure).toBe("");
      expect(git(origin(), "for-each-ref", "--contains", first)).toBe("");
    });

    it.each<[string, "gateRejected" | "redOnBase" | "stopped", (stop: AbortController) => Parameters<typeof goesOn>[0]]>([
      ["a check refuses it", "gateRejected", () => ({ gateSays: "too big" })],
      ["a test is red on the base branch too", "redOnBase", () => ({ sequence: [IMPLEMENT, PUSH, PR, FINISH, TESTS, PUSH] })],
      ["a person stops it", "stopped", (stop) => ({ signal: stop.signal, checks: () => stop.abort(new StoppedByPerson("Ann")) })],
    ])("starts over after a run whose earlier push was taken off the branch, where %s", async (_what, reported, ending) => {
      const over = { sequence: [IMPLEMENT, PUSH, PR, FINISH, SIZE, PUSH], ...ending(new AbortController()) };
      let steps = 0;
      await asks({ sequence: over.sequence, onStep: (path) => { if (++steps === 2) writeFileSync(join(path, "asked.txt"), "half\n"); } });
      const first = remoteHead();
      git(origin(), "update-ref", `refs/heads/${BRANCH}`, mainOf());

      const ended = await goesOn(over);
      expect(ended.briefs.map(({ prompt }) => prompt)).toEqual(["finish it"]);
      expect(ended.reporter[reported]).toHaveBeenCalledOnce();
      expect(git(clone(), "for-each-ref", "--contains", first, "--format=%(refname:short)", "refs/heads/bp-1/kept-*")).not.toBe("");

      const done = await goesOn({ sequence: over.sequence, testsPass: true });
      expect(done.briefs.map(({ prompt }) => prompt)).toEqual(["make the change", "finish it"]);
      expect(done.notes).toContain("This run started over from the base branch instead of going on from the question: a run after the question could not deliver its work.");
      expect(done.reporter.delivered).toHaveBeenCalledOnce();
    });

    it("starts over after a refused change whose push the server declined", async () => {
      await asks();
      const hook = join(origin(), "hooks/pre-receive");
      mkdirSync(dirname(hook), { recursive: true });
      writeFileSync(hook, "#!/bin/sh\nexit 1\n");
      chmodSync(hook, 0o755);
      await goesOn({ gateSays: "too big" });
      rmSync(hook);

      const done = await goesOn();
      expect(done.briefs.map(({ prompt }) => prompt)).toEqual(["make the change", "finish it"]);
    });

    it("does not bring back the first of two commits of the push before the question when only the second was kept", async () => {
      const sequence = [IMPLEMENT, POLISH, PUSH, FINISH, PUSH];
      let steps = 0;
      await asks({ sequence, asksAtStep: 3, writes: {}, onStep: (path) => writeFileSync(join(path, `step-${(steps += 1)}.txt`), "by the agent\n") });
      const second = remoteHead();
      const first = git(origin(), "rev-parse", `${second}~1`);
      git(person(), "fetch", "--quiet", "origin");
      git(person(), "checkout", "--quiet", "-B", BRANCH, mainOf());
      git(person(), "cherry-pick", second);
      git(person(), "push", "--quiet", "--force", "origin", BRANCH);

      const done = await goesOn({ sequence });

      expect(git(origin(), "for-each-ref", "--contains", first)).toBe("");
      expect(done.failure).toContain(`it stands on \`${first.slice(0, 10)}\`, which is not on \`${BRANCH}\` now`);
    });

    it("keeps its commit, and says where, when a stop lands before there is a worktree", async () => {
      await asks();
      const { commit: work } = kept().of("t1")!;
      const controller = new AbortController();

      const done = await goesOn({ signal: controller.signal, onBaseFetch: () => controller.abort(new StoppedByPerson("Ann")) });

      expect(done.reporter.stopped.mock.calls[0][2]).toContain(`kept in the clone on this worker's machine: \`bp-1/kept-${work.slice(0, 10)}\`.`);
      expect(git(clone(), "rev-parse", `bp-1/kept-${work.slice(0, 10)}`)).toBe(work);
    });

    it("goes on from the same work again after a push the server did not answer", async () => {
      await asks();
      const work = kept().of("t1")!;
      const down = await goesOn({ onStep: () => renameSync(origin(), `${origin()}.away`) });
      expect(down.reporter.failed).toHaveBeenCalledOnce();
      expect(down.failure).toMatch(/^Push failed/);
      expect(kept().of("t1")).toEqual(work);

      renameSync(`${origin()}.away`, origin());
      const done = await goesOn();
      expect(done.briefs.map((brief) => brief.prompt)).toEqual(["finish it"]);
      expect(done.reporter.delivered).toHaveBeenCalledOnce();
    });

    it.each([[undefined, "passed"], ["build", "refused"]])("says once how the build ended where it judged the same commit twice (%s refuses)", async (refuses, result) => {
      const sequence = [IMPLEMENT, BUILD, FINISH, TESTS, PUSH, PR];
      await asks({ sequence, onStep: () => {} });
      const done = await goesOn({ sequence, writes: {}, testsPass: true, refuses });

      const [told] = [...(done.record?.pullRequests ?? []), ...(done.record?.pushedCommits ?? [])];
      expect(told.checks.filter(({ name }) => name === "Builds").map((check) => check.result)).toEqual([result]);
      if (!refuses) expect(done.pr.match(/Builds/g)).toHaveLength(1);
    });

    it("builds again before the first tests, and only then", async () => {
      const sequence = [IMPLEMENT, BUILD, FINISH, TESTS, LINT, TESTS, PUSH, PR];
      await asks({ sequence });
      const ran: string[] = [];
      const done = await goesOn({ sequence, testsPass: true, checks: (entry) => ran.push(entry.key) });

      expect(ran).toEqual(["build", "test-run", "lint", "test-run"]);
      expect(done.reporter.delivered).toHaveBeenCalledOnce();
      expect(done.briefs).toHaveLength(1);
    });

    it.each([
      ["a build of their own comes before them", [IMPLEMENT, BUILD, FINISH, BUILD, TESTS], ["build", "test-run"]],
      ["the agent builds nowhere", [IMPLEMENT, FINISH, TESTS], ["test-run"]],
    ])("adds no build before the tests when %s", async (_what, gates, expected) => {
      const sequence = [...gates, PUSH, PR];
      await asks({ sequence });
      const ran: string[] = [];
      await goesOn({ sequence, testsPass: true, checks: (entry) => ran.push(entry.key) });
      expect(ran).toEqual(expected);
    });

    it("keeps the worktree and says so when the run with the answer is blocked before it commits anything", async () => {
      await asks();
      const work = kept().of("t1")!.commit;
      const done = await goesOn({ writes: {}, blocksAtStep: 1 });

      expect(done.reporter.blocked.mock.calls[0].slice(1)).toEqual(["no licence for it", expect.stringContaining("An earlier step had already committed. That work is not pushed; the worktree is kept at")]);
      expect(worktrees()).toBe(1);
      expect(git(clone(), "rev-parse", BRANCH)).toBe(work);
    });

    it("keeps no worktree of a blocked run whose commits are all on the remote", async () => {
      const sequence = [IMPLEMENT, PUSH, FINISH, PUSH];
      await asks({ sequence, onStep: () => {} });
      expect(kept().of("t1")).toMatchObject({ commit: remoteHead(), pushedCommit: remoteHead() });
      const done = await goesOn({ sequence, writes: {}, blocksAtStep: 1 });

      expect(done.reporter.blocked.mock.calls[0].slice(1)).toEqual(["no licence for it", ""]);
      expect(worktrees()).toBe(0);
    });

    it("pushes at a stop what the run with the question kept, where only an earlier commit was pushed", async () => {
      const sequence = [IMPLEMENT, PUSH, FINISH, PUSH];
      let steps = 0;
      await asks({ sequence, onStep: (path) => { if (++steps === 2) writeFileSync(join(path, "asked.txt"), "half\n"); } });
      const { commit } = kept().of("t1")!;
      expect(remoteHead()).not.toBe(commit);
      const controller = new AbortController();
      const done = await goesOn({ sequence, writes: {}, signal: controller.signal, onStep: () => controller.abort(new StoppedByPerson("Ann")) });

      expect(done.reporter.stopped.mock.calls[0][2]).toContain(`The commits it continued from are on the branch \`${BRANCH}\``);
      expect(remoteHead()).toBe(commit);
      expect(kept().of("t1")).toBeNull();
      expect((await goesOn({ sequence })).notes).toEqual(["This run started over from the base branch instead of going on from the question: a run after the question has pushed to the branch since."]);
    });

    it("keeps the worktree, and promises nothing, when a picture of the task is in what was written", async () => {
      const done = await asks({ picture: "a screenshot", writes: {}, onStep: (path) => writeFileSync(join(path, "shot.png"), "a screenshot"), asksAtStep: 1 });

      expect(worktrees()).toBe(1);
      expect(done.reporter.asked.mock.calls[0][1].workKept).toBeUndefined();
      expect(done.reporter.asked.mock.calls[0][2]).toMatch(/^What the agent wrote after the last push is only on the worker host/);
      expect(kept().of("t1")).toBeNull();
    });
  });

  if (pipeline === "several repositories") it.each([
    [true, ["This run started over from the base branch instead of going on from the question: it now works in several repositories."]],
    [undefined, []],
  ])("says that the answer's run starts over only where the run that asked had kept its work: %s (BP-1268)", async (workKept, notes) => {
    const lastQuestion = { refused: false, askedAt: "2027-01-01T10:00:00.000Z", text: "Which database?", answers: [], olderLeftOut: false, runId: "run-asked", workKept };
    expect((await run({ task: { lastQuestion } })).notes).toEqual(notes);
  });

  // BP-1278
  describe("when a person stops it from the task", () => {
    async function stopped(over: Omit<Parameters<typeof run>[0] & object, "signal"> & { atStep?: number; atTests?: number; atBaseFetch?: boolean | (() => void) }) {
      const controller = new AbortController();
      const stop = () => controller.abort(new StoppedByPerson("Ann"));
      let steps = 0;
      const done = await run({
        ...over,
        onStep: (path) => {
          over.onStep?.(path, [path]);
          if (++steps === over.atStep) stop();
        },
        onTests: (each) => { if (each === over.atTests) stop(); },
        onBaseFetch: over.atBaseFetch
          ? () => {
              if (typeof over.atBaseFetch === "function") over.atBaseFetch();
              stop();
            }
          : undefined,
        signal: controller.signal,
      });
      const { stopped: told, ...others } = done.reporter;
      expect(told).toHaveBeenCalledOnce();
      for (const ending of Object.values(others)) expect(ending).not.toHaveBeenCalled();
      expect(done.record).toMatchObject({ outcome: "stopped", detail: "stopped by Ann" });
      return { ...done, said: told.mock.calls[0][2] };
    }
    const worktrees = () => names.map((name) => git(clone(name), "worktree", "list").split("\n").length - 1);
    async function neverPushed(): Promise<string> {
      await run({ sequence: [IMPLEMENT] });
      return git(clone(), "rev-parse", BRANCH);
    }
    async function commentSaying(work: string): Promise<string> {
      const comment = vi.fn<ApiClient["comment"]>(async () => {});
      const api = { comment, release: vi.fn(async () => {}) } as unknown as ApiClient;
      await createReporter(api, { approved: "todo", review: "in_review", done: "done" }).stopped(claimedTask(), "Ann", work);
      return comment.mock.calls[0][2];
    }
    const repository = pipeline === "one repository" ? {} : { repositoryId: "api" };

    it("adds what it had committed on top of a person's commit, without force, and records the push", async () => {
      const start = personPushes("theirs.txt", "theirs\n");

      const done = await stopped({ startFrom: start, sequence: [IMPLEMENT, POLISH, PUSH, PR], atStep: 2 });

      expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(start);
      expect(forces(done.pushes)).toEqual([]);
      expect(done.said).toContain(`is on the branch \`${BRANCH}\``);
      expect(done.record?.pushedCommits).toEqual([{ ...repository, commit: remoteHead(), checks: [] }]);
      expect(worktrees()).toEqual(names.map(() => 0));
    });

    it("leaves the person's commit where it is when it had committed nothing of its own", async () => {
      const start = personPushes("theirs.txt", "theirs\n");

      const done = await stopped({ startFrom: start, atStep: 1 });

      expect(remoteHead()).toBe(start);
      expect(done.pushes).toEqual([]);
      expect(done.said).toBe("Nothing had been committed. Anything the step under way had written is gone. The commits it continued from are untouched.");
      expect(done.record?.pushedCommits).toEqual([]);
    });

    it("pushes the worker's own commit that was only on this machine, and names the branch, though it had committed nothing", async () => {
      await run({ sequence: [IMPLEMENT] });
      const made = git(clone(), "rev-parse", BRANCH);

      const done = await stopped({ startFrom: made, atStep: 1 });

      expect(remoteHead()).toBe(made);
      expect(done.said).toContain(`The commits it continued from are on the branch \`${BRANCH}\``);
      expect(done.record?.pushedCommits).toEqual([{ ...repository, commit: made, checks: [] }]);
      expect(worktrees()).toEqual(names.map(() => 0));
    });

    it("pushes it to another branch, and names that one, when somebody else holds the usual one", async () => {
      await run({ sequence: [IMPLEMENT] });
      const made = git(clone(), "rev-parse", BRANCH);
      const theirs = replacedBySomebody();

      const done = await stopped({ startFrom: made, atStep: 1 });
      await run({ sequence: [IMPLEMENT], writes: { "fresh.txt": "from base\n" } });

      expect(remoteHead()).toBe(theirs);
      expect(remoteHead(`${BRANCH}-2`)).toBe(made);
      expect(done.said).toContain(`\`${BRANCH}-2\``);
      expect(done.said).not.toContain("untouched");
    });

    it("keeps the worker's own commit that only this machine has when it lands before there is a worktree", async () => {
      const made = await neverPushed();

      const done = await stopped({ startFrom: made, atBaseFetch: true });
      await run({ sequence: [IMPLEMENT], writes: { "fresh.txt": "from base\n" } });

      const kept = `bp-1/kept-${made.slice(0, 10)}`;
      expect(git(clone(), "rev-parse", kept)).toBe(made);
      expect(done.said).toContain(`kept in the clone on this worker's machine: ${pipeline === "one repository" ? "" : "api "}\`${kept}\`.`);
    });

    it("says that the remote could not be asked when it keeps the commit for that", async () => {
      await run();
      const made = remoteHead();

      const done = await stopped({ startFrom: made, atBaseFetch: () => { if (existsSync(origin())) renameSync(origin(), `${origin()}.gone`); } });

      const kept = `bp-1/kept-${made.slice(0, 10)}`;
      expect(git(clone(), "rev-parse", kept)).toBe(made);
      expect(done.said).toContain(`The remote could not be asked whether it has them, so they are kept in the clone on this worker's machine: ${pipeline === "one repository" ? "" : "api "}\`${kept}\`.`);
      expect(done.said).not.toContain("on no branch of the remote");
    });

    it("keeps nothing aside then when the remote has the commit", async () => {
      await run();

      const done = await stopped({ startFrom: remoteHead(), atBaseFetch: true });

      expect(done.said).toMatch(/The commits it continued from are untouched\.$/);
      expect(git(clone(), "for-each-ref", "refs/heads/bp-1/kept-*")).toBe("");
    });

    it("keeps its work in the clone when a person's commit under it was taken off the branch", async () => {
      await run();
      const own = remoteHead();
      const theirs = personPushes("theirs.txt", "a secret\n");

      const done = await stopped({ startFrom: theirs, writes: { "more.txt": "more\n" }, sequence: [IMPLEMENT, POLISH, PUSH], atStep: 2, onStep: () => void git(origin(), "update-ref", `refs/heads/${BRANCH}`, own) });

      expect(remoteHead()).toBe(own);
      expect(remoteBranches()).toEqual([BRANCH, "main"]);
      const kept = git(clone(), "for-each-ref", "--format=%(refname:short)", "refs/heads/bp-1/kept-*");
      expect(git(clone(), "rev-parse", `${kept}~1`)).toBe(theirs);
      expect(done.said).toContain(`\`${kept}\``);
      expect(done.record?.pushedCommits).toEqual([]);
    });

    it("keeps an earlier commit that was never pushed, though it adds none", async () => {
      await run({ gateSays: "too big" });
      const made = git(clone(), "rev-parse", BRANCH);
      if (remoteHead()) git(origin(), "update-ref", "-d", `refs/heads/${BRANCH}`);

      await stopped({ startFrom: made, atStep: 1 });

      expect(git(clone(), "rev-parse", BRANCH)).toBe(made);
    });

    it("names the branch and the pull request when it had pushed an earlier commit and added none", async () => {
      const made = await neverPushed();

      const done = await stopped({ startFrom: made, writes: {}, sequence: [IMPLEMENT, PUSH, PR, POLISH], atStep: 2 });

      expect(remoteHead()).toBe(made);
      const where = pipeline === "one repository" ? `\`${BRANCH}\`` : `\`${BRANCH}\` in api`;
      expect(done.said).toBe(
        `It had committed nothing of its own. An earlier step pushed the commits it continued from to ${where}. Its pull request: https://github.com/acme/api/pull/7. Anything the step under way had written is gone.`,
      );
      expect(done.pushes).toHaveLength(1);
      expect(done.record?.pullRequests).toMatchObject([{ url: "https://github.com/acme/api/pull/7", commit: made }]);
    });

    it("pushes its own earlier commit that was never pushed, without the repair that the stop takes back", async () => {
      await run({ sequence: [IMPLEMENT] });
      const made = git(clone(), "rev-parse", BRANCH);
      let steps = 0;

      const done = await stopped({
        startFrom: made,
        writes: {},
        sequence: [IMPLEMENT, SIZE, PUSH],
        gateSays: "too big",
        repairable: true,
        atStep: 2,
        onStep: (path) => { if (++steps === 2) writeFileSync(join(path, "repair.txt"), "by the repair\n"); },
      });

      expect(remoteHead()).toBe(made);
      expect(done.said).toContain("The commits it continued from are on the branch");
      expect(done.said).toContain("the agent was repairing it");
      expect(worktrees()).toEqual(names.map(() => 0));
    });

    it.runIf(pipeline === "several repositories")("pushes an earlier commit that was never pushed beside what it committed in another repository", async () => {
      const made = await neverPushed();

      const done = await stopped({ startFrom: made, into: 1, sequence: [IMPLEMENT, POLISH, PUSH], atStep: 2 });

      expect(remoteHead()).toBe(made);
      expect(subjects(`main..${BRANCH}`, "web")).toHaveLength(1);
      expect(done.said).toContain(`What it had committed is on the branch \`${BRANCH}\` in web. The commits it continued from are on the branch \`${BRANCH}\` in api.`);
      expect(done.record?.pushedCommits).toEqual(expect.arrayContaining([{ repositoryId: "api", commit: made, checks: [] }]));
    });

    it.runIf(pipeline === "several repositories")("does not call a person's pushed commit unpushed when another repository refuses the push", async () => {
      const start = personPushes("theirs.txt", "theirs\n");

      const done = await stopped({ startFrom: start, into: 1, writes: { ".github/workflows/ci.yml": "on: push\n" }, sequence: [IMPLEMENT, POLISH, PUSH], atStep: 2 });

      expect(done.said).toContain(`- api: the commits it continued from are on the branch \`${BRANCH}\`\n- web: not pushed`);
    });

    it.runIf(pipeline === "several repositories")("does not bring back a commit a person took off the branch, and still pushes what it committed beside it", async () => {
      const start = personPushes("theirs.txt", "a secret\n");
      const rewritten = personRewrites();

      const done = await stopped({ startFrom: start, into: 1, sequence: [IMPLEMENT, POLISH, PUSH], atStep: 2 });

      expect(remoteHead()).toBe(rewritten);
      expect(remoteBranches()).toEqual([BRANCH, "main"]);
      expect(remoteBranches("web")).toEqual([BRANCH, "main"]);
      expect(done.said).toMatch(/^What it had committed is on the branch `bp-1\/worker` in web\. api is left out: this run added nothing to `[0-9a-f]{10}`, and .*by Jan, so it was left as it is\. Anything/);
      expect(done.record?.pushedCommits).toEqual([{ repositoryId: "web", commit: remoteHead(BRANCH, "web"), checks: [] }]);
      expect(worktrees()).toEqual([0, 0]);
    });

    it.runIf(pipeline === "several repositories")("pushes the worker's own commit aside at the stop when it was never pushed, and names it", async () => {
      await run({ sequence: [IMPLEMENT] });
      const made = git(clone(), "rev-parse", BRANCH);
      const theirs = personPushes("theirs.txt", "theirs\n");

      const done = await stopped({ startFrom: made, into: 1, sequence: [IMPLEMENT, POLISH, PUSH], atStep: 2 });

      expect(remoteHead()).toBe(theirs);
      expect(remoteHead(`${BRANCH}-2`)).toBe(made);
      expect(done.said).toContain(`api \`${BRANCH}-2\`, web \`${BRANCH}-2\``);
    });

    it.runIf(pipeline === "several repositories")("does not say its pushed commit is still on a branch somebody has replaced since", async () => {
      await run({ sequence: [IMPLEMENT] });
      const made = git(clone(), "rev-parse", BRANCH);
      const LAST: SnapshotEntry = { ...POLISH, key: "last", name: "Last" };
      let steps = 0;

      const done = await stopped({
        startFrom: made,
        into: 1,
        sequence: [IMPLEMENT, PUSH, PR, POLISH, LAST],
        atStep: 3,
        onStep: (path) => {
          if (++steps !== 2) return;
          writeFileSync(join(path, "more.txt"), "more\n");
          replacedBySomebody();
        },
      });

      expect(remoteBranches()).toEqual([BRANCH, "main"]);
      expect(done.said).toContain("web `bp-1/worker-2`");
      expect(done.said).toContain("api: this run added nothing to");
      expect(done.said).toContain("https://github.com/acme/api/pull/7");
      expect(done.said).not.toContain("worktrees are kept");
      expect(worktrees()).toEqual([0, 0]);
    });

    it("says where the work is kept after a refusal as long as a comment", async () => {
      for (const name of names) {
        const hook = join(origin(name), "hooks", "pre-receive");
        writeFileSync(hook, `#!/bin/sh\nfor i in $(seq 60); do echo "policy line $i: this branch may not be pushed"; done\nexit 1\n`);
        chmodSync(hook, 0o755);
      }
      let worktree = "";

      const done = await stopped({ sequence: [IMPLEMENT, POLISH, PUSH], atStep: 2, onStep: (path) => { worktree = path; } });

      const comment = await commentSaying(done.said);
      expect(comment).toContain("pre-receive hook declined");
      expect(comment).toContain(`\`${worktree}\``);
      expect(comment).not.toContain("[truncated");
    });

    it("goes to another branch when a person rewrote the branch meanwhile", async () => {
      const start = personPushes("theirs.txt", "theirs\n");
      git(person(), "commit", "--quiet", "--amend", "-m", "reworded");
      git(person(), "push", "--quiet", "--force", "origin", BRANCH);
      const reworded = remoteHead();

      const done = await stopped({ startFrom: start, sequence: [IMPLEMENT, POLISH, PUSH], atStep: 2 });

      expect(remoteHead()).toBe(reworded);
      expect(git(origin(), "rev-parse", `${BRANCH}-2~1`)).toBe(start);
      expect(done.said).toContain(`${BRANCH}-2`);
      expect(done.record?.pushedCommits).toEqual([]);
    });

    it("does not hold a person's own workflow edit against what it pushes", async () => {
      const start = personPushes(".github/workflows/ci.yml", "on: push\n");

      await stopped({ startFrom: start, sequence: [IMPLEMENT, POLISH, PUSH], atStep: 2 });

      expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(start);
    });

    it("asks nothing when the stop lands in the step that ends with a question", async () => {
      const done = await stopped({ asksAtStep: 2, sequence: [IMPLEMENT, POLISH, PUSH], atStep: 2 });

      expect(subjects(`main..${BRANCH}`)).toHaveLength(1);
      expect(done.said).toContain(`is on the branch \`${BRANCH}\``);
    });

    it("leaves no plan when the stop lands in the Plan step that wrote one (BP-1276)", async () => {
      const done = await stopped({ sequence: [PLAN, IMPLEMENT, PUSH], atStep: 1 });

      expect(done.ran).toEqual(["plan"]);
      expect(done.said).toBe("Nothing had been committed. Anything the step under way had written is gone.");
      expect(remoteBranches()).toEqual(["main"]);
      expect(worktrees()).toEqual(names.map(() => 0));
    });

    it("says nothing of base when the stop lands while its tests run there, and pushes the change", async () => {
      const done = await stopped({ sequence: [IMPLEMENT, TESTS, PUSH], atTests: 2 });

      expect(done.tested).toHaveLength(2);
      expect(subjects(`main..${BRANCH}`)).toHaveLength(1);
      expect(done.record?.pushedCommits).toEqual([{ ...repository, commit: remoteHead(), checks: [{ name: TESTS.name, result: "refused" }] }]);
      expect(worktrees()).toEqual(names.map(() => 0));
    });
  });

  describe("when it has a Plan step (BP-1276)", () => {
    const sequence = [PLAN, IMPLEMENT, TESTS, PUSH, PR];
    const approved: ClaimedTask["plan"] = { basis: "b", approved: { text: "1. Change agent.txt", remarks: "", by: "Anna", username: "anna", at: "" }, previous: null };

    function somebodyCommitsInTheClone(): string {
      git(clone(), "checkout", "--quiet", "-b", BRANCH);
      const theirs = commit(clone(), "theirs.txt", "a correction\n");
      git(clone(), "checkout", "--quiet", "main");
      return theirs;
    }

    it("ends with the plan, recorded with the pictures it saw: nothing pushed, no test run, and nothing asked of base", async () => {
      const done = await run({ sequence, picture: "a screenshot" });

      expect(done.ran).toEqual(["plan"]);
      expect(done.reporter.asked).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ kind: "plan", text: "1. Change agent.txt" }), expect.anything());
      expect(done.record).toMatchObject({ outcome: "blocked", detail: STOPPED_WITH_A_PLAN, pictures: 1, pullRequests: [], pushedCommits: [] });
      expect([done.pushes, done.judged, done.tested, done.notes]).toEqual([[], [], [], []]);
      expect(done.reporter.redOnBase).not.toHaveBeenCalled();
      expect(remoteBranches()).toEqual(["main"]);
    });

    it("leaves the commit it was to continue from where it was", async () => {
      const start = personPushes("theirs.txt", "theirs\n");
      const done = await run({ sequence, startFrom: start });

      expect(done.reporter.asked).toHaveBeenCalledOnce();
      expect(done.pushes).toEqual([]);
      expect(remoteHead()).toBe(start);
    });

    it("keeps a commit nobody pushed before it plans, says so once, and the run that carries out the plan leaves it there", async () => {
      const theirs = somebodyCommitsInTheClone();
      const kept = `bp-1/kept-${theirs.slice(0, 10)}`;

      const planning = await run({ sequence });
      expect(planning.reporter.asked).toHaveBeenCalledOnce();
      expect(planning.notes).toEqual([expect.stringContaining(`\`${kept}\``)]);

      const carrying = await run({ sequence: [PLAN, IMPLEMENT, PUSH, PR], plan: approved });
      expect(carrying.notes).toEqual([]);
      expect(carrying.reporter.delivered).toHaveBeenCalledOnce();
      expect(git(clone(), "rev-parse", kept)).toBe(theirs);
      expect(subjects(`main..${BRANCH}`)).toHaveLength(1);
    });

    it("repairs what a check refused in the run that carries the plan out, without planning again", async () => {
      let steps = 0;
      const done = await run({
        sequence: [PLAN, IMPLEMENT, SIZE, PUSH, PR],
        plan: approved,
        gateSays: "too big",
        repairable: true,
        onStep: (path) => writeFileSync(join(path, "turn.txt"), `${++steps}\n`),
      });

      expect(done.ran).toEqual(["edit", "edit"]);
      expect(done.reporter.asked).not.toHaveBeenCalled();
      expect(done.record).toMatchObject({ outcome: "refused", repairs: 1 });
    });

    it("asks base about its tests once the approved plan is carried out, without planning again", async () => {
      const done = await run({ sequence, plan: approved });

      expect(done.ran).toEqual(["edit"]);
      expect(done.reporter.asked).not.toHaveBeenCalled();
      expect(done.reporter.redOnBase).toHaveBeenCalledOnce();
      expect(done.record).toMatchObject({ outcome: "machineFault" });
    });
  });

  it("stops at tests that fail on base before a later step can ask anything", async () => {
    const done = await run({ asksAtStep: 2, sequence: [IMPLEMENT, TESTS, POLISH] });

    expect(done.reporter.redOnBase).toHaveBeenCalledOnce();
    expect(done.reporter.asked).not.toHaveBeenCalled();
    expect(done.record).toMatchObject({ outcome: "machineFault" });
  });

  describe("given a picture of the task", () => {
    const picture = "the bytes of a screenshot";

    it("lets the agent move one that somebody committed under the start", async () => {
      const start = personPushes("shot.png", picture);
      const done = await run({ startFrom: start, picture, writes: { "docs/shot.png": picture } });

      expect(done.failure).toBe("");
      expect(git(origin(), "show", `${BRANCH}:docs/shot.png`)).toBe(picture);
    });

    it("refuses one that neither the start nor its history holds", async () => {
      const start = personPushes("theirs.txt", "theirs\n");
      const done = await run({ startFrom: start, picture, writes: { "docs/shot.png": picture } });

      expect(done.failure).toContain("refusing to commit a picture of the task");
      expect(remoteHead()).toBe(start);
    });
  });

  it("judges what an earlier run never pushed by the rule on what no agent may push", async () => {
    const workflow = { ".github/workflows/ci.yml": "on: push\n" };
    await run({ writes: workflow });
    const made = git(clone(), "rev-parse", BRANCH);
    expect(remoteHead()).toBe("");

    const done = await run({ startFrom: made });

    expect(done.failure).toContain(".github/workflows/ci.yml");
    expect(remoteBranches()).toEqual(["main"]);
  });

  it("goes on judging it when an earlier run continued from it and was refused", async () => {
    git(clone(), "checkout", "--quiet", "-b", "somewhere");
    const unpushed = commit(clone(), ".github/workflows/ci.yml", "on: push\n");
    git(clone(), "checkout", "--quiet", "main");

    const first = await run({ startFrom: unpushed });
    const made = git(clone(), "rev-parse", BRANCH);
    const second = await run({ startFrom: made, writes: { "more.txt": "more\n" } });

    expect(git(clone(), "rev-parse", `${BRANCH}~1`)).toBe(made);
    for (const done of [first, second]) expect(done.failure).toMatch(/refusing to push.*\.github\/workflows\/ci\.yml/);
    expect(remoteBranches()).toEqual(["main"]);
  });

  it("does not hold a person's own workflow edit against the run, though the gates see it", async () => {
    const start = personPushes(".github/workflows/ci.yml", "on: push\n");

    const done = await run({ startFrom: start });

    expect(done.judged[0].changedFiles).toContain(".github/workflows/ci.yml");
    expect(done.failure).toBe("");
    expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(start);

    const edits = await run({ startFrom: remoteHead(), writes: { ".github/workflows/ci.yml": "on: pull_request\n" } });
    expect(edits.failure).toContain(".github/workflows/ci.yml");
  });

  describe("when the branch the push goes to does not hold the person's workflow edit under the start", () => {
    let start: string;
    beforeEach(() => {
      start = personPushes(".github/workflows/ci.yml", "on: push\n");
    });
    const branchTakenBack = () => void git(origin(), "update-ref", `refs/heads/${BRANCH}`, mainOf());

    it("judges the edit too when the branch was set back during the run", async () => {
      const done = await run({ startFrom: start, onStep: branchTakenBack });

      expect(done.failure).toMatch(/refusing to push.*\.github\/workflows\/ci\.yml/);
      expect(remoteHead()).toBe(mainOf());
      expect(remoteBranches()).toEqual([BRANCH, "main"]);
    });

    it("judges the edit too when the checkout pushes to another repository than it fetches from", async () => {
      execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin("other")]);
      git(person(), "push", "--quiet", origin("other"), "main");
      git(clone(), "config", "remote.origin.pushurl", served.url("other.git"));

      const done = await run({ startFrom: start });

      expect(done.failure).toMatch(/refusing to push.*\.github\/workflows\/ci\.yml/);
      expect(remoteBranches("other")).toEqual(["main"]);
    });

    it.runIf(pipeline === "one repository")("does not push it for a person to see after a gate refused the change either", async () => {
      const done = await run({ startFrom: start, onStep: branchTakenBack, gateSays: "too big" });

      expect(done.failure).toContain("**The branch was not pushed**, on purpose: the change edits CI workflows");
      expect(remoteHead()).toBe(mainOf());
    });
  });

  it("refuses history its agent wrote over the commits it continued from", async () => {
    const start = personPushes("theirs.txt", "theirs\n");

    const done = await run({ startFrom: start, onStep: (path) => void git(path, "reset", "--quiet", "--soft", "HEAD~1") });

    expect(done.failure).toContain(`the branch no longer holds ${start}`);
    expect(remoteHead()).toBe(start);
  });

  // A run in several repositories pushes nothing it rejected, from base or not
  it("never rewinds the branch over a rejected change", async () => {
    const start = personPushes("theirs.txt", "theirs\n");

    const done = await run({ startFrom: start, gateSays: "too big" });

    expect(done.failure).toContain("too big");
    expect(forces(done.pushes)).toEqual([]);
    expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(start);
  });

  describe.runIf(pipeline === "one repository")("when a gate refused the change", () => {
    it("still pushes it for a person to see when the workflow edit in it is a person's own", async () => {
      const start = personPushes(".github/workflows/ci.yml", "on: push\n");

      await run({ startFrom: start, gateSays: "too big" });

      expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(start);
    });

    // BP-1315
    it("offers a change for a decision only without a commit somebody else made under it", async () => {
      const PROTECTED: SnapshotEntry = { key: "protected-paths", kind: "gate", name: "Protected files", gateKind: "protected-paths" };
      const openDecision = vi.fn<NonNullable<PipelineDeps["openDecision"]>>(async () => {});
      const over = { sequence: [IMPLEMENT, PROTECTED, PUSH, PR], gateSays: "it edits package.json", openDecision };
      let theirs = "";

      const mixed = await run({ ...over, onStep: (path) => void (theirs = commit(path, "theirs.txt", "a correction\n")) });
      expect(openDecision).not.toHaveBeenCalled();
      expect(mixed.failure).toContain(`It is not offered for a decision: the branch carries 1 commit(s) this run has no record of making (${theirs}).`);

      const own = await run(over);
      expect(openDecision).toHaveBeenCalledOnce();
      expect(own.failure).not.toContain("not offered");
    });

    it("says that the run changed nothing, and speaks of no work that is somewhere", async () => {
      for (const startFrom of [undefined, mainOf()]) {
        const done = await run({ startFrom, writes: {}, gateSays: "no tests" });

        expect(done.failure).toBe("no tests\n\nThe run changed nothing, so there was nothing to push.");
        expect(done.reporter.gateRejected.mock.calls[0][3]).toBe("");
      }
    });

    it("says so too when the tests it ran fail on base as well", async () => {
      const done = await run({ writes: {}, sequence: [IMPLEMENT, TESTS] });

      expect(done.reporter.redOnBase.mock.calls[0][3]).toBe("The run changed nothing, so there was nothing to push.");
      expect(remoteHead()).toBe("");
    });

    it("does not push history its agent wrote over the commits it continued from", async () => {
      const start = personPushes("theirs.txt", "theirs\n");

      const done = await run({ startFrom: start, gateSays: "too big", onStep: (path) => void git(path, "reset", "--quiet", "--soft", "HEAD~1") });

      expect(done.failure).toContain(`no longer holds ${start}`);
      expect(remoteBranches()).toEqual([BRANCH, "main"]);
      expect(remoteHead()).toBe(start);
    });
  });

  it("ends with the reason, and starts nothing from base, when the commit cannot be found", async () => {
    const done = await run({ startFrom: "d".repeat(40) });

    expect(done.disposition).toBe("start-unavailable");
    expect(done.reporter.startUnavailable).toHaveBeenCalledOnce();
    expect(done.failure).toContain("does not have that commit");
    expect(done.reporter.requeued).not.toHaveBeenCalled();
    expect(done.judged).toEqual([]);
    expect(remoteBranches()).toEqual(["main"]);
    for (const name of names) expect(git(clone(name), "worktree", "list").split("\n")).toHaveLength(1);
  });

  // BP-1300
  it("leaves no branch and says nothing over a commit of its own that was never pushed", async () => {
    await run({ writes: { ".github/workflows/ci.yml": "on: push\n" } });
    expect(git(clone(), "rev-list", "--count", `origin/main..${BRANCH}`)).toBe("1");
    expect(remoteBranches()).toEqual(["main"]);

    const done = await run();

    expect(done.notes).toEqual([]);
    expect(git(clone(), "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n")).toEqual([BRANCH, "main"]);
  });

  it("tells the task where an unpushed commit of a person's went, without a path of this machine", async () => {
    await run();
    git(clone(), "checkout", "--quiet", "--ignore-other-worktrees", BRANCH);
    const theirs = commit(clone(), "theirs.txt", "a correction\n");
    git(clone(), "checkout", "--quiet", "main");

    const done = await run();

    const kept = `bp-1/kept-${theirs.slice(0, 10)}`;
    expect(git(clone(), "rev-parse", kept)).toBe(theirs);
    expect(done.notes).toHaveLength(1);
    expect(done.notes[0]).toContain(`\`${kept}\``);
    expect(done.notes[0]).toContain("held a commit that the worker has no record of making and found on no branch of the remote");
    expect(done.notes[0]).not.toContain(dir);
    expect(done.notes[0].startsWith("api: ")).toBe(pipeline === "several repositories");
    expect(done.failure).toBe("");
  });
});
