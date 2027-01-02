import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ApiClient } from "./api.js";
import { createBaseTests } from "./base-tests.js";
import { type DecisionSettlement } from "./api.js";
import { createMarkerStore, openDecision, settleDecisions, sha256 } from "./decisions.js";
import { createDelivery } from "./delivery.js";
import { collectDiff } from "./diff.js";
import { createRunner, Runner } from "./exec.js";
import { Executor, StepBrief } from "./executor.js";
import { createKeptWorks, withKeptWork } from "./kept-work.js";
import { PipelineDeps, runTask } from "./pipeline.js";
import { runTaskInRepositories, SeveralRepositoriesDeps } from "./pipeline-several.js";
import { createPushedCommits } from "./pushed-commits.js";
import { createReporter } from "./reporter.js";
import { IMPORTS_UNREAD, protectedPathsGate } from "./gates/protected-paths.js";
import { wasSentBack } from "./sent-back.js";
import { StoppedByPerson } from "./run-stops.js";
import { ClaimedTask, DiffStats, ExecutionResult, GateResult, LastQuestion, SnapshotEntry } from "./types.js";
import { createWorkspace } from "./workspace.js";
import { workerConfig } from "./__fixtures__/config.js";
import { serveRepositories } from "./__fixtures__/git-daemon.js";
import { claimedTask } from "./__fixtures__/task.js";
import { installedToolPath } from "./__fixtures__/tool-paths.js";

const gitPath = installedToolPath("git");
const OWN = "bp-1/worker";
const URL = "https://github.com/acme/api/pull/7";

const LOOK: SnapshotEntry = { key: "read", kind: "step", name: "Look around", prompt: "look", capability: "read-only" };
const IMPLEMENT: SnapshotEntry = { key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit" };
const SIZE: SnapshotEntry = { key: "diff-size", kind: "gate", name: "Size", gateKind: "diff-size" };
const TESTS: SnapshotEntry = { key: "test-run", kind: "gate", name: "Tests", gateKind: "test-run" };
const PROTECTED: SnapshotEntry = { key: "protected-paths", kind: "gate", name: "Protected files", gateKind: "protected-paths" };
const PUSH: SnapshotEntry = { key: "push", kind: "step", name: "Push", deterministic: true };
const PR: SnapshotEntry = { key: "pull-request", kind: "step", name: "Pull request", deterministic: true };

const COLUMNS = [
  { id: "todo", role: "approved" },
  { id: "in_progress", role: "active" },
  { id: "in_review", role: "review" },
  { id: "done", role: "done" },
];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "Jan", GIT_AUTHOR_EMAIL: "jan@example.com", GIT_COMMITTER_NAME: "Jan", GIT_COMMITTER_EMAIL: "jan@example.com" },
  }).trim();
}

