import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ApiClient } from "./api.js";
import { createBaseTests } from "./base-tests.js";
import { createDelivery } from "./delivery.js";
import { collectDiff } from "./diff.js";
import { createRunner, Runner } from "./exec.js";
import { Executor } from "./executor.js";
import { PipelineDeps, RunDisposition, runTask } from "./pipeline.js";
import { runTaskInRepositories } from "./pipeline-several.js";
import { markOf } from "./picture-leak.js";
import { createPushedCommits } from "./pushed-commits.js";
import { createReporter, Reporter } from "./reporter.js";
import { StoppedByPerson } from "./run-stops.js";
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
const POLISH: SnapshotEntry = { ...IMPLEMENT, key: "polish", name: "Polish" };
const TESTS: SnapshotEntry = { key: "test-run", kind: "gate", name: "Tests", gateKind: "test-run" };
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

  function workspaceOf(name: string): Workspace & BaseAccess {
    return createWorkspace(
      workerConfig({ repoPath: clone(name), worktreeRoot: join(dir, "worktrees"), baseBranch: "main" }),
      createRunner(),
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
    over: { startFrom?: string; writes?: Record<string, string>; sequence?: SnapshotEntry[]; gateSays?: string; onStep?: (path: string) => void; into?: number; openDecision?: PipelineDeps["openDecision"]; picture?: string; asksAtStep?: number; signal?: AbortSignal; onTests?: (run: number) => void } = {},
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
    const recordRun = vi.fn<NonNullable<PipelineDeps["recordRun"]>>();
    let steps = 0;
    const executor: Executor = {
      execute: async ({ worktreePath, repositories, onPictures }) => {
        if (over.picture) onPictures?.([{ fileId: "6a9d0f0b5d781bded2cb9901", from: "description", path: "/tmp/p/picture-1.png", mark: markOf(Buffer.from(over.picture)) }]);
        const path = repositories?.[over.into ?? 0].path ?? worktreePath;
        for (const [file, text] of Object.entries(over.writes ?? { "agent.txt": "by the agent\n" })) {
          mkdirSync(dirname(join(path, file)), { recursive: true });
          writeFileSync(join(path, file), text);
        }
        over.onStep?.(path);
        steps += 1;
        if (steps === over.asksAtStep) {
          return { kind: "result", result: { status: "needs_answer", summary: "", filesChanged: [], testsAdded: [], blockedReason: "", question: { text: "Which database?" } } };
        }
        return { kind: "result", result: { status: "completed", summary: "Changed it.", filesChanged: [], testsAdded: [], blockedReason: "" } };
      },
    };
    const config = workerConfig({ repoPath: clone(), worktreeRoot: join(dir, "worktrees"), stateDir: join(dir, "state"), baseBranch: "main" });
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
          if (entry.gateKind === "test-run") {
            tested.push(readdirSync(worktreePath).filter((file) => file !== ".git"));
            over.onTests?.(tested.length);
            return { ok: false, reason: "a test failed", suite: { code: 1, tests: ["a test"], lines: new Map(), fingerprint: "", lastLines: [] } };
          }
          return { ok: over.gateSays === undefined, reason: over.gateSays ?? "" };
        },
      })) as PipelineDeps["gateFor"],
      runner,
      gitPath,
      recordRun,
      baseTests: createBaseTests(),
      signal: over.signal,
    };
    const base = claimedTask({ projectId: "p1", taskKey: "BP-1", taskNumber: 1 });
    const task: ClaimedTask = { ...base, agent: { ...base.agent, sequence: over.sequence ?? [IMPLEMENT, SIZE, PUSH, PR] } };
    const delivery = (name: string) => (used: Runner) => createDelivery(used, gitPath, gh, "main", undefined, record(name));

    let disposition: RunDisposition;
    if (pipeline === "one repository") {
      const workspace = workspaceOf("api");
      disposition = await runTask(
        { ...shared, workspace, base: workspace, startFrom: over.startFrom, openDecision: over.openDecision, createDelivery: delivery("api"), quarantineProject: () => {} },
        task,
      );
    } else {
      disposition = await runTaskInRepositories(
        {
          ...shared,
          quarantineCheckout: () => {},
          repositories: names.map((name) => {
            const workspace = workspaceOf(name);
            return {
              id: name,
              name,
              remote: served.url(`${name}.git`),
              config: workerConfig({ repoPath: clone(name), worktreeRoot: join(dir, "worktrees"), baseBranch: "main" }),
              workspace,
              base: workspace,
              startFrom: name === "api" ? over.startFrom : undefined,
              createDelivery: delivery(name),
            };
          }),
        },
        task,
      );
    }
    const refused = reporter.gateRejected.mock.calls[0];
    const failure = reporter.failed.mock.calls[0]?.[1] ?? reporter.startUnavailable.mock.calls[0]?.[1] ?? [refused?.[2], refused?.[5]].filter(Boolean).join("\n\n");
    return { disposition, reporter, pushes, judged, tested, failure, record: recordRun.mock.calls[0]?.[1], notes: reporter.noted.mock.calls.map((call) => call[1]), pr: existsSync(join(dir, "gh.log")) ? readFileSync(join(dir, "gh.log"), "utf8") : "" };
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

    it("pushes it aside too when a person's unpushed commit is on top of it", async () => {
      const top = commitInClone(await workersOwn(), "on-top.txt");
      replacedBySomebody();

      const done = await run({ startFrom: top, ...addsNothing() });

      expect(remoteHead(`${BRANCH}-2`)).toBe(top);
      expect(done.failure).toContain(`\`${BRANCH}-2\``);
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

    it.runIf(pipeline === "one repository")("names the commit, wherever it is, when a gate refused the change", async () => {
      const made = await workersOwn();
      replacedBySomebody();
      const refused = { writes: {}, gateSays: "too big" };

      const own = await run({ startFrom: made, ...refused });
      expect(remoteHead(`${BRANCH}-2`)).toBe(made);
      expect(own.notes.join()).toContain(`\`${BRANCH}-2\``);
      expect(own.failure).not.toContain("nothing to push");

      const again = await run({ startFrom: made, ...refused });
      expect(again.failure).toContain(`there was nothing to push: this run added nothing to \`${made.slice(0, 10)}\`, and`);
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
    await run({ sequence: [IMPLEMENT, SIZE, PUSH, PR], gateSays: "too big" });
    const made = git(clone(), "rev-parse", BRANCH);
    git(origin(), "update-ref", "-d", `refs/heads/${BRANCH}`);

    const done = await run({ startFrom: made, writes: {} });

    expect(done.failure).toBe("");
    expect(remoteHead()).toBe(made);
  });

  it.each([
    ["delivered", undefined],
    ["refused by a gate after its pull request", "too big"],
  ])("records the commit it continued from as the one delivered when the agent added none and the run was %s", async (_, gateSays) => {
    await run();
    const made = git(clone(), "rev-parse", BRANCH);
    git(origin(), "update-ref", "-d", `refs/heads/${BRANCH}`);

    const done = await run({ startFrom: made, writes: {}, sequence: [IMPLEMENT, PUSH, PR, SIZE], gateSays });

    expect(done.record?.pullRequests).toEqual([{ url: "https://github.com/acme/api/pull/7", commit: made, checks: [{ name: SIZE.name, result: gateSays === undefined ? "passed" : "refused" }] }]);
  });

  it("records the commit it continued from as what it pushed, with what the gate said of it, when no pull request was opened", async () => {
    await run();
    const made = git(clone(), "rev-parse", BRANCH);
    git(origin(), "update-ref", "-d", `refs/heads/${BRANCH}`);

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

  // BP-1278
  describe("when a person stops it from the task", () => {
    async function stopped(over: Omit<Parameters<typeof run>[0] & object, "signal"> & { atStep?: number; atTests?: number }) {
      const controller = new AbortController();
      const stop = () => controller.abort(new StoppedByPerson("Ann"));
      let steps = 0;
      const done = await run({
        ...over,
        onStep: (path) => {
          over.onStep?.(path);
          if (++steps === over.atStep) stop();
        },
        onTests: (each) => { if (each === over.atTests) stop(); },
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
      await run();
      const made = git(clone(), "rev-parse", BRANCH);
      git(origin(), "update-ref", "-d", `refs/heads/${BRANCH}`);
      return made;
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

    it("says nothing of base when the stop lands while its tests run there, and pushes the change", async () => {
      const done = await stopped({ sequence: [IMPLEMENT, TESTS, PUSH], atTests: 2 });

      expect(done.tested).toHaveLength(2);
      expect(subjects(`main..${BRANCH}`)).toHaveLength(1);
      expect(done.record?.pushedCommits).toEqual([{ ...repository, commit: remoteHead(), checks: [{ name: TESTS.name, result: "refused" }] }]);
      expect(worktrees()).toEqual(names.map(() => 0));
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
    if (pipeline === "one repository") expect(git(origin(), "rev-parse", `${BRANCH}~1`)).toBe(start);
    else expect(remoteHead()).toBe(start);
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
      expect(mixed.failure).toContain(`It is not offered for a decision: the branch carries 1 commit(s) this run did not make (${theirs}).`);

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