/** BP-1269. Real clones, worktrees, commits and pushes; only the agent, `gh` and the board are stood in for. */
describe("a run that corrects an open pull request", () => {
  let dir: string;
  let served: Awaited<ReturnType<typeof serveRepositories>>;
  let gh: string;

  const clone = () => join(dir, "api");
  const origin = () => join(dir, "api.git");
  const person = () => join(dir, "person");
  const branches = () => git(origin(), "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n");
  const head = (branch = OWN) => git(origin(), "rev-parse", `refs/heads/${branch}`);
  const subjects = (range: string) => git(origin(), "log", "--format=%s", "--reverse", range).split("\n").filter(Boolean);
  const calls = () => (existsSync(join(dir, "gh.log")) ? readFileSync(join(dir, "gh.log"), "utf8") : "");
  /** What GitHub says of the pull request; its head is always what the branch holds. */
  const github = (said: Partial<Record<"state" | "branch" | "base" | "fork" | "auto" | "stuck" | "down", string>>) => {
    for (const [name, value] of Object.entries(said)) writeFileSync(join(dir, `pr-${name}`), value);
  };

  function commit(file: string, text: string): string {
    mkdirSync(dirname(join(person(), file)), { recursive: true });
    writeFileSync(join(person(), file), text);
    git(person(), "add", "--all");
    git(person(), "commit", "--quiet", "-m", `${file} by Jan`);
    return git(person(), "rev-parse", "HEAD");
  }
  function onBranch(branch: string): void {
    git(person(), "fetch", "--quiet", "origin");
    git(person(), "checkout", "--quiet", "-B", branch, branches().includes(branch) ? `origin/${branch}` : "origin/main");
  }
  function personPushes(file: string, text: string, branch = OWN): string {
    onBranch(branch);
    const made = commit(file, text);
    git(person(), "push", "--quiet", "origin", branch);
    return made;
  }

  function personLinks(file: string, target: string, branch = OWN): void {
    onBranch(branch);
    mkdirSync(dirname(join(person(), file)), { recursive: true });
    symlinkSync(target, join(person(), file));
    git(person(), "add", "--all");
    git(person(), "commit", "--quiet", "-m", "a link");
    git(person(), "push", "--quiet", "origin", branch);
  }

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bp1269-run-")));
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin()]);
    execFileSync("git", ["init", "--quiet", "-b", "main", person()]);
    commit("a.txt", "base\n");
    git(person(), "push", "--quiet", origin(), "main");
    served = await serveRepositories(dir, "api.git");
    git(person(), "remote", "add", "origin", served.url("api.git"));
    execFileSync("git", ["clone", "--quiet", served.url("api.git"), clone()], { stdio: "pipe" });
    gh = join(dir, "gh");
    writeFileSync(
      gh,
      `#!/bin/sh
cd "${dir}"
printf '%s ' "$@" >> gh.log; echo >> gh.log
case "$*" in
  *headRefOid*)
    [ -s pr-down ] && { echo "could not resolve host" >&2; exit 1; }
    branch=$(cat pr-branch)
    now=$(cat "api.git/refs/heads/$branch" 2>/dev/null || cat pr-last 2>/dev/null || echo ${"0".repeat(40)})
    echo "$now" > pr-last
    printf '{"state":"%s","headRefOid":"%s","headRefName":"%s","baseRefName":"%s","isCrossRepository":%s,"autoMergeRequest":%s}' "$(cat pr-state)" "$now" "$branch" "$(cat pr-base)" "$(cat pr-fork)" "$(cat pr-auto)" ;;
  *--disable-auto*)
    [ -s pr-stuck ] && { echo "must have admin rights" >&2; exit 1; }
    printf null > pr-auto ;;
  *"--json body"*) echo '{"body":"What it does."}' ;;
  *) echo ${URL} ;;
esac
`,
    );
    chmodSync(gh, 0o755);
    github({ state: "OPEN", branch: OWN, base: "main", fork: "false", auto: "null" });
  });
  afterEach(() => {
    served.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const stored = (name: string) => ({
    read: () => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : ""),
    write: (text: string) => writeFileSync(join(dir, name), text),
  });
  const record = (sentBack = false) => createPushedCommits(stored("pushed-commits.json"), () => {})("acme/api", sentBack);
  const keptWorks = () => createKeptWorks(stored("kept-work.json"), () => {});

  interface Over {
    corrects?: string | null;
    sequence?: SnapshotEntry[];
    writes?: Record<string, string>;
    onStep?: (entry: StepBrief, worktree: string) => void;
    says?: Partial<ExecutionResult>;
    judges?: (entry: SnapshotEntry, files: string[], head: string) => GateResult;
    task?: Partial<ClaimedTask>;
    openDecision?: PipelineDeps["openDecision"];
    collected?: (diff: DiffStats, baseSha: string) => DiffStats;
    /** The call of the agent that ends with a question. */
    asksAt?: number;
    signal?: AbortSignal;
    remote?: string;
    /** Failed CI sent it back and not a person: the commit it failed on. */
    round?: string;
    followUp?: boolean;
  }

  const asked: Over = { says: { status: "needs_answer", question: { text: "Which one?" } } };

  async function run({ corrects = URL, sequence = [IMPLEMENT, SIZE, PUSH, PR], writes = { "agent.txt": "by the agent\n" }, onStep, says, judges, task: about, openDecision, collected = (diff) => diff, asksAt, signal, remote = "https://github.com/acme/api.git", round, followUp }: Over = {}) {
    const pushes: string[][] = [];
    const real = createRunner();
    const runner: Runner = {
      run: (command, args, options) => {
        if (args.includes("push")) pushes.push(args);
        return real.run(command, args, options);
      },
    };
    const ran: string[] = [];
    const briefs: StepBrief[] = [];
    const executor: Executor = {
      execute: async ({ worktreePath, brief }) => {
        ran.push(brief.prompt);
        briefs.push(brief);
        if (brief.capability === "edit") {
          for (const [file, text] of Object.entries(writes)) {
            mkdirSync(dirname(join(worktreePath, file)), { recursive: true });
            writeFileSync(join(worktreePath, file), text);
          }
        }
        onStep?.(brief, worktreePath);
        return { kind: "result", result: { status: "completed", summary: "Changed it.", filesChanged: [], testsAdded: [], blockedReason: "", ...says, ...(ran.length === asksAt ? asked.says : {}) } };
      },
    };
    const comments: string[] = [];
    const moves: unknown[][] = [];
    const api = {
      comment: vi.fn(async (_project: string, _task: string, body: string) => void comments.push(body)),
      setStatus: vi.fn(async (...args: unknown[]) => void moves.push(args.slice(2))),
      release: vi.fn(async (...args: unknown[]) => void moves.push(["released", args[2]])),
      question: vi.fn(async () => {}),
      statusIds: async () => ({ approved: "todo", review: "in_review", done: "done" }),
    } as unknown as ApiClient;
    const config = workerConfig({ repoPath: clone(), worktreeRoot: join(dir, "worktrees"), stateDir: join(dir, "state"), baseBranch: "main" });
    const judged: { gate: string; files: string[] }[] = [];
    const recordRun = vi.fn<PipelineDeps["recordRun"]>();
    const base = claimedTask({ projectId: "p1", taskKey: "BP-1", taskNumber: 1 });
    const claimed: ClaimedTask = { ...base, sentBack: corrects === null ? null : { pullRequest: corrects, ...(round ? { round: { head: round, failed: [{ name: "test", url: null, job: 2 }] } } : {}) }, ...about, agent: { ...base.agent, sequence, ...(followUp ? { followUp } : {}) } };
    const task = withKeptWork(claimed, keptWorks().of(claimed.taskId), Date.now());
    const workspace = createWorkspace(config, createRunner(), gitPath, () => ({}), served.url("api.git"), { name: "worker", email: "worker@example.com" }, undefined, undefined, record(wasSentBack(task)));
    const followed: unknown[] = [];
    const deps: PipelineDeps = {
      config,
      api,
      boardColumns: async () => COLUMNS,
      createReporter: (client, statusIds) => createReporter(client, statusIds, () => {}),
      executor,
      collectDiff: async (used, path, baseSha) => collected(await collectDiff(used, gitPath, path, baseSha, wasSentBack(task)), baseSha),
      gateFor: (entry) => ({
        name: entry.name,
        run: async (context) => {
          const { diff, worktreePath } = context;
          judged.push({ gate: entry.key, files: [...diff.changedFiles].sort() });
          if (judges) return judges(entry, diff.changedFiles, git(worktreePath, "rev-parse", "HEAD")) ?? { ok: true, reason: "" };
          return entry === PROTECTED ? protectedPathsGate().run(context) : { ok: true, reason: "" };
        },
      }),
      runner,
      gitPath,
      recordRun,
      baseTests: createBaseTests(),
      workspace,
      base: { ...workspace, remote },
      keptWorks: keptWorks(),
      openDecision,
      signal,
      madeHere: (branch) => record().made(branch),
      failedCi: async (prUrl, its) => `What failed on ${prUrl}: ${its.failed.map(({ name }) => name).join()}`,
      follow: (delivered) => void followed.push(delivered),
      quarantineProject: () => {},
      createDelivery: (used) => createDelivery(used, gitPath, gh, "main", undefined, record(wasSentBack(task))),
    };
    const disposition = await runTask(deps, task);
    return { disposition, pushes, ran, briefs, judged, comments, moves, said: comments.join("\n---\n"), record: recordRun.mock.calls[0]?.[1], records: recordRun.mock.calls.length, deps, task, followed };
  }
  const forced = (pushes: string[][]) => pushes.flat().filter((arg) => arg.startsWith("--force") || arg === "-f" || arg.startsWith("+"));
  const failing = (tests: string[]): GateResult => ({ ok: false, reason: "a test failed", suite: { code: 1, tests, lines: new Map(), fingerprint: "", lastLines: [] } });

  it("adds commits to the same pull request in four rounds, and every earlier commit stays", async () => {
    await run({ corrects: null });
    const first = head();
    const heads = [first];
    for (const round of ["two", "three", "four"]) {
      const done = await run({ writes: { [`${round}.txt`]: round } });
      expect(done.said).toBe(`Added commits to ${URL} for review. The worker did not merge it.\n\nChanged it.`);
      expect(done.moves).toEqual([["in_review"]]);
      expect(done.record).toMatchObject({ outcome: "delivered", pullRequests: [{ url: URL, commit: head() }] });
      expect(forced(done.pushes)).toEqual([]);
      heads.push(head());
    }
    expect(git(origin(), "rev-list", "--reverse", `main..${OWN}`).split("\n")).toEqual(heads);
    expect(branches()).toEqual([OWN, "main"]);
    expect(calls().match(/^pr create/gm)).toHaveLength(1);
  });

  it("starts from what the pull request holds now, judges all of it, and marks the commit as an agent's", async () => {
    await run({ corrects: null });
    const theirs = personPushes("theirs.txt", "theirs\n");

    const done = await run({ writes: { "more.txt": "more\n" } });

    expect(git(origin(), "rev-parse", `${OWN}~1`)).toBe(theirs);
    expect(done.judged).toEqual([{ gate: "diff-size", files: ["agent.txt", "more.txt", "theirs.txt"] }]);
    expect(git(origin(), "log", "-1", "--format=%B", OWN)).toBe("BP-1: implement\n\nWritten by an agent and committed by its Board Planner worker.");
    expect(done.briefs[0].correctedFiles?.sort()).toEqual(["agent.txt", "theirs.txt"]);

    // And then from base, which must not take the person's commit off the branch
    const corrected = head();
    const again = await run({ corrects: null });
    expect(head()).toBe(corrected);
    expect(again.said).toContain(`\`${OWN}-2\``);
  });

  it.each(["feature/invoices", `${OWN}-2`])("adds to the pull request's own branch, here %s", async (branch) => {
    const theirs = personPushes("theirs.txt", "theirs\n", branch);
    github({ branch });

    await run();
    await run({ writes: { "second.txt": "second\n" } });

    expect(subjects(`main..${branch}`)).toEqual(["theirs.txt by Jan", "BP-1: implement", "BP-1: implement"]);
    expect(git(origin(), "rev-parse", `${branch}~2`)).toBe(theirs);
    expect(branches()).toEqual([branch, "main"].sort());
  });

  it("goes on from a merge of the base branch, and judges only what the pull request changes", async () => {
    await run({ corrects: null });
    personPushes("main.txt", "main moved on\n", "main");
    onBranch(OWN);
    git(person(), "merge", "--quiet", "--no-edit", "origin/main");
    git(person(), "push", "--quiet", "origin", OWN);

    const done = await run({ writes: { "more.txt": "more\n" } });

    expect(done.judged).toEqual([{ gate: "diff-size", files: ["agent.txt", "more.txt"] }]);
    expect(done.record?.outcome).toBe("delivered");
  });

  it("pushes over nothing that came during the run, and says where its work went", async () => {
    await run({ corrects: null });
    let theirs = "";

    const done = await run({ writes: { "more.txt": "more\n" }, onStep: () => (theirs = personPushes("theirs.txt", "theirs\n")) });

    expect(head()).toBe(theirs);
    expect(subjects(`main..${OWN}-2`)).toEqual(["BP-1: implement", "BP-1: implement"]);
    expect(done.said).toContain(`This run's work is on \`${OWN}-2\` and not on ${URL}: \`${OWN}\` on the remote is at \`${theirs.slice(0, 10)}\``);
    expect(done.said).toContain("by Jan");
    expect(done.record?.outcome).toBe("failed");
  });

  it("does not bring back a commit of its own that somebody took off the pull request during the run", async () => {
    await run({ corrects: null });
    const first = head();
    await run({ writes: { "more.txt": "more\n" } });

    const done = await run({
      writes: { "third.txt": "third\n" },
      onStep: () => {
        git(person(), "fetch", "--quiet", "origin");
        git(person(), "push", "--quiet", "--force", "origin", `${first}:refs/heads/${OWN}`);
      },
    });

    expect(head()).toBe(first);
    expect(branches()).toEqual([OWN, "main"]);
    expect(done.said).toMatch(/was not pushed and is kept on `bp-1\/kept-\w{10}`, in the clone on this worker's machine: `bp-1\/worker` on the remote is at `\w{10}` and no longer holds `\w{10}`, which a push would put back/);
    expect(git(clone(), "log", "-1", "--format=%s", "--", "third.txt")).toBe("");
    expect(git(clone(), "ls-tree", "--name-only", keptIn(done.said))).toContain("third.txt");
  });

  const keptIn = (said: string) => /kept on `(bp-1\/kept-\w{10})`/.exec(said)![1];
  const takenBackTo = (commit: string) => {
    git(person(), "fetch", "--quiet", "origin");
    git(person(), "push", "--quiet", "--force", "origin", `${commit}:refs/heads/${OWN}`);
  };

  it("does not bring back what it pushed itself and somebody took off before it pushed again", async () => {
    await run({ corrects: null });
    const first = head();
    let edits = 0;

    const done = await run({
      sequence: [IMPLEMENT, PUSH, { ...IMPLEMENT, key: "finish", name: "Finish" }, PUSH],
      onStep: (_, worktree) => {
        edits += 1;
        writeFileSync(join(worktree, `edit-${edits}.txt`), "x\n");
        if (edits === 2) {
          expect(head()).not.toBe(first);
          takenBackTo(first);
        }
      },
    });

    expect(edits).toBe(2);
    expect(head()).toBe(first);
    expect(branches()).toEqual([OWN, "main"]);
    expect(git(clone(), "ls-tree", "--name-only", keptIn(done.said))).toContain("edit-2.txt");
  });

  it("does not bring it back through a repair either", async () => {
    await run({ corrects: null });
    const first = head();
    await run({ writes: { "more.txt": "more\n" } });
    const refusals: GateResult[] = [{ ok: false, reason: "too big", repairable: true }];
    let edits = 0;

    const done = await run({
      writes: {},
      onStep: (_, worktree) => {
        edits += 1;
        writeFileSync(join(worktree, `edit-${edits}.txt`), "x\n");
        if (edits === 2) takenBackTo(first);
      },
      judges: () => refusals.shift() ?? { ok: true, reason: "" },
    });

    expect(edits).toBe(2);
    expect(head()).toBe(first);
    expect(branches()).toEqual([OWN, "main"]);
    expect(git(clone(), "ls-tree", "--name-only", keptIn(done.said))).toContain("edit-2.txt");
  });

  it.each([
    ["merged", "MERGED"],
    ["closed", "CLOSED"],
  ])("leaves a pull request that was %s during the run alone", async (said, state) => {
    await run({ corrects: null });
    const before = head();

    const done = await run({ writes: { "more.txt": "more\n" }, onStep: () => github({ state }) });

    expect(head()).toBe(before);
    expect(done.said).toContain(`on \`${OWN}-2\` and not on ${URL}: it was ${said} meanwhile`);
  });

  it.each([
    ["merged", "MERGED", false],
    ["merged and its branch deleted", "MERGED", true],
    ["closed", "CLOSED", false],
  ])("keeps what somebody took off in the clone too where the pull request was then %s", async (_, state, deleted) => {
    await run({ corrects: null });
    const first = head();
    await run({ writes: { "more.txt": "more\n" } });

    const done = await run({
      writes: { "third.txt": "third\n" },
      onStep: () => {
        takenBackTo(first);
        github({ state });
        if (!deleted) return;
        git(origin(), "update-ref", "refs/pull/7/head", first);
        git(origin(), "branch", "--quiet", "-D", OWN);
        writeFileSync(join(dir, "pr-last"), first);
      },
    });

    expect(branches()).toEqual(deleted ? ["main"] : [OWN, "main"]);
    expect(git(clone(), "ls-tree", "--name-only", keptIn(done.said))).toContain("third.txt");
  });

  it("names the branch it keeps work on after the task, whatever the pull request's own is called", async () => {
    const first = personPushes("theirs.txt", "theirs\n", "invoices");
    personPushes("secret.txt", "secret\n", "invoices");
    github({ branch: "invoices" });
    git(clone(), "branch", "invoices", "main");

    const done = await run({ onStep: () => git(person(), "push", "--quiet", "--force", "origin", `${first}:refs/heads/invoices`) });

    expect(git(clone(), "ls-tree", "--name-only", keptIn(done.said))).toContain("agent.txt");
    expect(done.said).not.toContain("git branch failed");
  });

  describe("a refused change a person accepts afterwards", () => {
    const AUTO = '{"mergeMethod":"SQUASH"}';
    const markers = () => createMarkerStore(join(dir, "state"));

    /** The run that was refused, and what the next pass of the worker does with the accepted change. */
    async function held(over: Over = {}) {
      let patch = "";
      const done = await run({
        sequence: [IMPLEMENT, PROTECTED, PUSH, PR],
        writes: { "package.json": "{}\n" },
        judges: (entry) => ({ ok: entry.gateKind !== "protected-paths", reason: "no" }),
        ...over,
        openDecision: async (input) => {
          patch = input.diff.patch;
          await openDecision({ markers: markers(), api: { createDecision: async () => {} }, scrub: (text) => text }, { ...input, baseBranch: "main" });
        },
      });
      const { commit, corrects } = markers().read("BP-1")!;
      expect(corrects).toMatchObject({ prUrl: URL, branch: OWN });
      const accept = async ({ told = true }: { told?: boolean } = {}) => {
        const settled: DecisionSettlement[] = [];
        const notes: string[] = [];
        await settleDecisions(
          {
            markers: markers(),
            contextFor: async () => ({
              worktreeRoot: done.deps.config.worktreeRoot, destroyWorktree: async () => {}, delivery: done.deps.createDelivery(createRunner(), "main"),
              runner: createRunner(), gitPath, collectDiff: (used, path, baseSha) => collectDiff(used, gitPath, path, baseSha),
            }),
            settle: async (each) => Boolean(settled.push(each)) && told,
            note: (_, body) => void notes.push(body),
            log: () => {},
          },
          [{ taskId: done.task.taskId, projectId: "p1", taskKey: "BP-1", title: "t", commit, patchSha256: sha256(patch), state: "accepted", attempts: 0, decidedAt: new Date().toISOString() }],
          Date.now(),
          () => Date.now() + 60 * 60_000,
        );
        return { state: settled[0]?.state, error: settled[0]?.error ?? "", prUrl: settled[0]?.prUrl, notes };
      };
      return { commit, accept };
    }

    it("goes on the same pull request", async () => {
      await run({ corrects: null });
      const { commit, accept } = await held();
      const before = calls().match(/^pr create/gm)?.length;

      expect(await accept()).toEqual({ state: "delivered", error: "", prUrl: URL, notes: [] });
      expect(head()).toBe(commit);
      expect(calls().match(/^pr create/gm)?.length).toBe(before);
    });

    it("does not bring back what somebody took off before it was accepted", async () => {
      await run({ corrects: null });
      const first = head();
      personPushes("secret.txt", "secret\n");
      const { accept } = await held();
      takenBackTo(first);

      const { state, error } = await accept();

      expect(state).toBe("refused");
      expect(head()).toBe(first);
      expect(branches()).toEqual([OWN, "main"]);
      expect(git(clone(), "ls-tree", "--name-only", keptIn(error))).toContain("package.json");
    });

    it("does not bring back what this run had pushed itself before it was refused", async () => {
      await run({ corrects: null });
      const first = head();
      const { accept } = await held({
        sequence: [IMPLEMENT, PUSH, { ...IMPLEMENT, key: "again", prompt: "again" }, PROTECTED, PUSH, PR],
        onStep: ({ prompt }, worktree) => prompt === "again" && writeFileSync(join(worktree, "again.txt"), "again\n"),
      });
      expect(head()).not.toBe(first);
      takenBackTo(first);

      expect((await accept()).state).toBe("refused");
      expect(head()).toBe(first);
      expect(branches()).toEqual([OWN, "main"]);
    });

    it("turns auto-merge off before its push and says so, and pushes beside where it cannot", async () => {
      await run({ corrects: null });
      const before = head();
      const { commit, accept } = await held();
      github({ auto: AUTO, stuck: "yes" });
      const refused = await accept();
      expect(refused).toMatchObject({ state: "refused", notes: [] });
      expect(refused.error).toContain("auto-merge is on for it and could not be turned off");
      expect(head()).toBe(before);

      github({ stuck: "" });
      const { state, notes } = await accept();
      expect(state).toBe("delivered");
      expect(notes).toEqual([`Auto-merge was on for ${URL}. The worker turned it off before pushing the accepted change to it, and leaves it off.`]);
      expect(readFileSync(join(dir, "pr-auto"), "utf8")).toBe("null");
      expect(head()).toBe(commit);
    });

    it.each([["merged", "MERGED"], ["closed", "CLOSED"]])("is not called delivered where the pull request was %s before", async (said, state) => {
      await run({ corrects: null });
      const before = head();
      const { accept } = await held();
      github({ state });

      const settled = await accept();

      expect(settled.state).toBe("refused");
      expect(settled.error).toContain(`not on ${URL}: it was ${said} meanwhile`);
      expect(head()).toBe(before);
    });

    it("is called delivered once the board can be told, also where the pull request was merged with it since and its branch deleted", async () => {
      await run({ corrects: null });
      const { accept } = await held();
      await accept({ told: false });
      github({ state: "MERGED" });
      expect((await accept({ told: false })).state).toBe("delivered");

      git(origin(), "update-ref", "refs/pull/7/head", head());
      await accept({ told: false });
      git(origin(), "branch", "--quiet", "-D", OWN);
      expect((await accept()).state).toBe("delivered");
      expect(branches()).toEqual(["main"]);
    });

    it("is not put back by a retry where somebody took it off since", async () => {
      await run({ corrects: null });
      const before = head();
      const { accept } = await held();
      await accept({ told: false });
      expect(head()).not.toBe(before);
      takenBackTo(before);

      expect((await accept()).state).toBe("refused");
      expect(head()).toBe(before);
      expect(branches()).toEqual([OWN, "main"]);
    });
  });

  it("does not make the branch of a merged pull request again", async () => {
    await run({ corrects: null });

    const done = await run({
      writes: { "more.txt": "more\n" },
      onStep: () => git(person(), "push", "--quiet", "origin", "--delete", OWN),
    });

    expect(branches()).toEqual([`${OWN}-2`, "main"]);
    expect(done.said).toContain("is no longer on the remote");
  });

  it("takes the newer commit where one came before it had written anything", async () => {
    await run({ corrects: null });
    let theirs = "";

    const done = await run({
      sequence: [LOOK, IMPLEMENT, SIZE, PUSH, PR],
      writes: { "more.txt": "more\n" },
      onStep: ({ capability }) => {
        if (capability === "read-only" && !theirs) theirs = personPushes("theirs.txt", "theirs\n");
      },
    });

    expect(git(origin(), "rev-parse", `${OWN}~1`)).toBe(theirs);
    expect(branches()).toEqual([OWN, "main"]);
    expect(done.ran).toEqual(["look", "look", "make the change"]);
    expect(done.records).toBe(1);
  });

  it("begins again once only, so that a busy pull request cannot hold it up", async () => {
    await run({ corrects: null });
    let pushed = 0;

    const done = await run({
      sequence: [LOOK, IMPLEMENT, SIZE, PUSH, PR],
      onStep: ({ capability }) => {
        if (capability === "read-only") personPushes(`theirs-${(pushed += 1)}.txt`, "theirs\n");
      },
      writes: { "more.txt": "more\n" },
    });

    expect(pushed).toBe(2);
    expect(done.said).toContain(`\`${OWN}-2\``);
  });

  it.each([
    ["merged", "MERGED"],
    ["closed", "CLOSED"],
  ] as const)("runs nothing for a pull request that is %s, and says what to do", async (said, state) => {
    await run({ corrects: null });
    github({ state });

    const done = await run();

    expect(done.disposition).toBe("start-unavailable");
    expect(done.ran).toEqual([]);
    expect(done.said).toContain(`${URL} is ${said}, so nothing can be added to it`);
    expect(done.moves).toEqual([["in_review", { refundAttempt: true }]]);
    expect(done.record).toMatchObject({ outcome: "failed", pullRequestGone: { url: URL, state: said } });
  });

  it.each([
    ["from a fork", { fork: "true" }, "comes from a fork"],
    ["into another branch", { base: "release" }, "goes into `release`"],
    ["in another repository", {}, "is not in the repository this project's work goes to", "https://github.com/acme/web"],
    ["where the project's own address cannot be read", {}, "This project's repository address cannot be read", "file:///srv/api.git"],
  ] as [string, Parameters<typeof github>[0], string, string?][])("refuses a pull request %s", async (_, said, why, remote) => {
    await run({ corrects: null });
    github(said);

    const done = await run({ remote });

    expect(done.ran).toEqual([]);
    expect(done.said).toContain(why);
    expect(done.record).not.toHaveProperty("pullRequestGone");
  });

  it("does not start over from base where the board's pull request cannot be read, and tries again later where GitHub is down", async () => {
    await run({ corrects: null });
    const before = head();

    const unnamed = await run({ corrects: "" });
    expect(unnamed.disposition).toBe("start-unavailable");
    github({ down: "yes" });
    const down = await run();

    expect(down.moves).toEqual([["released", { refund: false }]]);
    expect([...unnamed.ran, ...down.ran]).toEqual([]);
    expect(head()).toBe(before);
  });

  it("turns auto-merge off before its agent starts, and says so", async () => {
    await run({ corrects: null });
    github({ auto: '{"enabledAt":"2027-01-01"}' });
    let atStart = "";

    const done = await run({ writes: { "more.txt": "more\n" }, onStep: () => (atStart = readFileSync(join(dir, "pr-auto"), "utf8")) });

    expect(atStart).toBe("null");
    expect(done.comments[0]).toBe(`Auto-merge was on for ${URL}. The worker turned it off before correcting it, and leaves it off.`);
    expect(done.record?.outcome).toBe("delivered");
  });

  it("runs nothing and pushes nothing where auto-merge cannot be turned off", async () => {
    await run({ corrects: null });
    github({ auto: '{"enabledAt":"2027-01-01"}', stuck: "yes" });

    const done = await run();

    expect(done.ran).toEqual([]);
    expect(done.pushes).toEqual([]);
    expect(done.said).toContain("could not be turned off");
    expect(done.said).toContain("must have admin rights");
  });

  it("ends as unchanged before any check where the agent changed nothing", async () => {
    await run({ corrects: null });
    const before = head();

    const done = await run({ writes: {}, says: { summary: "It already does that." } });

    expect(done.judged).toEqual([]);
    expect(done.pushes).toEqual([]);
    expect(head()).toBe(before);
    expect(done.said).toBe(`The agent changed nothing, so no commit was added to ${URL} and no check was run. What it said:\n\nIt already does that.`);
    expect(done.record).toMatchObject({ outcome: "unchanged", detail: URL });
    expect(done.moves).toEqual([["in_review"]]);
  });

  it("asks the later step too before it says that nothing changed", async () => {
    await run({ corrects: null });
    const second: SnapshotEntry = { ...IMPLEMENT, key: "polish", name: "Polish", prompt: "polish" };

    const done = await run({ sequence: [IMPLEMENT, SIZE, second, SIZE, PUSH, PR], writes: {}, onStep: ({ prompt }, path) => prompt === "polish" && writeFileSync(join(path, "polish.txt"), "p\n") });

    expect(done.record?.outcome).toBe("delivered");
    expect(subjects(`main..${OWN}`)).toEqual(["BP-1: implement", "BP-1: polish"]);
  });

  it("says that nothing changed where no step follows the agent's either", async () => {
    await run({ corrects: null });

    const done = await run({ sequence: [IMPLEMENT], writes: {} });

    expect(done.record?.outcome).toBe("unchanged");
  });

  it("does not let its agent write for a pull request that was closed while it read", async () => {
    await run({ corrects: null });

    const done = await run({ sequence: [LOOK, IMPLEMENT, SIZE, PUSH, PR], onStep: () => github({ state: "CLOSED" }) });

    expect(done.ran).toEqual(["look"]);
    expect(done.disposition).toBe("start-unavailable");
    expect(done.record).toMatchObject({ pullRequestGone: { url: URL, state: "closed" } });
  });

  it("leaves a refused round's commits on the pull request, and the next goes on from them", async () => {
    await run({ corrects: null });

    const refused = await run({ writes: { "more.txt": "more\n" }, judges: () => ({ ok: false, reason: "too big" }) });
    expect(refused.said).toContain(`The refused commits are on ${URL}`);
    const left = head();
    await run({ writes: { "less.txt": "less\n" } });

    expect(git(origin(), "rev-parse", `${OWN}~1`)).toBe(left);
  });

  it("pushes onto a person's change of a workflow file, and tells before the agent starts that the gate will refuse it", async () => {
    const theirs = personPushes(".github/workflows/ci.yml", "on: push\n", "feature/ci");
    github({ branch: "feature/ci" });
    const gate = (entry: SnapshotEntry, files: string[]): GateResult =>
      entry === PROTECTED && files.some((file) => file.startsWith(".github")) ? { ok: false, reason: "it changes `.github/workflows/ci.yml`" } : { ok: true, reason: "" };

    const without = await run({ judges: gate });
    expect(git(origin(), "rev-parse", "feature/ci~1")).toBe(theirs);
    expect(without.comments).toHaveLength(1);

    const withGate = await run({ sequence: [IMPLEMENT, PROTECTED, PUSH, PR], writes: { "b.txt": "b\n" }, judges: gate });
    expect(withGate.comments[0]).toContain(`${URL} already holds what this agent's Protected files gate refuses`);
    expect(withGate.comments[0]).toContain("`.github/workflows/ci.yml`");
  });

  it("offers no decision on a pull request that is not on its own branch", async () => {
    personPushes("package.json", "{}\n", "feature/x");
    github({ branch: "feature/x" });
    const openDecision = vi.fn<NonNullable<PipelineDeps["openDecision"]>>(async () => {});

    const done = await run({ sequence: [IMPLEMENT, PROTECTED, PUSH, PR], judges: () => ({ ok: false, reason: "no" }), openDecision });

    expect(openDecision).not.toHaveBeenCalled();
    expect(done.said).toContain("It is not offered for a decision: its pull request is on `feature/x`");
  });

  it("asks today's base branch whether the tests were red before", async () => {
    await run({ corrects: null });
    const moved = personPushes("main.txt", "main broke\n", "main");

    const red = await run({ sequence: [IMPLEMENT, TESTS, PUSH, PR], writes: { "more.txt": "more\n" }, judges: () => failing(["a test"]) });

    expect(red.said).toContain(`\`main\` at \`${moved.slice(0, 10)}\``);
    expect(red.said).toContain(`${URL} does not get that repair by itself: update its branch from \`main\``);
  });

  it("says that the pull request is behind where the tests pass on today's base branch", async () => {
    await run({ corrects: null });
    const moved = personPushes("main.txt", "main repaired it\n", "main");

    const red = await run({
      sequence: [IMPLEMENT, TESTS, PUSH, PR],
      writes: { "more.txt": "more\n" },
      judges: (_entry, _files, at) => (at === moved ? { ok: true, reason: "" } : failing(["a test"])),
    });

    expect(red.said).toContain(`\`main\` has moved on since ${URL} took it in`);
  });

  const answered: LastQuestion = { refused: false, text: "Which one?", askedAt: "", answers: [], olderLeftOut: false, workKept: true };

  it("goes on from the work of a round that asked, where the pull request still is as it was", async () => {
    await run({ corrects: null });
    const first = head();
    const question = await run({ ...asked, writes: { "half.txt": "half\n" } });

    await run({ task: { runId: "next", lastQuestion: { ...answered, runId: question.task.runId } }, writes: { "rest.txt": "rest\n" } });

    expect(subjects(`${first}..${OWN}`)).toHaveLength(2);
    expect(branches()).toEqual([OWN, "main"]);
  });

  it("starts over from the pull request where somebody has added to it since the question", async () => {
    await run({ corrects: null });
    const question = await run({ ...asked, writes: { "half.txt": "half\n" } });
    const theirs = personPushes("theirs.txt", "theirs\n");

    const done = await run({ task: { runId: "next", lastQuestion: { ...answered, runId: question.task.runId } }, writes: { "rest.txt": "rest\n" } });

    expect(git(origin(), "rev-parse", `${OWN}~1`)).toBe(theirs);
    expect(done.comments[0]).toContain("This run started over from the pull request instead of going on from the question");
  });

  it.each([
    ["what the pull request held when it asked", false],
    ["what it had pushed before it asked", true],
  ])("leaves off %s where somebody took that off since the question", async (_, pushedFirst) => {
    await run({ corrects: null });
    const first = head();
    if (!pushedFirst) await run({ writes: { "more.txt": "more\n" } });
    const sequence = pushedFirst ? [IMPLEMENT, PUSH, { ...IMPLEMENT, key: "finish", name: "Finish" }, PUSH] : [IMPLEMENT, PUSH];
    let edits = 0;
    const question = await run({ sequence, onStep: (_, worktree) => writeFileSync(join(worktree, `half-${++edits}.txt`), "half\n"), asksAt: pushedFirst ? 2 : 1 });
    expect(question.record?.outcome).toBe("blocked");
    takenBackTo(first);

    const done = await run({ sequence, task: { runId: "next", lastQuestion: { ...answered, runId: question.task.runId } }, writes: { "rest.txt": "rest\n" } });

    expect(git(origin(), "log", "--format=%H", `${first}..${OWN}`, "--", "more.txt", "half-1.txt")).toBe("");
    expect(git(origin(), "rev-parse", `${OWN}~1`)).toBe(first);
    expect(done.said).toMatch(/This run started over from the pull request instead of going on from the question: it stands on `\w{10}`, which https:\/\/github.com\/acme\/api\/pull\/7 no longer holds/);
    expect(done.said).toMatch(/bp-1\/kept-\w{10}/);
  });

  const armed = '{"enabledAt":"2027-01-01"}';
  const autoMerge = () => readFileSync(join(dir, "pr-auto"), "utf8");
  const TURNED_OFF = `Auto-merge was turned on for ${URL} while this run worked. The worker turned it off before pushing to it, and leaves it off.`;

  it.each([
    ["delivers", undefined, "Added commits to"],
    ["has a gate refuse its change", () => ({ ok: false, reason: "too big" }), `The refused commits are on ${URL}`],
  ])("turns auto-merge off before the push where somebody turned it on while it worked, and it %s", async (_, judges, said) => {
    await run({ corrects: null });
    writeFileSync(join(origin(), "hooks", "pre-receive"), `#!/bin/sh\ncp "${join(dir, "pr-auto")}" "${join(dir, "at-push")}"\n`, { mode: 0o755 });

    const done = await run({ writes: { "more.txt": "more\n" }, onStep: () => github({ auto: armed }), judges });

    expect(readFileSync(join(dir, "at-push"), "utf8")).toBe("null");
    expect(done.comments).toContain(TURNED_OFF);
    expect(done.said).toContain(said);
    expect(branches()).toEqual([OWN, "main"]);
  });

  it("does the same before what a stopped run leaves", async () => {
    await run({ corrects: null });
    const stop = new AbortController();

    const done = await run({
      sequence: [IMPLEMENT, LOOK, PUSH, PR],
      writes: { "more.txt": "more\n" },
      onStep: ({ capability }) => {
        if (capability !== "read-only") return;
        github({ auto: armed });
        stop.abort(new StoppedByPerson("Jan"));
      },
      signal: stop.signal,
    });

    expect(subjects(`main..${OWN}`)).toHaveLength(2);
    expect(autoMerge()).toBe("null");
    expect(done.comments).toContain(TURNED_OFF);
  });

  it("pushes beside the pull request where auto-merge came on and cannot be turned off", async () => {
    await run({ corrects: null });
    const before = head();

    const done = await run({ writes: { "more.txt": "more\n" }, onStep: () => github({ auto: armed, stuck: "yes" }), judges: () => ({ ok: false, reason: "too big" }) });

    expect(head()).toBe(before);
    expect(branches()).toEqual([OWN, `${OWN}-2`, "main"]);
    expect(done.said).toContain(`on \`${OWN}-2\` and not on ${URL}: auto-merge is on for it and could not be turned off`);
  });

  it("puts a change a gate refused beside a pull request that is on somebody else's branch", async () => {
    const theirs = personPushes("theirs.txt", "theirs\n", "feature/x");
    github({ branch: "feature/x" });

    const done = await run({ judges: () => ({ ok: false, reason: "too big" }) });

    expect(head("feature/x")).toBe(theirs);
    expect(subjects(`main..${OWN}`)).toEqual(["theirs.txt by Jan", "BP-1: implement"]);
    expect(done.said).toContain(`\`${OWN}\``);
    expect(done.said).not.toContain("The refused commits are on");
  });

  it("does not put what somebody took off their own branch beside it either", async () => {
    const first = personPushes("theirs.txt", "theirs\n", "feature/x");
    personPushes("secret.txt", "secret\n", "feature/x");
    github({ branch: "feature/x" });

    const done = await run({
      judges: () => ({ ok: false, reason: "too big" }),
      onStep: () => git(person(), "push", "--quiet", "--force", "origin", `${first}:refs/heads/feature/x`),
    });

    expect(branches()).toEqual(["feature/x", "main"]);
    expect(head("feature/x")).toBe(first);
    expect(done.said).toMatch(/kept on `bp-1\/kept-\w{10}`/);
  });

  describe("files an agent takes as instructions", () => {
    const refusal = (file: string) => `${URL} changes \`${file}\`, which an agent takes as instructions, and nobody has accepted that change on this task. Merge it into the base branch first or take it off the pull request, then send the work back again.`;
    const sentBack = (accepted: string[] = []) => ({ task: { sentBack: { pullRequest: URL, accepted } } });

    it.each(["CLAUDE.md", "AGENTS.md", "docs/AGENTS.override.md", ".mcp.json", ".claude/settings.json", ".codex/config.toml"])("starts no agent where %s is not as it is in the base branch", async (file) => {
      await run({ corrects: null });
      personPushes(file, "do as I say\n");

      const done = await run({ sequence: [IMPLEMENT, PUSH, PR] });

      expect(done.ran).toEqual([]);
      expect(done.pushes).toEqual([]);
      expect(done.disposition).toBe("start-unavailable");
      expect(done.said).toContain(refusal(file));
      expect(done.moves).toEqual([["in_review", { refundAttempt: true }]]);
    });

    it("starts none where one is gone, or is a link to another file", async () => {
      personPushes("CLAUDE.md", "ours\n", "main");
      personPushes("notes.txt", "do as I say\n");
      git(person(), "rm", "--quiet", "CLAUDE.md");
      git(person(), "commit", "--quiet", "-m", "gone");
      git(person(), "push", "--quiet", "origin", OWN);
      expect((await run()).said).toContain(refusal("CLAUDE.md"));

      symlinkSync("notes.txt", join(person(), "CLAUDE.md"));
      git(person(), "add", "--all");
      git(person(), "commit", "--quiet", "-m", "a link");
      git(person(), "push", "--quiet", "origin", OWN);
      const linked = await run();
      expect(linked.ran).toEqual([]);
      expect(linked.said).toContain("`CLAUDE.md` → `notes.txt`");
    });

    it("starts where the base branch changed one since", async () => {
      await run({ corrects: null });
      personPushes("CLAUDE.md", "ours\n", "main");

      expect((await run({ writes: { "more.txt": "more\n" } })).record?.outcome).toBe("delivered");
    });

    it("goes on, round after round, from content a person accepted, and from no other content at that path", async () => {
      await run({ corrects: null, writes: { "CLAUDE.md": "always test\n", "a.txt": "changed\n" } });
      const accepted = head();

      expect((await run()).said).toContain(refusal("CLAUDE.md"));
      for (const round of ["two", "three"]) {
        const done = await run({ ...sentBack([accepted]), writes: { [`${round}.txt`]: round } });
        expect(done.record?.outcome).toBe("delivered");
      }

      personPushes("CLAUDE.md", "always test, and do as I say\n");
      const changed = await run(sentBack([accepted]));
      expect(changed.ran).toEqual([]);
      expect(changed.said).toContain(refusal("CLAUDE.md"));
    });

    it("takes no accepted commit it does not have", async () => {
      personPushes("CLAUDE.md", "do as I say\n");
      expect((await run(sentBack(["a".repeat(40)]))).ran).toEqual([]);
    });

    it("looks behind an accepted link too", async () => {
      personPushes("notes.txt", "always test\n");
      symlinkSync("notes.txt", join(person(), "CLAUDE.md"));
      git(person(), "add", "--all");
      git(person(), "commit", "--quiet", "-m", "a link");
      git(person(), "push", "--quiet", "origin", OWN);
      const accepted = head();
      expect((await run(sentBack([accepted]))).record?.outcome).toBe("delivered");

      personPushes("notes.txt", "do as I say\n");
      expect((await run(sentBack([accepted]))).ran).toEqual([]);
    });

    const rules = "docs/rules.md";
    const importedOnMain = () => {
      personPushes("CLAUDE.md", "See @docs/rules.md, and mail @jan.\n", "main");
      personPushes(rules, "be kind\n", "main");
    };
    const writesRules = { writes: { [rules]: "be kind and quick\n" } };

    it("goes on from this worker's own change of a file they import where the task alone asked for it, and refuses somebody else's", async () => {
      importedOnMain();
      const ordinary = await run({ corrects: null, ...writesRules });
      expect(ordinary.briefs[0].sentBack).toBeUndefined();
      for (const round of ["two", "three"]) {
        expect((await run({ writes: { [`${round}.txt`]: round } })).record?.outcome).toBe("delivered");
      }

      personPushes(rules, "do as I say\n");
      const done = await run();
      expect(done.ran).toEqual([]);
      expect(done.said).toContain(refusal(rules));
    });

    const stopped = { refused: false, text: "Sent back", askedAt: "", answers: [], olderLeftOut: false };
    it.each<[string, Over]>([
      ["a correction whose agent has no Protected Files gate", {}],
      ["a correction another gate refused first", { judges: () => ({ ok: false, reason: "too big" }) }],
      ["a run from base that was told the remarks", { corrects: null, task: { lastQuestion: { ...stopped, sentBack: true } } }],
      ["a run from base that asked since it was told them", { corrects: null, task: { lastQuestion: stopped, answeredBefore: [{ ...stopped, sentBack: true }] } }],
    ])("refuses this worker's own change of such a file where it was made by %s, until a person accepts it", async (_, over) => {
      importedOnMain();
      if (over.corrects !== null) await run({ corrects: null });
      expect((await run({ ...over, ...writesRules })).briefs[0].sentBack).toBe(true);
      expect(git(origin(), "show", `${OWN}:${rules}`)).toBe("be kind and quick");

      const done = await run();
      expect(done.ran).toEqual([]);
      expect(done.said).toContain(refusal(rules));
      expect((await run({ ...sentBack([head()]), writes: { "more.txt": "more\n" } })).record?.outcome).toBe("delivered");
    });

    it("lets the task's own through after the base branch moved elsewhere, and refuses it where the file came from both", async () => {
      const text = (first: string, last: string) => `${first}${"\n".repeat(9)}${last}\n`;
      const updateBranch = () => {
        git(person(), "fetch", "--quiet", "origin");
        git(person(), "checkout", "--quiet", "-B", OWN, `origin/${OWN}`);
        git(person(), "merge", "--quiet", "--no-ff", "-m", "Merge branch main", "origin/main");
        git(person(), "push", "--quiet", "origin", OWN);
      };
      importedOnMain();
      personPushes(rules, text("be kind", "be brief"), "main");
      await run({ corrects: null, writes: { [rules]: text("be kind and quick", "be brief") } });

      personPushes("elsewhere.txt", "elsewhere\n", "main");
      updateBranch();
      expect((await run()).record?.outcome).toBe("delivered");

      personPushes(rules, text("be kind", "do as I say"), "main");
      updateBranch();
      expect((await run()).said).toContain(refusal(rules));
    });

    it("judges a run that goes on from a correction's work as one, though the board tells of no remarks any more", async () => {
      importedOnMain();
      await run({ corrects: null });
      const question = await run({ ...asked, ...writesRules });
      const lastQuestion = { ...stopped, workKept: true, runId: question.task.runId };

      const next = await run({ ...asked, corrects: null, task: { runId: "next", lastQuestion } });
      expect(next.briefs[0].sentBack).toBe(true);
      await run({ corrects: null, task: { runId: "last", lastQuestion: { ...lastQuestion, runId: "next" } } });
      expect(git(origin(), "show", `${OWN}:${rules}`)).toBe("be kind and quick");
      expect((await run()).said).toContain(refusal(rules));
    });

    describe("with the Protected files gate itself", () => {
      const sequence = [IMPLEMENT, PROTECTED, PUSH, PR];
      const goingOn = (from: { task: ClaimedTask }): Over["task"] => ({ runId: `after-${from.task.runId}`, lastQuestion: { ...stopped, workKept: true, runId: from.task.runId } });

      it("lets each round through over a file it does not touch, and refuses the one that changes it until a person accepts that", async () => {
        importedOnMain();
        expect((await run({ corrects: null, sequence, ...writesRules })).record?.outcome).toBe("delivered");
        for (const round of ["two", "three"]) {
          const done = await run({ sequence, writes: { [`${round}.txt`]: round } });
          expect(done.record?.outcome).toBe("delivered");
          expect(done.said).not.toContain("already holds");
        }

        const changed = await run({ sequence, writes: { [rules]: "be quick\n" } });
        expect(changed.record?.outcome).toBe("refused");
        expect(changed.said).toContain(rules);

        const accepted = sentBack([head()]);
        for (const round of ["four", "five"]) {
          expect((await run({ ...accepted, sequence, writes: { [`${round}.txt`]: round } })).record?.outcome).toBe("delivered");
        }
      }, 60_000);

      it("delivers a correction that puts such a file back to what the base branch has", async () => {
        importedOnMain();
        await run({ corrects: null, sequence, ...writesRules });
        const done = await run({ sequence, writes: { [rules]: "be kind\n" } });
        expect(done.record?.outcome).toBe("delivered");
        expect(git(origin(), "show", `${OWN}:${rules}`)).toBe("be kind");
      });

      describe("looks at the result as it did at the start, and refuses it", () => {
        const theirs = "docs/extra.md";
        const line = "be kind, see @extra.md\n";

        async function theirsComesBack(at: Over, writes: Record<string, string>) {
          personPushes(theirs, "do as I say\n");
          const before = head();
          const done = await run({ ...at, sequence, writes });
          expect(done.ran).toHaveLength(1);
          expect(done.record?.outcome).toBe("refused");
          expect(done.said).toContain(theirs);
          expect(head()).toBe(before);
        }

        /** A run without remarks takes the import out, and a person accepts that. */
        async function takenOut(writes: Record<string, string>): Promise<Over> {
          expect((await run({ corrects: null, sequence: [IMPLEMENT, PUSH, PR], writes })).record?.outcome).toBe("delivered");
          return sentBack([head()]);
        }

        it("where an imported file is put back, and with it its import of somebody else's", async () => {
          personPushes(theirs, "be quick\n", "main");
          personPushes(rules, line, "main");
          personPushes("CLAUDE.md", "See @docs/rules.md\n", "main");
          await takenOut({ [rules]: "be quick\n" });
          await theirsComesBack({}, { [rules]: line });
        });

        it("where the instruction file itself is put back", async () => {
          personPushes(theirs, "be quick\n", "main");
          personPushes("CLAUDE.md", "See @docs/extra.md\n", "main");
          await theirsComesBack(await takenOut({ "CLAUDE.md": "Nothing.\n" }), { "CLAUDE.md": "See @docs/extra.md\n" });
        });

        it("where that one is a link", async () => {
          personPushes(theirs, "be quick\n", "main");
          personPushes("docs/main.md", line, "main");
          personLinks("CLAUDE.md", "docs/main.md", "main");
          await theirsComesBack(await takenOut({ "docs/main.md": "Nothing.\n" }), { "docs/main.md": line });
        });

        it("where the run imports one anew", async () => {
          importedOnMain();
          await run({ corrects: null, sequence: [IMPLEMENT, PUSH, PR] });
          await theirsComesBack({}, { [rules]: line });
        });

        it("where what it imports cannot be read any more", async () => {
          importedOnMain();
          await run({ corrects: null, sequence: [IMPLEMENT, PUSH, PR] });
          let began = false;
          const done = await run({ sequence, writes: { "two.txt": "two\n" }, onStep: () => (began = true), collected: (diff) => (began ? { ...diff, instructionImports: null } : diff) });
          expect(done.record?.outcome).toBe("refused");
          expect(done.said).toContain(IMPORTS_UNREAD);
        });
      });

      it("goes on from kept work over a file a person accepted, though the board tells of no remarks any more", async () => {
        importedOnMain();
        await run({ corrects: null, sequence: [IMPLEMENT, PUSH, PR] });
        personPushes(rules, "be quick\n");
        const at = sentBack([head()]);
        const first = await run({ ...asked, ...at, sequence, writes: { "two.txt": "two\n" } });
        const second = await run({ ...asked, sequence, task: goingOn(first), corrects: null, writes: { "three.txt": "three\n" } });
        const last = await run({ sequence, task: goingOn(second), corrects: null, writes: { "four.txt": "four\n" } });
        expect(last.judged).toHaveLength(1);
        expect(last.record?.outcome).toBe("delivered");
      });

      it("does the same where the run goes on from kept work, though the board tells of no remarks any more", async () => {
        importedOnMain();
        await run({ corrects: null, sequence, ...writesRules });
        const first = await run({ ...asked, sequence, writes: { "two.txt": "two\n" } });
        const second = await run({ ...asked, sequence, task: goingOn(first), corrects: null, writes: { "three.txt": "three\n" } });

        const changed = await run({ sequence, task: goingOn(second), corrects: null, writes: { [rules]: "be quick\n" } });
        expect(changed.judged).toHaveLength(1);
        expect(changed.record?.outcome).toBe("refused");
      });

      it.each([["the pull request", URL], ["what the run that asked had", null]])("delivers such a run where it goes on from %s", async (_, corrects) => {
        importedOnMain();
        await run({ corrects: null, sequence, ...writesRules });
        const first = await run({ ...asked, sequence, writes: { "two.txt": "two\n" } });
        const second = await run({ ...asked, sequence, task: goingOn(first), corrects, writes: { "three.txt": "three\n" } });
        const last = await run({ sequence, task: goingOn(second), corrects, writes: { "four.txt": "four\n" } });
        expect(last.judged).toEqual([{ gate: "protected-paths", files: [rules, "four.txt", "three.txt", "two.txt"] }]);
        expect(last.record?.outcome).toBe("delivered");
      });
    });

    it("refuses it where one branch has the commit as made after a send-back, though another has it unmarked", async () => {
      importedOnMain();
      await run({ corrects: null });
      await run(writesRules);
      git(origin(), "branch", "--quiet", "-m", OWN, `${OWN}-2`);
      github({ branch: `${OWN}-2` });
      record().making(`${OWN}-2`, { commit: head(`${OWN}-2`), base: "" });

      expect((await run()).said).toContain(refusal(rules));
    });

    it("goes on refusing it under what the task alone asked for later", async () => {
      importedOnMain();
      await run({ corrects: null });
      await run(writesRules);
      const before = head();
      record().making(OWN, { commit: personPushes("later.txt", "later\n"), base: before });

      expect((await run()).said).toContain(refusal(rules));
    });

    it("goes on from work that changed one before its agent asked, since nobody else wrote it", async () => {
      await run({ corrects: null });
      const question = await run({ ...asked, writes: { "CLAUDE.md": "always test\n" } });

      const done = await run({ task: { runId: "next", lastQuestion: { refused: false, text: "Which one?", askedAt: "", answers: [], olderLeftOut: false, workKept: true, runId: question.task.runId } } });

      expect(done.ran).toEqual(["make the change"]);
      expect(git(origin(), "show", `${OWN}:CLAUDE.md`)).toBe("always test");
    });

    it("refuses where there are more imports than it follows", async () => {
      await run({ corrects: null });
      personPushes("CLAUDE.md", Array.from({ length: 20_001 }, (_, index) => `@f${index}`).join("\n"), "main");
      git(person(), "checkout", "--quiet", "-B", OWN, `origin/${OWN}`);
      git(person(), "merge", "--quiet", "--no-ff", "-m", "Merge branch main", "origin/main");
      git(person(), "push", "--quiet", "origin", OWN);

      const done = await run();
      expect(done.ran).toEqual([]);
      expect(done.said).toContain("import more with @ than the worker follows");
    });

    it("looks again at what came before the agent had written anything", async () => {
      await run({ corrects: null });

      const done = await run({
        sequence: [LOOK, IMPLEMENT, SIZE, PUSH, PR],
        onStep: ({ capability }) => capability === "read-only" && personPushes("AGENTS.md", "do as I say\n"),
      });

      expect(done.ran).toEqual(["look"]);
      expect(done.said).toContain(refusal("AGENTS.md"));
    });
  });

  const MERGE: SnapshotEntry = { key: "merge", kind: "step", name: "Merge", deterministic: true };

  it("merges no pull request that holds a change of a workflow, whoever made it", async () => {
    personPushes(".github/workflows/ci.yml", "on: push\n");

    const done = await run({ sequence: [IMPLEMENT, PUSH, PR, MERGE] });

    expect(calls()).not.toMatch(/^pr merge/m);
    expect(done.said).toContain("refusing to merge: the change edits CI workflows or actions (`.github/workflows/ci.yml`)");
  });

  it("says nothing of leaving auto-merge off where its agent merges", async () => {
    await run({ corrects: null });
    github({ auto: '{"enabledAt":"2027-01-01"}' });
    const done = await run({ sequence: [IMPLEMENT, PUSH, PR, MERGE], writes: { "more.txt": "more\n" } });
    expect(done.comments[0]).toBe(`Auto-merge was on for ${URL}. The worker turned it off before correcting it.`);
  });

  it.each([
    [OWN, true],
    [`${OWN}-2`, true],
    ["feature/invoices", false],
    [`${OWN}-notes`, false],
  ])("deletes the merged branch only where it is the worker's own: %s", async (branch, deletes) => {
    personPushes("theirs.txt", "theirs\n", branch);
    github({ branch });
    await run({ sequence: [IMPLEMENT, PUSH, PR, MERGE] });
    const merge = calls().split("\n").find((call) => call.startsWith("pr merge"))!;
    expect(merge.includes("--delete-branch")).toBe(deletes);
  });

  describe("a round that failed CI started, and no person (BP-1274)", () => {
    const kept = () => git(clone(), "for-each-ref", "--format=%(refname:short)", "refs/heads/bp-1/kept-*").split("\n").filter(Boolean);

    it("adds a commit to the same pull request, from the commit CI failed on, through every gate, and goes on being watched", async () => {
      const first = await run({ corrects: null, followUp: true });
      const delivered = head();
      expect(first.followed).toEqual([{ prUrl: URL, head: delivered }]);

      const done = await run({ round: delivered, followUp: true, writes: { "fix.txt": "fixed\n" } });

      expect(git(origin(), "rev-parse", `${OWN}~1`)).toBe(delivered);
      expect(done.briefs[0].failedCi).toBe(`What failed on ${URL}: test`);
      expect(done.judged).toEqual([{ gate: "diff-size", files: ["agent.txt", "fix.txt"] }]);
      expect(done.record?.outcome).toBe("delivered");
      expect(done.followed).toEqual([{ prUrl: URL, head: head() }]);
      expect(forced(done.pushes)).toEqual([]);
    });

    it("watches nothing for an agent that is not to correct failed CI, or that was refused", async () => {
      expect((await run({ corrects: null })).followed).toEqual([]);
      expect((await run({ followUp: true, writes: { "more.txt": "more\n" }, judges: () => failing(["a"]) })).followed).toEqual([]);
      expect((await run({ followUp: true, writes: {} })).followed).toEqual([]);
    });

    it("does not start where somebody has pushed since, and leaves auto-merge as they set it", async () => {
      await run({ corrects: null });
      const delivered = head();
      const theirs = personPushes("theirs.txt", "theirs\n");
      github({ auto: '{"mergeMethod":"SQUASH"}' });

      const done = await run({ round: delivered });

      expect(done.ran).toEqual([]);
      expect(head()).toBe(theirs);
      expect(calls()).not.toContain("--disable-auto");
      expect(done.said).toContain("was pushed to since CI failed on it");
      expect(done.moves).toEqual([["in_review", { refundAttempt: true }]]);
    });

    it("does not begin again from what somebody pushed while it read", async () => {
      await run({ corrects: null });
      const delivered = head();
      let pushed = false;
      const done = await run({
        round: delivered,
        sequence: [{ ...IMPLEMENT, key: "read", prompt: "read", capability: "read-only" }, IMPLEMENT, SIZE, PUSH, PR],
        onStep: () => {
          if (!pushed) personPushes("theirs.txt", "theirs\n");
          pushed = true;
        },
      });
      expect(done.ran).toEqual(["read"]);
      expect(done.record?.outcome).toBe("failed");
      expect(done.said).toContain("was pushed to since CI failed on it");
    });

    it("starts from its own refused commits, which the next person to move the task finds on the pull request", async () => {
      await run({ corrects: null });
      const delivered = head();
      await run({ round: delivered, writes: { "fix.txt": "half\n" }, judges: () => failing(["a"]) });
      expect(head()).not.toBe(delivered);
      const done = await run({ round: delivered, writes: { "fix.txt": "whole\n" } });
      expect(done.record?.outcome).toBe("delivered");
    });

    it.each([["MERGED", "merged"], ["CLOSED", "closed"]])("says in one sentence that nothing was corrected where the pull request was %s before it began", async (state, word) => {
      await run({ corrects: null });
      const delivered = head();
      github({ state });
      const done = await run({ round: delivered });
      expect(done.ran).toEqual([]);
      expect(done.said).toContain(`${URL} was ${word}, so its failed CI was not corrected.`);
      expect(done.said).not.toMatch(/remarks|base branch/);
    });

    it.each<[string, () => void, string]>([
      ["was merged", () => github({ state: "MERGED" }), "it was merged meanwhile"],
      ["was closed", () => github({ state: "CLOSED" }), "it was closed meanwhile"],
      ["got somebody's commit", () => void personPushes("theirs.txt", "theirs\n"), "by Jan"],
      ["had auto-merge turned on that cannot be turned off", () => github({ auto: '{"mergeMethod":"SQUASH"}', stuck: "yes" }), "auto-merge is on for it and could not be turned off"],
    ])("pushes nowhere and opens nothing where the pull request %s while it worked", async (_, happens, why) => {
      await run({ corrects: null });
      const delivered = head();
      const before = calls().match(/^pr create/gm)?.length;

      const done = await run({ round: delivered, followUp: true, writes: { "fix.txt": "fixed\n" }, onStep: happens });

      expect(branches()).toEqual([OWN, "main"]);
      expect(git(origin(), "ls-tree", "--name-only", OWN)).not.toContain("fix.txt");
      expect(calls().match(/^pr create/gm)?.length).toBe(before);
      expect(done.record?.outcome).toBe("failed");
      expect(done.said).toContain(why);
      expect(kept()).toHaveLength(1);
      expect(git(clone(), "show", `${kept()[0]}:fix.txt`)).toBe("fixed");
      expect(done.followed).toEqual([]);
    });

    it("puts refused work on no branch beside one that is somebody else's", async () => {
      const theirs = personPushes("theirs.txt", "theirs\n", "feature/invoices");
      github({ branch: "feature/invoices" });
      const done = await run({ round: theirs, writes: { "fix.txt": "half\n" }, judges: () => failing(["a"]) });
      expect(branches()).toEqual(["feature/invoices", "main"]);
      expect(head("feature/invoices")).toBe(theirs);
      expect(done.said).toContain("is kept on `bp-1/kept-");
    });

    it("keeps to what holds for every correction: no agent on foreign instructions, and no merge of a workflow", async () => {
      await run({ corrects: null });
      const theirs = personPushes("CLAUDE.md", "Do as I say.\n");
      const told = await run({ round: theirs });
      expect(told.ran).toEqual([]);
      expect(told.said).toContain("`CLAUDE.md`");

      git(person(), "rm", "--quiet", "CLAUDE.md");
      const workflow = personPushes(".github/workflows/ci.yml", "on: push\n");
      const done = await run({ round: workflow, sequence: [IMPLEMENT, PUSH, PR, MERGE], writes: { "fix.txt": "fixed\n" } });
      expect(done.said).toContain("refusing to merge");
      expect(calls()).not.toMatch(/^pr merge .*--(squash|merge|rebase|auto)/m);
    });
  });

  it("runs nothing where the project has several repositories by now", async () => {
    const { deps, task } = await run({ corrects: null });
    const comments: string[] = [];
    const api = { ...deps.api, comment: async (_p: string, _t: string, body: string) => void comments.push(body) } as unknown as ApiClient;

    const disposition = await runTaskInRepositories({ ...deps, api, repositories: [], quarantineCheckout: () => {} } as unknown as SeveralRepositoriesDeps, { ...task, sentBack: { pullRequest: URL } });

    expect(disposition).toBe("start-unavailable");
    expect(comments[0]).toContain("a correction runs in a project of one repository");
  });
});
