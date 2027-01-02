import { CLAUDE_SIGNED_OUT } from "./agents/claude.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiClient } from "./api.js";
import { BaseTests, createBaseTests } from "./base-tests.js";
import { BranchTakenError, Delivery, STOPPED_BEFORE_MERGE, UnansweredPushError } from "./delivery.js";
import { collectDiff } from "./diff.js";
import { createRunner, Runner } from "./exec.js";
import { Executor } from "./executor.js";
import { markOf } from "./picture-leak.js";
import { PipelineDeps } from "./pipeline.js";
import { RepositoryRunDeps, runTaskInRepositories, SeveralRepositoriesDeps } from "./pipeline-several.js";
import { Reporter } from "./reporter.js";
import { StoppedByPerson } from "./run-stops.js";
import { ClaimedTask, ExecutionResult, Gate, SnapshotEntry } from "./types.js";
import { createWorkspace, PoisonedCheckoutError, Workspace } from "./workspace.js";
import { ANSWER_AS_ASKED, ANSWERED, askedReviewer } from "./__fixtures__/asked-reviewer.js";
import { claimedTask } from "./__fixtures__/task.js";
import { workerConfig } from "./__fixtures__/config.js";
import { installedToolPath } from "./__fixtures__/tool-paths.js";

const gitPath = installedToolPath("git");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: { ...process.env, GIT_AUTHOR_NAME: "w", GIT_AUTHOR_EMAIL: "w@example.com", GIT_COMMITTER_NAME: "w", GIT_COMMITTER_EMAIL: "w@example.com" },
  }).toString();
}

const COMPLETED = { status: "completed" as const, summary: "Changed it.", filesChanged: [], testsAdded: [], blockedReason: "" };
const READ: SnapshotEntry = { key: "read", kind: "step", name: "Read", prompt: "look", capability: "read-only" };
const IMPLEMENT: SnapshotEntry = { key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit" };
const POLISH: SnapshotEntry = { key: "polish", kind: "step", name: "Polish", prompt: "once more", capability: "edit" };
const GATE: SnapshotEntry = { key: "diff-size", kind: "gate", name: "Size", gateKind: "diff-size" };
const REVIEW: SnapshotEntry = { key: "review", kind: "gate", name: "Reviewed", gateKind: "review" };
const TESTS: SnapshotEntry = { key: "test-run", kind: "gate", name: "Tests", gateKind: "test-run" };
const PUSH: SnapshotEntry = { key: "push", kind: "step", name: "Push", deterministic: true };
const PR: SnapshotEntry = { key: "pull-request", kind: "step", name: "Pull request", deterministic: true };
const MERGE: SnapshotEntry = { key: "merge", kind: "step", name: "Merge", deterministic: true };

function taskWith(...sequence: SnapshotEntry[]): ClaimedTask {
  const base = claimedTask({ projectId: "p1", taskKey: "BP-1", taskNumber: 1 });
  return { ...base, agent: { ...base.agent, sequence } };
}

/**
 * BP-1072. A run across two real repositories: real clones, real linked worktrees, real commits and
 * real diffs. Only what has to be is stood in for: the agent (it writes files), the gates, delivery
 * to GitHub and the board.
 */
const CONTEXT_SENT = { epic: true, links: 1, fields: 2, cut: false, characters: 640 };

describe("a run across several repositories", () => {
  let dir: string;
  const names = ["api", "web"] as const;
  type Name = (typeof names)[number];
  let clones: Record<Name, string>;
  let origins: Record<Name, string>;

  function seedRepository(name: Name): void {
    const origin = join(dir, `${name}-origin.git`);
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin], { stdio: "pipe" });
    const seed = join(dir, `${name}-seed`);
    execFileSync("git", ["init", "--quiet", "-b", "main", seed], { stdio: "pipe" });
    writeFileSync(join(seed, "package.json"), `{"name":"${name}"}\n`);
    writeFileSync(join(seed, "README.md"), `# ${name}\n`);
    writeFileSync(join(seed, ".gitignore"), "node_modules/\n");
    git(seed, "add", "--all");
    git(seed, "commit", "--quiet", "-m", "initial");
    git(seed, "push", "--quiet", origin, "HEAD:refs/heads/main");
    const clone = join(dir, name);
    execFileSync("git", ["clone", "--quiet", origin, clone], { stdio: "pipe" });
    origins[name] = origin;
    clones[name] = clone;
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bp1072-several-")));
    clones = {} as Record<Name, string>;
    origins = {} as Record<Name, string>;
    for (const name of names) seedRepository(name);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function watchedRunner(onGit: (args: string[], cwd: string) => void): Runner {
    const real = createRunner();
    return { ...real, run: async (command, args, opts) => { const answer = await real.run(command, args, opts); onGit(args, opts.cwd); return answer; } };
  }

  function build(over: {
    write?: (worktrees: Record<Name, string>, call: number) => void;
    result?: (call: number) => ExecutionResult;
    gates?: Partial<Record<string, Gate["run"]>>;
    delivery?: Partial<Record<Name, Partial<Delivery>>>;
    createFails?: Name;
    signal?: AbortSignal;
    onGit?: (args: string[], cwd: string) => void;
    now?: () => number;
    ceilingMs?: number;
    commands?: { buildCommand?: string; testCommand?: string };
    baseTests?: BaseTests;
  } = {}) {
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
      redOnBase: vi.fn<Reporter["redOnBase"]>(async () => {}),
      startUnavailable: vi.fn<Reporter["startUnavailable"]>(async () => {}),
      stopped: vi.fn<Reporter["stopped"]>(async () => {}),
      noted: vi.fn<Reporter["noted"]>(async () => {}),
    };
    const api = {
      comment: vi.fn(async () => {}),
      release: vi.fn(async () => {}),
      statusIds: vi.fn(async () => ({ approved: "todo", review: "in_review", done: "done" })),
    } as unknown as ApiClient;

    const deliveries = {} as Record<Name, Delivery>;
    const workspaces = {} as Record<Name, Workspace>;
    const quarantined: { index: number; reason: string }[] = [];
    const repositories: RepositoryRunDeps[] = names.map((name) => {
      const real = createWorkspace(
        workerConfig({ repoPath: clones[name], worktreeRoot: join(dir, "cp-worktrees"), baseBranch: "main" }),
        createRunner(),
        gitPath,
        () => ({}),
        origins[name],
        { name: "worker", email: "worker@example.com" },
      );
      const workspace: Workspace =
        over.createFails === name
          ? {
              ...real,
              create: async () => {
                throw new PoisonedCheckoutError("filter.x.smudge (local)");
              },
            }
          : real;
      workspaces[name] = workspace;
      const delivery: Delivery = {
        push: vi.fn(async () => {}),
        takenBy: vi.fn(async () => null),
        pushAside: vi.fn(async () => "bp-1/worker-2"),
        onRemote: vi.fn(async () => false),
        holdsUnpublished: vi.fn(async () => false),
        continuing: () => {
          throw new Error("this run started from base");
        },
        openPr: vi.fn(async () => `https://github.com/acme/${name}/pull/${name === "api" ? 3 : 9}`),
        merge: vi.fn(async () => "merged" as const),
        isPrivate: vi.fn(async () => false),
        linkRelated: vi.fn(async () => {}),
        noteBaseMoved: vi.fn(async () => {}),
        pullRequestState: vi.fn(async () => "open" as const),
        ...over.delivery?.[name],
      };
      deliveries[name] = delivery;
      return {
        id: `id-${name}`,
        name,
        remote: origins[name],
        config: workerConfig({ repoPath: clones[name], worktreeRoot: join(dir, "cp-worktrees"), baseBranch: "main" }),
        workspace,
        base: real,
        createDelivery: () => delivery,
      };
    });

    const seen: { repositories?: { name: string; path: string }[]; cwd?: string; brief?: Parameters<Executor["execute"]>[0]["brief"] }[] = [];
    const executor: Executor = {
      execute: vi.fn(async ({ repositories: refs, worktreePath, brief, onContext }: Parameters<Executor["execute"]>[0]) => {
        onContext?.(CONTEXT_SENT);
        seen.push({ repositories: refs?.map((r) => ({ name: r.name, path: r.path })), cwd: worktreePath, brief });
        const byName = Object.fromEntries((refs ?? []).map((r) => [r.name, r.path])) as Record<Name, string>;
        over.write?.(byName, seen.length - 1);
        return { kind: "result" as const, result: over.result?.(seen.length - 1) ?? COMPLETED };
      }),
    };

    const gateRuns: { gate: string; path: string; home: string }[] = [];
    const gateTimeouts: number[] = [];
    const gateFor: PipelineDeps["gateFor"] = (entry, _runner, timeoutMs) => (gateTimeouts.push(timeoutMs), {
      name: entry.name,
      run: async (context) => {
        gateRuns.push({ gate: entry.key, path: context.worktreePath, home: context.gateHome.path });
        return over.gates?.[entry.key]?.(context) ?? { ok: true, reason: "" };
      },
    });

    const deps: SeveralRepositoriesDeps = {
      config: workerConfig({ worktreeRoot: join(dir, "api-wt"), repoPath: clones.api, ...(over.ceilingMs ? { runCeilingMs: over.ceilingMs } : {}), ...over.commands }),
      now: over.now,
      api,
      boardColumns: async () => [
        { id: "todo", role: "approved" },
        { id: "in_progress", role: "active" },
        { id: "in_review", role: "review" },
        { id: "done", role: "done" },
      ],
      createReporter: () => reporter,
      repositories,
      baseTests: over.baseTests,
      executor,
      collectDiff: (runner, path, baseSha) => collectDiff(runner, gitPath, path, baseSha),
      gateFor,
      gitPath,
      runner: over.onGit ? watchedRunner(over.onGit) : createRunner(),
      recordRun: vi.fn(),
      signal: over.signal,
      logError: vi.fn(),
      quarantineCheckout: (_project, index, reason) => quarantined.push({ index, reason }),
    };
    return { deps, reporter, deliveries, workspaces, seen, gateRuns, gateTimeouts, quarantined };
  }

  const write = (path: string, file: string, text: string) => writeFileSync(join(path, file), text);
  const baseOf = (name: Name) => git(clones[name], "rev-parse", "refs/remotes/origin/main").trim();
  // The linked worktrees a clone has, the main one not counted
  const linkedWorktrees = (name: Name) => git(clones[name], "worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length - 1;
  const pushedTo = (run: ReturnType<typeof build>, name: Name) => vi.mocked(run.deliveries[name].push).mock.calls;

  it("hands the agent the whole task, and records what it was told around it (BP-1275)", async () => {
    const run = build();
    const sent = { epic: true, links: 2, fields: 1, cut: false, characters: 900 };
    const execute = vi.fn<Executor["execute"]>(async ({ onContext }) => {
      onContext?.(sent);
      return { kind: "result", result: COMPLETED };
    });
    const task = { ...taskWith(IMPLEMENT), taskContext: { fields: [{ name: "Size", value: "M" }], epic: null, links: [] } };

    await runTaskInRepositories({ ...run.deps, executor: { execute } }, task);

    expect(execute.mock.calls[0][0].task.taskContext).toEqual(task.taskContext);
    expect(vi.mocked(run.deps.recordRun).mock.calls[0][1].taskContext).toEqual(sent);
  });

  it("commits a given picture in no repository, and looks for it in each (BP-1287)", async () => {
    const shot = Buffer.from("\x89PNG\r\n\x1a\nwhat the person saw", "latin1");
    const picture = { fileId: "6a9d0f0b5d781bded2cb9901", from: "description" as const, path: "/tmp/p/picture-1.png", mark: markOf(shot) };
    const run = build();
    const execute = vi.fn<Executor["execute"]>(async ({ onPictures, repositories = [] }) => {
      onPictures?.([picture]);
      writeFileSync(join(repositories[0].path, "a.ts"), "export {};\n");
      writeFileSync(join(repositories[1].path, "shot.png"), shot);
      return { kind: "result", result: COMPLETED };
    });

    await runTaskInRepositories({ ...run.deps, executor: { execute } }, taskWith(IMPLEMENT, PUSH));

    expect(run.reporter.failed.mock.calls[0][1]).toContain('web: refusing to commit a picture of the task: "shot.png"');
    expect(pushedTo(run, "api")).toEqual([]);
    expect(pushedTo(run, "web")).toEqual([]);
    expect(linkedWorktrees("web")).toBe(1);
    expect(vi.mocked(run.deps.recordRun).mock.calls[0][1].pictures).toBe(1);
  });

  it("commits and pushes each repository the agent changed, opens a pull request in each and lists them in one another", async () => {
    const run = build({ write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); } });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH, PR));

    for (const name of names) {
      expect(pushedTo(run, name)).toHaveLength(1);
      const [, branch, commit, baseSha] = pushedTo(run, name)[0];
      expect(branch).toBe("bp-1/worker");
      expect(baseSha).toBe(baseOf(name));
      expect(vi.mocked(run.deliveries[name].takenBy).mock.calls[0][3]).toBe(baseSha);
      expect(commit).toMatch(/^[0-9a-f]{40}$/);
    }
    const [url] = [run.reporter.delivered.mock.calls[0][1]];
    expect(url).toBe("https://github.com/acme/api/pull/3, https://github.com/acme/web/pull/9");
    expect(vi.mocked(run.deliveries.api.linkRelated)).toHaveBeenCalledWith(expect.any(String), "https://github.com/acme/api/pull/3", ["https://github.com/acme/web/pull/9"]);
    expect(vi.mocked(run.deliveries.web.linkRelated)).toHaveBeenCalledWith(expect.any(String), "https://github.com/acme/web/pull/9", ["https://github.com/acme/api/pull/3"]);
    expect(run.reporter.requeued).not.toHaveBeenCalled();
    expect(run.reporter.failed).not.toHaveBeenCalled();
  });

  describe("a run a person stopped from its task (BP-1278)", () => {
    function stoppedInAGate(over: Parameters<typeof build>[0] = {}) {
      const controller = new AbortController();
      return build({
        write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
        gates: {
          "diff-size": async () => {
            controller.abort(new StoppedByPerson("Ann"));
            return { ok: false, reason: "killed" };
          },
        },
        signal: controller.signal,
        ...over,
      });
    }

    it("puts what was committed on the usual branch in each repository, and ends as stopped", async () => {
      const run = stoppedInAGate();

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH, PR));

      for (const name of names) expect(pushedTo(run, name)).toHaveLength(1);
      expect(run.reporter.stopped).toHaveBeenCalledWith(expect.anything(), "Ann", expect.stringContaining("on the branch `bp-1/worker` in api, web"));
      expect(run.reporter.gateRejected).not.toHaveBeenCalled();
      expect(vi.mocked(run.deps.recordRun).mock.calls[0][1]).toMatchObject({ outcome: "stopped", detail: "stopped by Ann" });
      expect(names.map(linkedWorktrees)).toEqual([0, 0]);
    });

    it("overwrites nobody's commits: all of it goes aside when one repository's branch is taken", async () => {
      const run = stoppedInAGate({ delivery: { web: { takenBy: vi.fn(async () => "`bp-1/worker` holds commits by Jan") } } });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH, PR));

      for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
      expect(run.reporter.stopped.mock.calls[0][2]).toContain("api `bp-1/worker-2`, web `bp-1/worker-2`");
      expect(run.reporter.stopped.mock.calls[0][2]).not.toContain("worktrees are kept");
      expect(names.map(linkedWorktrees)).toEqual([0, 0]);
    });

    it("says of each repository what its push came to, when one got no answer", async () => {
      const silent = vi.fn<Delivery["push"]>(async () => { throw new UnansweredPushError("git push timed out after 120000ms"); });
      const run = stoppedInAGate({ delivery: { web: { push: silent } } });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH, PR));

      const work = run.reporter.stopped.mock.calls[0][2];
      expect(work).toContain("- api: on the branch `bp-1/worker`");
      expect(work).toContain("- web: the worker could not confirm the push, so `bp-1/worker` may or may not have it");
      expect(vi.mocked(run.deps.recordRun).mock.calls[0][1]).not.toHaveProperty("pushedCommits");
      expect(names.map(linkedWorktrees)).toEqual([1, 1]);
    });

    it("keeps the worktrees when one repository's work could not be put aside", async () => {
      const taken = vi.fn(async () => "`bp-1/worker` holds commits by Jan");
      const pushAside = vi.fn<Delivery["pushAside"]>(async () => { throw new Error("remote hung up"); });
      const run = stoppedInAGate({ delivery: { web: { takenBy: taken, pushAside } } });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH, PR));

      expect(run.reporter.stopped.mock.calls[0][2]).toMatch(/api `bp-1\/worker-2`.*could not be pushed under another name in web/);
      expect(run.reporter.stopped.mock.calls[0][2]).not.toContain("This step");
      expect(run.reporter.stopped.mock.calls[0][2]).toContain("worktrees are kept");
      expect(names.map(linkedWorktrees)).toEqual([1, 1]);
    });

    const writesBoth = (w: Record<Name, string>, text: string) => { write(w.api, "api.txt", text); write(w.web, "web.txt", text); };

    it("commits nothing of the first step when the stop lands in it, though its agent ended with a result", async () => {
      const controller = new AbortController();
      const run = build({
        write: (w) => { writesBoth(w, "half\n"); controller.abort(new StoppedByPerson("Ann")); },
        signal: controller.signal,
      });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH));

      for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
      expect(run.reporter.stopped.mock.calls[0][2]).toContain("Nothing had been committed");
      expect(names.map(linkedWorktrees)).toEqual([0, 0]);
    });

    it("pushes what the earlier step committed and nothing of the one the stop lands in", async () => {
      const controller = new AbortController();
      const run = build({
        write: (w, call) => {
          writesBoth(w, call === 0 ? "whole\n" : "half\n");
          if (call === 1) controller.abort(new StoppedByPerson("Ann"));
        },
        signal: controller.signal,
      });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, POLISH, PUSH));

      for (const name of names) {
        expect(pushedTo(run, name)).toHaveLength(1);
        expect(git(clones[name], "show", `${pushedTo(run, name)[0][2]}:${name}.txt`)).toBe("whole\n");
      }
      expect(run.reporter.stopped.mock.calls[0][2]).toContain("on the branch `bp-1/worker` in api, web");
      expect(names.map(linkedWorktrees)).toEqual([0, 0]);
    });

    it("still names the other branches when the stop lands while the work is put there and the remote then goes away", async () => {
      const controller = new AbortController();
      const takenBy = vi
        .fn<Delivery["takenBy"]>()
        .mockResolvedValueOnce("`bp-1/worker` holds commits by Jan")
        .mockRejectedValue(new Error("could not read the remote"));
      const pushAside = vi.fn<Delivery["pushAside"]>(async () => {
        controller.abort(new StoppedByPerson("Ann"));
        return "bp-1/worker-2";
      });
      const run = build({ write: (w) => writesBoth(w, "a\n"), delivery: { web: { takenBy, pushAside } }, signal: controller.signal });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

      const work = run.reporter.stopped.mock.calls[0][2];
      expect(work).toContain("could not read the remote");
      expect(work).toContain("- api: on the branch `bp-1/worker-2`\n- web: on the branch `bp-1/worker-2`");
      expect(work).not.toContain("worktrees are kept");
      expect(names.map(linkedWorktrees)).toEqual([0, 0]);
    });

    it.each<[Name, string[]]>([
      ["web", ["- api: on the branch `bp-1/worker`", "- web: not pushed"]],
      ["api", ["- api: not pushed", "- web: not pushed"]],
    ])("names every repository with what happened to it when the push of %s fails", async (failing, lines) => {
      const push = vi.fn<Delivery["push"]>(async () => { throw new Error("remote hung up"); });
      const run = stoppedInAGate({ delivery: { [failing]: { push } } });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH, PR));

      const work = run.reporter.stopped.mock.calls[0][2];
      expect(work).toContain(`${failing}: Error: remote hung up.`);
      for (const line of lines) expect(work).toContain(line);
      expect(work).toContain("worktrees are kept");
      expect(work).toContain("until the next attempt on this task rebuilds them");
      expect(names.map(linkedWorktrees)).toEqual([1, 1]);
    });

    it("tells an earlier commit that is on the branch from the last one that is not", async () => {
      let pushes = 0;
      const push = vi.fn<Delivery["push"]>(async () => { if (++pushes > 1) throw new Error("remote hung up"); });
      const run = stoppedInAGate({ write: (w, call) => writesBoth(w, `${call}\n`), delivery: { web: { push } } });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, POLISH, GATE));

      const work = run.reporter.stopped.mock.calls[0][2];
      expect(work).toContain("- api: on the branch `bp-1/worker`");
      expect(work).toContain("- web: an earlier commit is on the branch `bp-1/worker`, the last one is not pushed");
    });

    it("pushes nothing from a checkout the agent tampered with, and keeps it", async () => {
      const controller = new AbortController();
      const run = build({
        write: (w) => writesBoth(w, "a\n"),
        gates: {
          "diff-size": async ({ worktreePath }) => {
            rmSync(join(worktreePath, ".git"));
            writeFileSync(join(worktreePath, ".git"), "gitdir: /elsewhere\n");
            controller.abort(new StoppedByPerson("Ann"));
            return { ok: false, reason: "killed" };
          },
        },
        signal: controller.signal,
      });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH));

      for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
      expect(run.reporter.stopped.mock.calls[0][2]).toContain("refusing to push: the checkout now has api:");
      expect(run.reporter.stopped.mock.calls[0][2]).toContain("worktrees are kept");
    });

    it("keeps the worktrees and says where they are when the commit under way failed", async () => {
      const controller = new AbortController();
      const run = build({ write: (w) => writesBoth(w, "a\n"), signal: controller.signal });
      const real = run.deps.runner;
      run.deps.runner = {
        ...real,
        run: async (command, args, options) => {
          if (!args.includes("add")) return real.run(command, args, options);
          controller.abort(new StoppedByPerson("Ann"));
          return { code: 1, stdout: "", stderr: "fatal: no space left", timedOut: false };
        },
      };

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH));

      const work = run.reporter.stopped.mock.calls[0][2];
      expect(work).toContain("Nothing had been committed.");
      for (const name of names) expect(work).toContain(`${name}: \`${run.seen[0].repositories?.find((each) => each.name === name)?.path}\``);
      expect(names.map(linkedWorktrees)).toEqual([1, 1]);
    });

    it("ends as stopped, with no worktree left, when the stop cuts short the making of one", async () => {
      const controller = new AbortController();
      const run = build({ signal: controller.signal });
      run.deps.repositories[1].workspace = {
        ...run.deps.repositories[1].workspace,
        create: async () => {
          controller.abort(new StoppedByPerson("Ann"));
          throw new Error("git fetch was killed");
        },
      };

      expect(await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH))).toBeUndefined();

      expect(run.reporter.stopped).toHaveBeenCalledWith(expect.anything(), "Ann", expect.stringContaining("Nothing had been committed"));
      expect(run.reporter.released).not.toHaveBeenCalled();
      expect(names.map(linkedWorktrees)).toEqual([0, 0]);
    });

    it("ends as stopped when what the stop interrupted throws", async () => {
      const controller = new AbortController();
      const run = build({
        write: (w) => writesBoth(w, "a\n"),
        gates: {
          "diff-size": async () => {
            controller.abort(new StoppedByPerson("Ann"));
            throw new Error("the gate was killed");
          },
        },
        signal: controller.signal,
      });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH));

      expect(run.reporter.stopped).toHaveBeenCalledTimes(1);
      expect(run.reporter.requeued).not.toHaveBeenCalled();
    });

    const merging = (merge: Delivery["merge"]) => {
      const controller = new AbortController();
      const run = build({ write: (w) => writesBoth(w, "a\n"), signal: controller.signal });
      vi.mocked(run.deliveries.api.merge).mockImplementation(async (...args) => {
        controller.abort(new StoppedByPerson("Ann"));
        return merge(...args);
      });
      return run;
    };

    it("merges nothing when the stop lands before the first merge is sent", async () => {
      const run = merging(async (_path, _url, _sha, signal) => {
        if (signal?.aborted) throw new Error(STOPPED_BEFORE_MERGE);
        return "merged";
      });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR, MERGE));

      expect(run.deliveries.web.merge).not.toHaveBeenCalled();
      expect(run.reporter.merged).not.toHaveBeenCalled();
      expect(run.reporter.stopped.mock.calls[0][2]).toContain("Its pull requests: https://github.com/acme/api/pull/3, https://github.com/acme/web/pull/9.");
    });

    it("does not say the pull requests are unmerged when a merge under way failed unconfirmed", async () => {
      const run = merging(async () => { throw new Error("gh pr merge timed out: merge state could not be confirmed"); });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR, MERGE));

      const work = run.reporter.stopped.mock.calls[0][2];
      expect(work).toContain("A merge was already under way and failed: api: Error: gh pr merge timed out");
      expect(work).not.toContain("not merged");
    });

    it("names every repository and every worktree when each has a long reason", async () => {
      const takenBy = vi.fn<Delivery["takenBy"]>(async () => `\`bp-1/worker\` holds commits by ${"Jan and others ".repeat(150)}`);
      const pushAside = vi.fn<Delivery["pushAside"]>(async () => { throw new Error("remote hung up"); });
      const run = stoppedInAGate({ delivery: { api: { takenBy, pushAside }, web: { takenBy, pushAside } } });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH));

      const work = run.reporter.stopped.mock.calls[0][2];
      expect(work.length).toBeLessThan(2000);
      for (const name of names) expect(work).toContain(`${name}: \`bp-1/worker\` holds commits by Jan`);
      for (const { path } of run.seen[0].repositories ?? []) expect(work).toContain(`\`${path}\``);
    });

    it("posts no second comment when the stop cuts short the look at the base branches", async () => {
      const controller = new AbortController();
      const run = build({ write: (w) => writesBoth(w, "a\n"), signal: controller.signal });
      for (const repository of run.deps.repositories) {
        repository.base = { ...repository.base!, changedOnBase: async () => { controller.abort(new StoppedByPerson("Ann")); throw new Error("git fetch was killed"); } };
      }

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR, MERGE));

      expect(run.reporter.stopped).toHaveBeenCalledOnce();
      expect(run.reporter.noted).not.toHaveBeenCalled();
    });

    it("says nothing was committed when the stop lands in the first step", async () => {
      const controller = new AbortController();
      const run = build({ write: () => controller.abort(new StoppedByPerson("Ann")), signal: controller.signal });

      await runTaskInRepositories(run.deps, taskWith(READ, IMPLEMENT, PUSH));

      for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
      expect(run.reporter.stopped.mock.calls[0][2]).toContain("Nothing had been committed");
      expect(names.map(linkedWorktrees)).toEqual([0, 0]);
    });

    it("finishes merging every repository once the first is merged", async () => {
      const controller = new AbortController();
      const merge = (stop: boolean) =>
        vi.fn<Delivery["merge"]>(async (_path, _url, _sha, signal) => {
          if (signal?.aborted) throw new Error("the run was stopped before the merge");
          if (stop) controller.abort(new StoppedByPerson("Ann"));
          return "merged";
        });
      const run = build({
        write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
        delivery: { api: { merge: merge(true) }, web: { merge: merge(false) } },
        signal: controller.signal,
      });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR, MERGE));

      expect(run.reporter.merged).toHaveBeenCalled();
      expect(run.reporter.stopped).not.toHaveBeenCalled();
    });
  });

  // BP-1292
  it("pushes to the usual branch in no repository when one holds somebody else's commits, and says where the work is", async () => {
    const run = build({
      write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
      delivery: { web: { takenBy: vi.fn(async () => "`bp-1/worker` holds commits by Jan"), pushAside: vi.fn(async () => "bp-1/worker-3") } },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH, PR));

    for (const name of names) {
      expect(pushedTo(run, name)).toHaveLength(0);
      expect(vi.mocked(run.deliveries[name].openPr)).not.toHaveBeenCalled();
      const commit = vi.mocked(run.deliveries[name].takenBy).mock.calls[0][2];
      expect(commit).toMatch(/^[0-9a-f]{40}$/);
      expect(vi.mocked(run.deliveries[name].pushAside)).toHaveBeenCalledWith(expect.any(String), "bp-1/worker", commit, baseOf(name));
    }
    const reason = run.reporter.failed.mock.calls[0][1];
    expect(reason).toContain("web: `bp-1/worker` holds commits by Jan");
    expect(reason).toContain("on other branches, with no pull request opened from them: api `bp-1/worker-2`, web `bp-1/worker-3`. Delete a branch once nobody needs it");
    expect(reason.indexOf("bp-1/worker-3")).toBeLessThan(reason.indexOf("by Jan"));
    expect(vi.mocked(run.deps.recordRun).mock.calls.at(-1)![1]).toMatchObject({ outcome: "failed", stoppedAtMerge: false, pullRequests: [], pushedCommits: [] });
  });

  it("ends with the agent's question, delivers nothing and says where earlier work is", async () => {
    const question = { text: "Which database?", reason: "It decides the schema", options: ["Postgres", "Mongo"], recommended: "Mongo" };
    const run = build({
      write: (w, call) => { if (call === 0) write(w.api, "api.txt", "a\n"); },
      result: (call) => (call === 0 ? COMPLETED : { ...COMPLETED, status: "needs_answer", question }),
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, { ...IMPLEMENT, name: "Polish" }, PUSH, PR));

    expect(run.reporter.asked).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { ...question, optionsLeftOut: 0, step: IMPLEMENT.key, stepName: "Polish", stepIndex: 1 },
      expect.stringMatching(/^What the run committed in .*api.* is not pushed\. It is only on the worker host, in .*web/)
    );
    expect(run.reporter.blocked).not.toHaveBeenCalled();
    for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
    expect(vi.mocked(run.deps.recordRun).mock.calls[0][1]).toMatchObject({ outcome: "blocked", detail: expect.stringContaining("Which database?") });
  });

  it("records what it had pushed when a later step ends with a question", async () => {
    const question = { text: "Which database?", reason: "", options: [], recommended: "" };
    const run = build({
      write: (w, call) => { if (call === 0) write(w.api, "api.txt", "a\n"); },
      result: (call) => (call === 0 ? COMPLETED : { ...COMPLETED, status: "needs_answer", question }),
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, TESTS, PUSH, { ...IMPLEMENT, name: "Polish" }, PR));

    expect(run.reporter.asked).toHaveBeenCalledTimes(1);
    expect(run.reporter.asked.mock.calls[0][2]).toMatch(/^What the agent wrote after the last push is only on the worker host/);
    expect(run.deps.recordRun).toHaveBeenCalledTimes(1);
    const record = vi.mocked(run.deps.recordRun).mock.calls[0][1];
    expect(record).toMatchObject({ outcome: "blocked", detail: expect.stringContaining("Which database?"), pullRequests: [] });
    expect(record.pushedCommits).toEqual([{ repositoryId: "id-api", commit: pushedTo(run, "api")[0][2], checks: [{ name: "Tests", result: "passed" }] }]);
  });

  it("does not deny the pull requests an earlier step of the run opened", async () => {
    const run = build({
      write: (w, call) => { write(w.api, `api${call}.txt`, "a\n"); write(w.web, `web${call}.txt`, "w\n"); },
      delivery: { web: { takenBy: vi.fn().mockResolvedValueOnce(null).mockResolvedValue("`bp-1/worker` holds commits by Jan") } },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR, { ...IMPLEMENT, name: "Polish" }, PUSH));

    for (const name of names) expect(pushedTo(run, name)).toHaveLength(1);
    const reason = run.reporter.failed.mock.calls[0][1];
    expect(reason).toMatch(/is open|are open/);
    expect(reason).toContain("This step pushed nothing to `bp-1/worker` in any repository.");
    expect(reason).not.toMatch(/Nothing of this run was pushed|no pull request was opened/);
    expect(vi.mocked(run.deliveries.api.pushAside).mock.calls[0][2]).not.toBe(pushedTo(run, "api")[0][2]);
    expect(vi.mocked(run.deps.recordRun).mock.calls.at(-1)![1]).toMatchObject({
      outcome: "failed",
      stoppedAtMerge: false,
      pullRequests: [
        { url: "https://github.com/acme/api/pull/3", commit: pushedTo(run, "api")[0][2], checks: [] },
        { url: "https://github.com/acme/web/pull/9", commit: pushedTo(run, "web")[0][2], checks: [] },
      ],
    });
  });

  it("records for each repository the commit its own pull request has when a later push reached only the first", async () => {
    const run = build({
      write: (w, call) => { write(w.api, `api${call}.txt`, "a\n"); write(w.web, `web${call}.txt`, "w\n"); },
      delivery: { web: { push: vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new BranchTakenError("`bp-1/worker` holds commits by Jan", "bp-1/worker-2")) } },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR, { ...IMPLEMENT, name: "Polish" }, PUSH));

    const [api, web] = names.map((name) => pushedTo(run, name).map((call) => call[2]));
    expect([api.length, web.length]).toEqual([2, 2]);
    expect(vi.mocked(run.deps.recordRun).mock.calls.at(-1)![1].pullRequests).toEqual([
      { url: "https://github.com/acme/api/pull/3", commit: api[1], checks: [] },
      { url: "https://github.com/acme/web/pull/9", commit: web[0], checks: [] },
    ]);
  });

  it("says which repository's work could not go to another branch, and keeps the worktrees", async () => {
    const run = build({
      write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
      delivery: {
        web: { takenBy: vi.fn(async () => "`bp-1/worker` holds commits by Jan"), pushAside: vi.fn(async () => Promise.reject(new Error("remote hung up"))) },
      },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH, PR));

    const reason = run.reporter.failed.mock.calls[0][1];
    expect(reason).toContain("opened from them: api `bp-1/worker-2`. Delete a branch");
    expect(reason).toMatch(/could not be pushed under another name in web \(.*remote hung up/);
    expect(names.map(linkedWorktrees)).toEqual([1, 1]);
  });

  describe("with tests that were red on base", () => {
    const red = (...tests: string[]) => ({ ok: false, reason: "the test suite failed", suite: { code: 1, tests, lines: new Map<string, number>(), fingerprint: "", lastLines: [] } });
    const isWeb = (path: string) => existsSync(join(path, "package.json")) && readFileSync(join(path, "package.json"), "utf8").includes('"web"');

    it("ends the run for the repository they are in, pushing nothing and keeping the worktrees", async () => {
      const run = build({
        baseTests: createBaseTests(),
        write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
        gates: { "test-run": async ({ worktreePath }) => (isWeb(worktreePath) ? red("old.test.ts > adds") : { ok: true, reason: "" }) },
      });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, TESTS, PUSH));

      const [, answer, branch, where] = run.reporter.redOnBase.mock.calls[0];
      expect(answer).toMatchObject({ remote: origins.web, tests: ["old.test.ts > adds"], baseSha: git(clones.web, "rev-parse", "HEAD").trim() });
      expect(branch).toBe("main");
      expect(where).toContain("the web repository. Nothing was pushed, in any repository");
      expect(run.reporter.gateRejected).not.toHaveBeenCalled();
      expect(vi.mocked(run.deps.recordRun).mock.calls[0][1]).toMatchObject({ outcome: "machineFault", detail: expect.stringContaining("in web, the tests were already failing on base") });
      for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
      expect(run.gateRuns).toHaveLength(3);
      // The run's own two are kept, and base's is gone
      expect([linkedWorktrees("api"), linkedWorktrees("web")]).toEqual([1, 1]);
    });

    it("refuses as before what fails only with the change", async () => {
      const run = build({
        baseTests: createBaseTests(),
        write: (w) => write(w.api, "api.txt", "a\n"),
        gates: { "test-run": async ({ worktreePath }) => red(...["old", ...(existsSync(join(worktreePath, "api.txt")) ? ["new"] : [])]) },
      });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, TESTS, PUSH));

      expect(run.reporter.redOnBase).not.toHaveBeenCalled();
      expect(run.reporter.gateRejected).toHaveBeenCalledWith(expect.anything(), "Tests", expect.stringContaining("the test suite failed"), "", expect.any(String), expect.stringContaining("Only with this change:\n\n- `new`"));
    });

    it("is released, and blamed on nobody, when the run is stopped while base is asked", async () => {
      const stop = new AbortController();
      let runs = 0;
      const run = build({
        baseTests: createBaseTests(),
        write: (w) => write(w.api, "api.txt", "a\n"),
        gates: { "test-run": async () => { if (++runs === 2) stop.abort("cancelled"); return red("old"); } },
      });

      await runTaskInRepositories({ ...run.deps, signal: stop.signal }, taskWith(IMPLEMENT, TESTS, PUSH));

      expect(runs).toBe(2);
      expect(run.reporter.released).toHaveBeenCalled();
      expect(run.reporter.gateRejected).not.toHaveBeenCalled();
      expect(run.reporter.redOnBase).not.toHaveBeenCalled();
    });

    it.each([["ends on it", false], ["is stopped while base is asked", true]])("records the tests as refused on the commit already pushed when the run %s", async (_when, stops) => {
      const stop = new AbortController();
      let asked = 0;
      const run = build({
        baseTests: createBaseTests(),
        write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
        gates: {
          "test-run": async ({ worktreePath }) => {
            if (!isWeb(worktreePath)) return { ok: true, reason: "" };
            if (++asked === 2 && stops) stop.abort("cancelled");
            return red("old");
          },
        },
      });

      await runTaskInRepositories({ ...run.deps, signal: stop.signal }, taskWith(IMPLEMENT, PUSH, TESTS));

      expect(run.deps.recordRun).toHaveBeenCalledTimes(1);
      const record = vi.mocked(run.deps.recordRun).mock.calls[0][1];
      expect(record).toMatchObject({ outcome: stops ? "released" : "machineFault", pullRequests: [] });
      expect(record.pushedCommits).toEqual([
        { repositoryId: "id-api", commit: pushedTo(run, "api")[0][2], checks: [{ name: "Tests", result: "passed" }] },
        { repositoryId: "id-web", commit: pushedTo(run, "web")[0][2], checks: [{ name: "Tests", result: "refused" }] },
      ]);
    });

    it("says which repository's tests pass, so that what was red there is asked again", async () => {
      const baseTests = { ask: vi.fn(), runOnBase: vi.fn(), passed: vi.fn() };
      const run = build({ baseTests, write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); }, gates: { "test-run": async () => ({ ok: true, reason: "" }) } });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, TESTS, PUSH));

      expect(baseTests.passed.mock.calls.map(([remote]) => remote)).toEqual([origins.api, origins.web]);
    });
  });

  it("tells each pull request what its own base changed meanwhile", async () => {
    const run = build({
      write: (w) => {
        for (const name of names) write(w[name], "README.md", "mine\n");
        write(clones.web, "README.md", "theirs\n");
        git(clones.web, "commit", "-qam", "theirs");
        git(clones.web, "push", "-q", "origin", "HEAD:main");
      },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

    const told = (name: Name) => vi.mocked(run.deliveries[name].noteBaseMoved).mock.calls.map(([, url, moved]) => [url, moved.files]);
    expect(told("api")).toEqual([["https://github.com/acme/api/pull/3", []]]);
    expect(told("web")).toEqual([["https://github.com/acme/web/pull/9", ["README.md"]]]);
  });

  it("reports the fault before any step on commands that cannot pass, and ends the pass", async () => {
    const run = build({ commands: { buildCommand: "sh b" } });

    const disposition = await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, TESTS, PUSH));

    expect(disposition).toBe("settings-fault");
    expect(run.seen).toHaveLength(0);
    expect(run.reporter.settingsFault).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("no test command"));
    expect(run.reporter.released).not.toHaveBeenCalled();
  });

  it("does not stop a run over a program one repository lacks, whose gate may not run there", async () => {
    write(clones.api, "gradlew", "#!/bin/sh\n");
    chmodSync(join(clones.api, "gradlew"), 0o755);
    git(clones.api, "add", ".");
    git(clones.api, "commit", "-qm", "gradlew");
    git(clones.api, "push", "-q", "origin", "HEAD:main");
    const run = build({ commands: { testCommand: "./gradlew test" }, write: (w) => write(w.api, "api.txt", "a\n") });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, TESTS, PUSH));

    expect(run.seen).toHaveLength(1);
    expect(pushedTo(run, "api")).toHaveLength(1);
  });

  it("empties the gates' home of a repository with a new commit, and only that one", async () => {
    const homes: Record<string, boolean> = {};
    let webHome = "";
    const run = build({
      commands: { testCommand: "sh t" },
      write: (w) => {
        write(w.api, "api.txt", "a\n");
        for (const path of [w.api, w.web]) writeFileSync(`${path}.home/left`, "x");
        webHome = `${w.web}.home`;
      },
      gates: {
        "test-run": async (context) => {
          homes.api = existsSync(`${context.gateHome.path}/left`);
          homes.web = existsSync(`${webHome}/left`);
          return { ok: true, reason: "" };
        },
      },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, TESTS));

    expect(run.gateRuns).toHaveLength(1);
    expect(homes).toEqual({ api: false, web: true });
  });

  it("takes what a passed gate left in a repository as read, on a project's own commands", async () => {
    const run = build({
      commands: { testCommand: "sh t" },
      write: (w) => write(w.api, "api.py", "a\n"),
      gates: {
        "test-run": async (context) => {
          mkdirSync(join(context.worktreePath, ".pytest_cache", "v"), { recursive: true });
          write(context.worktreePath, ".pytest_cache/.gitignore", "*\n");
          write(context.worktreePath, ".pytest_cache/v/lastfailed", "{}\n");
          return { ok: true, reason: "" };
        },
      },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, TESTS, GATE, PUSH));

    expect(run.reporter.failed).not.toHaveBeenCalled();
    expect(pushedTo(run, "api")).toHaveLength(1);
  });

  it("hands the agent every worktree, the first one its working directory", async () => {
    const run = build({ write: (w) => write(w.api, "api.txt", "a\n") });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT));

    expect(run.seen).toHaveLength(1);
    expect(run.seen[0].repositories?.map((r) => r.name)).toEqual(["api", "web"]);
    expect(run.seen[0].cwd).toBe(run.seen[0].repositories?.[0].path);
    expect(new Set(run.seen[0].repositories?.map((r) => r.path)).size).toBe(2);
  });

  // BP-987. The single-repository path named the coding CLI and this one did not, so a Codex step of
  // a project with two repositories ran on Claude Code with a Codex model's name
  it("tells the executor which coding CLI a step runs on, as the one-repository path does", async () => {
    const run = build({ write: (w) => write(w.api, "api.txt", "a\n") });

    await runTaskInRepositories(run.deps, taskWith({ ...IMPLEMENT, provider: "codex", model: "gpt-5" }));

    expect(run.seen[0].brief).toMatchObject({ provider: "codex", model: "gpt-5" });
  });

  it("pushes nothing when one repository has a symlink in place of .github", async () => {
    const run = build({
      write: (w) => {
        write(w.api, "api.txt", "a\n");
        mkdirSync(join(w.web, "docs", "workflows"), { recursive: true });
        write(w.web, "docs/workflows/ci.yml", "on: push\n");
        symlinkSync("docs", join(w.web, ".github"));
      },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH));

    for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
    expect(run.reporter.failed.mock.calls[0][1]).toContain("`.github` → `docs`");
  });

  it("pushes nothing when the links of one repository lead out of it together", async () => {
    const run = build({
      write: (w) => {
        write(w.api, "api.txt", "a\n");
        mkdirSync(join(w.web, "a", "b"), { recursive: true });
        symlinkSync("../..", join(w.web, "a", "b", "top"));
        symlinkSync("a/b/top/..", join(w.web, "x"));
      },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH));

    for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
    expect(run.reporter.failed.mock.calls[0][1]).toContain("lead out of the checkout (`x` → `a/b/top/..`)");
  });

  it("pushes nothing when one repository has its linked workflows edited", async () => {
    mkdirSync(join(clones.web, "ci"));
    mkdirSync(join(clones.web, ".github"));
    write(clones.web, "ci/x.yml", "on: push\n");
    symlinkSync("../ci", join(clones.web, ".github", "workflows"));
    git(clones.web, "add", ".");
    git(clones.web, "commit", "-qm", "linked workflows");
    git(clones.web, "push", "-q", "origin", "HEAD:main");
    const run = build({ write: (w) => (write(w.api, "api.txt", "a\n"), write(w.web, "ci/x.yml", "on: pull_request\n")) });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH));

    for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
    expect(run.reporter.failed.mock.calls[0][1]).toContain("`ci/x.yml`, which the link `.github/workflows` leads to");
  });

  it("leaves a repository the agent did not change with no gate, no push and no pull request", async () => {
    const run = build({ write: (w) => write(w.api, "api.txt", "a\n") });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH, PR));

    expect(pushedTo(run, "web")).toHaveLength(0);
    expect(vi.mocked(run.deliveries.web.openPr)).not.toHaveBeenCalled();
    expect(run.gateRuns.map((g) => g.gate)).toEqual(["diff-size"]);
    expect(run.reporter.delivered.mock.calls[0][1]).toBe("https://github.com/acme/api/pull/3");
    // with one pull request there is nobody to list it with
    expect(vi.mocked(run.deliveries.api.linkRelated)).not.toHaveBeenCalled();
  });

  it("refuses a run in which the agent changed no repository, pushing nothing", async () => {
    const run = build();

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH));

    expect(run.reporter.gateRejected).toHaveBeenCalledWith(expect.anything(), "Size", expect.stringContaining("changed no repository"), "");
    for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
    // kept, for a person to look at
    expect(linkedWorktrees("api")).toBe(1);
    expect(linkedWorktrees("web")).toBe(1);
  });

  it("pushes nothing anywhere when a gate refuses the change in one repository, and says which", async () => {
    const run = build({
      write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
      gates: { "diff-size": async (context) => (existsSync(join(context.worktreePath, "web.txt")) ? { ok: false, reason: "too big" } : { ok: true, reason: "" }) },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH, PR));

    for (const name of names) {
      expect(pushedTo(run, name)).toHaveLength(0);
      expect(vi.mocked(run.deliveries[name].openPr)).not.toHaveBeenCalled();
    }
    const [, gate, reason, branch, , beside] = run.reporter.gateRejected.mock.calls[0];
    expect(gate).toBe("Size");
    expect(reason).toBe("In web: too big");
    expect(beside).toMatch(/^Nothing was pushed, in any repository: .* The work is in the worktrees on the worker host, until the next attempt on this task rebuilds them: api: `.*web: `/);
    // no branch was pushed, so none is promised
    expect(branch).toBe("");
  });

  // The gates run entry by entry across the repositories, so the second repository's refusal is known
  // before anything of the first has been pushed
  it.each(["claude", "codex"] as const)("gives the reviewer on %s what a person answered, in each repository (BP-1303)", async (provider) => {
    const reviewer = askedReviewer(provider);
    try {
      const run = build({
        write: ({ api, web }) => {
          write(api, "a.ts", "export const a = 1;\n");
          write(web, "b.ts", "export const b = 1;\n");
        },
        gates: { review: reviewer.gate.run },
      });

      await runTaskInRepositories(run.deps, { ...taskWith(IMPLEMENT, REVIEW, PUSH), lastQuestion: ANSWERED });

      expect(reviewer.asked).toHaveLength(2);
      for (const asked of reviewer.asked) expect(asked).toMatch(ANSWER_AS_ASKED);
      expect(pushedTo(run, "web")).toHaveLength(1);
    } finally {
      reviewer.remove();
    }
  });

  it.each(["claude", "codex"] as const)("tells the reviewer on %s, in each repository, that it does not have a file an answer names (BP-1325)", async (provider) => {
    const reviewer = askedReviewer(provider);
    const [first] = ANSWERED.answers;
    try {
      const run = build({
        write: ({ api, web }) => {
          write(api, "a.ts", "export const a = 1;\n");
          write(web, "b.ts", "export const b = 1;\n");
        },
        gates: { review: reviewer.gate.run },
      });
      const lastQuestion = { ...ANSWERED, answers: [{ ...first, body: "As in /api/uploads/6512f0a1b2c3d4e5f6a70004" }] };

      await runTaskInRepositories(run.deps, { ...taskWith(IMPLEMENT, REVIEW, PUSH), lastQuestion });

      expect(reviewer.asked).toHaveLength(2);
      for (const asked of reviewer.asked) expect(asked).toContain("You do not have any uploaded file that the task or an answer names by its address");
    } finally {
      reviewer.remove();
    }
  });

  it("runs a gate in every changed repository before the next entry", async () => {
    const run = build({ write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); } });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH));

    expect(run.gateRuns.map((g) => g.gate)).toEqual(["diff-size", "diff-size"]);
    expect(new Set(run.gateRuns.map((g) => g.path)).size).toBe(2);
    for (const gate of run.gateRuns) expect(gate.home).toBe(`${gate.path}.home`);
  });

  describe("the run's ceiling across the repositories of one gate", () => {
    const MINUTE = 60_000;
    const twoChanged = (spend: number) => {
      let clock = 0;
      return build({
        now: () => clock,
        ceilingMs: 20 * MINUTE,
        write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
        gates: { "diff-size": async () => { clock += spend; return { ok: true, reason: "" }; } },
      });
    };

    it("cuts the second repository's time limit to what is left of the run", async () => {
      const run = twoChanged(15 * MINUTE);

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH));

      expect(run.gateTimeouts).toEqual([10 * MINUTE, 5 * MINUTE]);
      expect(run.gateRuns).toHaveLength(2);
    });

    it("hands the task back, pushing nothing, when the first repository's gate used the run up", async () => {
      const run = twoChanged(19.8 * MINUTE);

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH));

      expect(run.gateRuns).toHaveLength(1);
      expect(run.reporter.requeued).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("before the Size gate reached"));
      for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
    });
  });

  it("pushes nothing when the history of one repository is not what the run made", async () => {
    const run = build({
      write: (w) => {
        write(w.api, "api.txt", "a\n");
        write(w.web, "web.txt", "w\n");
      },
    });
    // The agent's step ends with a commit the worker did not make, in web only
    const executor = run.deps.executor;
    const original = executor.execute;
    executor.execute = async (options) => {
      const outcome = await original(options);
      const web = options.repositories?.find((r) => r.name === "web");
      if (web) {
        writeFileSync(join(web.path, "smuggled.txt"), "x\n");
        git(web.path, "add", "smuggled.txt");
        git(web.path, "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "not the worker's");
      }
      return outcome;
    };

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH));

    for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
    expect(run.reporter.failed).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("refusing to push anything"));
  });

  describe("a repository the agent tampered with and never meant to change", () => {
    const rewritePointer = (w: Record<Name, string>) =>
      // A linked worktree's .git is a file; rewriting it is what BP-794 found a step could do
      writeFileSync(join(w.web, ".git"), "gitdir: /tmp/somewhere-else\n");

    // The step that wrote it also commits, in every repository, and the commit refuses first
    it("is found at the commit of the step that did it, in a repository it did not change", async () => {
      const run = build({ write: (w) => { write(w.api, "api.txt", "a\n"); rewritePointer(w); } });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH));

      expect(run.gateRuns).toEqual([]);
      for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
      expect(run.reporter.failed.mock.calls[0][1]).toMatch(/web/);
    });

    // A step that cannot commit has no commit to refuse in, so the next thing to look is the gate's vetting,
    // or the delivery's: each is exercised alone below
    const laterTamper = (w: Record<Name, string>, call: number) => {
      if (call === 0) write(w.api, "api.txt", "a\n");
      else rewritePointer(w);
    };

    it("is found before a gate runs anywhere", async () => {
      const run = build({ write: laterTamper });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, READ, GATE));

      expect(run.gateRuns).toEqual([]);
      expect(run.reporter.failed.mock.calls[0][1]).toContain("web worktree");
    });

    it("is found before a push, with no gate in the sequence", async () => {
      const run = build({ write: laterTamper });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, READ, PUSH));

      for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
      expect(run.reporter.failed.mock.calls[0][1]).toMatch(/refusing to push: the checkout now has web:/);
    });

    it("is found before the agent's next step is spawned", async () => {
      const run = build({ write: laterTamper });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, READ, READ));

      expect(run.seen).toHaveLength(2);
      expect(run.reporter.failed.mock.calls[0][1]).toMatch(/refusing to run Read: the checkout now has web:/);
    });
  });

  // Entry by entry: the second gate does not start in any repository until the first has finished in all
  it("runs the second gate in no repository until the first has run in every one", async () => {
    const run = build({ write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); } });
    const SECOND: SnapshotEntry = { key: "test-presence", kind: "gate", name: "Tests", gateKind: "test-presence" };

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, SECOND));

    expect(run.gateRuns.map((g) => g.gate)).toEqual(["diff-size", "diff-size", "test-presence", "test-presence"]);
  });

  // BP-1077. The disposition is what tells the wiring to hold claims
  it("says when a step's fault was claude with no login", async () => {
    const run = build();
    run.deps.executor.execute = vi.fn(async () => ({ kind: "machine_fault" as const, message: CLAUDE_SIGNED_OUT }));

    expect(await runTaskInRepositories(run.deps, taskWith(IMPLEMENT))).toBe("session-fault");
  });

  it("says when a gate's fault was claude with no login", async () => {
    const run = build({
      write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
      gates: { [GATE.key]: async () => ({ ok: false, reason: CLAUDE_SIGNED_OUT, machineFault: true }) },
    });

    expect(await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE))).toBe("session-fault");
  });

  it("rolls back every worktree and quarantines the checkout that failed when one cannot be made", async () => {
    const run = build({ createFails: "web" });

    const disposition = await runTaskInRepositories(run.deps, taskWith(IMPLEMENT));

    expect(disposition).toBe("machine-fault");
    expect(run.quarantined).toEqual([{ index: 1, reason: expect.stringContaining("carries") }]);
    // the first repository's worktree is gone too
    expect(linkedWorktrees("api")).toBe(0);
    expect(linkedWorktrees("web")).toBe(0);
    expect(run.seen).toHaveLength(0);
    expect(run.reporter.released).toHaveBeenCalled();
  });

  it("merges in the project's order, and says what merged and what did not when one is refused", async () => {
    const run = build({
      write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
      delivery: { web: { merge: vi.fn(async () => { throw new Error("not mergeable"); }) } },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR, MERGE));

    expect(vi.mocked(run.deliveries.api.merge)).toHaveBeenCalled();
    const message = run.reporter.failed.mock.calls[0][1];
    expect(message).toContain("web: Error: not mergeable");
    expect(message).toContain("Merged: api. Not merged: web.");
    expect(run.reporter.merged).not.toHaveBeenCalled();
  });

  it("records every pull request with the commit pushed to it, and every call's cost", async () => {
    const run = build({
      write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
      gates: { "diff-size": async (context) => { context.onCost?.(0.5); return { ok: true, reason: "" }; } },
      delivery: { web: { merge: vi.fn(async () => { throw new Error("not mergeable"); }) } },
    });
    run.deps.executor.execute = vi.fn(async ({ repositories, onCost }) => {
      for (const ref of repositories ?? []) write(ref.path, "new.txt", "n\n");
      onCost?.(undefined);
      return { kind: "result" as const, result: COMPLETED };
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, GATE, PUSH, PR, MERGE));

    expect(vi.mocked(run.deps.recordRun).mock.calls.at(-1)![1]).toMatchObject({
      outcome: "failed",
      costUsd: 1,
      costReported: false,
      stoppedAtMerge: true,
      pullRequests: [
        { url: "https://github.com/acme/api/pull/3", commit: pushedTo(run, "api")[0][2], checks: [{ name: "Size", result: "passed" }] },
        { url: "https://github.com/acme/web/pull/9", commit: pushedTo(run, "web")[0][2], checks: [{ name: "Size", result: "passed" }] },
      ],
    });
  });

  // BP-1257
  it("records each repository's own checks beside its own commit", async () => {
    const run = build({
      write: (w, call) => {
        write(w.web, "web.txt", `w${call}\n`);
        if (call === 0) write(w.api, "api.txt", "a\n");
      },
      gates: { review: async ({ worktreePath }) => ({ ok: !existsSync(join(worktreePath, "web.txt")), reason: "no" }) },
    });
    const review: SnapshotEntry = { key: "review", kind: "gate", name: "Review", gateKind: "review" };

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, TESTS, IMPLEMENT, GATE, PUSH, PR, review));

    const [api, web] = [pushedTo(run, "api")[0][2], pushedTo(run, "web")[0][2]];
    expect(api).not.toBe(web);
    expect(vi.mocked(run.deps.recordRun).mock.calls.at(-1)![1]).toMatchObject({
      outcome: "refused",
      pullRequests: [
        {
          url: "https://github.com/acme/api/pull/3",
          commit: api,
          checks: [{ name: "Tests", result: "passed" }, { name: "Size", result: "passed" }, { name: "Review", result: "passed" }],
        },
        {
          url: "https://github.com/acme/web/pull/9",
          commit: web,
          checks: [{ name: "Size", result: "passed" }, { name: "Review", result: "refused" }],
        },
      ],
    });
    const listed = (name: Name) => vi.mocked(run.deliveries[name].openPr).mock.calls[0][4]?.map((check) => check.name);
    expect(listed("api")).toEqual(["Tests", "Size"]);
    expect(listed("web")).toEqual(["Size"]);
  });

  const BUILD: SnapshotEntry = { key: "build", kind: "gate", name: "Build", gateKind: "build" };

  it.each([
    { what: "Tests over a file Build rewrote", first: BUILD, second: TESTS, change: (path: string) => write(path, "README.md", "repaired\n") },
    { what: "Build over a file Tests rewrote", first: TESTS, second: BUILD, change: (path: string) => write(path, "README.md", "repaired\n") },
    {
      what: "Tests over a new file the checkout's config hides",
      first: BUILD,
      second: TESTS,
      change: (path: string) => write(path, "README.new", "n\n"),
      config: ["status.showUntrackedFiles", "no"],
    },
    {
      what: "Tests over a changed mode the checkout's config hides",
      first: BUILD,
      second: TESTS,
      change: (path: string) => chmodSync(join(path, "README.md"), 0o755),
      config: ["core.fileMode", "false"],
    },
  ])("records no pass of $what", async ({ first, second, change, config }) => {
    if (config) git(clones.api, "config", ...config);
    const run = build({
      write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
      gates: {
        [first.key]: async ({ worktreePath }) => {
          if (existsSync(join(worktreePath, "api.txt"))) change(worktreePath);
          return { ok: true, reason: "" };
        },
      },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, first, second, GATE, PUSH, PR));

    const record = vi.mocked(run.deps.recordRun).mock.calls.at(-1)![1];
    const passed = ({ name }: SnapshotEntry) => ({ name, result: "passed" });
    expect(record).toMatchObject({ outcome: "delivered" });
    expect(record.pullRequests?.map(({ checks }) => checks)).toEqual([
      [passed(first), passed(GATE)],
      [passed(first), passed(second), passed(GATE)],
    ]);
    expect(vi.mocked(run.deliveries.api.openPr).mock.calls[0][4]?.[1]).toMatchObject({ name: second.name, result: "files-changed" });
    expect(vi.mocked(run.deps.logError!).mock.calls.flat().filter((line) => line.includes("README"))).toHaveLength(1);
  });

  it("does not say it stopped at the merge when it had no pull request to merge", async () => {
    const run = build({ write: (w) => write(w.api, "api.txt", "a\n") });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, MERGE));

    expect(vi.mocked(run.deps.recordRun).mock.calls.at(-1)![1]).toMatchObject({ outcome: "failed", stoppedAtMerge: false, pullRequests: [] });
  });

  it("names by repository a commit it pushed there without opening a pull request", async () => {
    const run = build({
      write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
      delivery: { web: { openPr: vi.fn(async () => { throw new Error("gh pr create failed (exit 1)"); }) } },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, TESTS, PUSH, PR));

    const record = vi.mocked(run.deps.recordRun).mock.calls.at(-1)![1];
    const checks = [{ name: "Tests", result: "passed" }];
    expect(record).toMatchObject({ outcome: "failed", taskContext: CONTEXT_SENT });
    expect(record.pullRequests).toEqual([{ url: "https://github.com/acme/api/pull/3", commit: pushedTo(run, "api")[0][2], checks }]);
    expect(record.pushedCommits).toEqual([{ repositoryId: "id-web", commit: pushedTo(run, "web")[0][2], checks }]);
  });

  it("names every commit it had pushed when a later check refuses one, and none when nothing was pushed", async () => {
    const both = (w: Record<Name, string>) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); };
    const refuses = { "diff-size": async ({ worktreePath }: { worktreePath: string }) => ({ ok: !existsSync(join(worktreePath, "web.txt")), reason: "no" }) };
    const after = build({ write: both, gates: refuses });
    const before = build({ write: both, gates: refuses });

    await runTaskInRepositories(after.deps, taskWith(IMPLEMENT, PUSH, GATE, PR));
    await runTaskInRepositories(before.deps, taskWith(IMPLEMENT, GATE, PUSH, PR));

    const of = (run: ReturnType<typeof build>) => vi.mocked(run.deps.recordRun).mock.calls.at(-1)![1];
    expect(of(after)).toMatchObject({ outcome: "refused", pullRequests: [] });
    expect(of(after).pushedCommits).toEqual([
      { repositoryId: "id-api", commit: pushedTo(after, "api")[0][2], checks: [{ name: "Size", result: "passed" }] },
      { repositoryId: "id-web", commit: pushedTo(after, "web")[0][2], checks: [{ name: "Size", result: "refused" }] },
    ]);
    expect(of(before)).toMatchObject({ outcome: "refused", pushedCommits: [] });
  });

  it("does not say it stopped at the merge when the second pull request could not be opened", async () => {
    const run = build({
      write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
      delivery: { web: { openPr: vi.fn(async () => { throw new Error("gh pr create failed (exit 1)"); }) } },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR, MERGE));

    expect(vi.mocked(run.deliveries.api.merge)).not.toHaveBeenCalled();
    expect(vi.mocked(run.deps.recordRun).mock.calls.at(-1)![1]).toMatchObject({
      outcome: "failed",
      stoppedAtMerge: false,
      pullRequests: [{ url: "https://github.com/acme/api/pull/3" }],
    });
  });

  it("reports a merge of every pull request as merged", async () => {
    const run = build({ write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); } });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR, MERGE));

    expect(run.reporter.merged).toHaveBeenCalledWith(expect.anything(), "https://github.com/acme/api/pull/3, https://github.com/acme/web/pull/9", "Changed it.");
    expect(run.reporter.delivered).not.toHaveBeenCalled();
  });

  describe("what one pull request says of the others", () => {
    const both = { write: (w: Record<Name, string>) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); } };

    it("never puts a private repository's pull request into a public one's description", async () => {
      const run = build({ ...both, delivery: { api: { isPrivate: vi.fn(async () => false) }, web: { isPrivate: vi.fn(async () => true) } } });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

      // api is public: it does not name the private web. web is private: it may name the public api.
      expect(vi.mocked(run.deliveries.api.linkRelated)).not.toHaveBeenCalled();
      expect(vi.mocked(run.deliveries.web.linkRelated)).toHaveBeenCalledWith(expect.any(String), "https://github.com/acme/web/pull/9", ["https://github.com/acme/api/pull/3"]);
    });

    describe("the agent's summary", () => {
      const summaryOf = (run: ReturnType<typeof build>, name: Name) => vi.mocked(run.deliveries[name].openPr).mock.calls[0][3];

      it("goes into a pull request only when no private prose could be in it", async () => {
        const run = build({ ...both, delivery: { api: { isPrivate: vi.fn(async () => false) }, web: { isPrivate: vi.fn(async () => true) } } });

        await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

        // api is public and web is private: api's description is public and may not carry a summary of both
        expect(summaryOf(run, "api")).toContain("limited to this repository's own part");
        expect(summaryOf(run, "api")).not.toContain("Changed it.");
        // web is private: its readers may see everything
        expect(summaryOf(run, "web")).toBe("Changed it.");
      });

      it("goes into every pull request when every repository is public", async () => {
        const run = build({ ...both });

        await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

        expect(summaryOf(run, "api")).toBe("Changed it.");
        expect(summaryOf(run, "web")).toBe("Changed it.");
      });

      it("is withheld from the pull request of a repository whose neighbour's visibility is unknown", async () => {
        const run = build({ ...both, delivery: { api: { isPrivate: vi.fn(async () => null) }, web: { isPrivate: vi.fn(async () => false) } } });

        await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

        // api (unknown) has only a public neighbour; web (public) has a neighbour not known to be public
        expect(summaryOf(run, "api")).toBe("Changed it.");
        expect(summaryOf(run, "web")).toContain("limited to this repository's own part");
      });

      it("treats a visibility lookup that throws as unknown", async () => {
        const run = build({ ...both, delivery: { api: { isPrivate: vi.fn(async () => { throw new Error("gh is down"); }) } } });

        await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

        expect(summaryOf(run, "web")).toContain("limited to this repository's own part");
        expect(run.reporter.delivered).toHaveBeenCalled();
      });

      it("is asked of a repository the agent did not change too, because the agent read it", async () => {
        const run = build({
          write: (w) => write(w.api, "api.txt", "a\n"),
          delivery: { api: { isPrivate: vi.fn(async () => false) }, web: { isPrivate: vi.fn(async () => true) } },
        });

        await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

        expect(vi.mocked(run.deliveries.web.isPrivate)).toHaveBeenCalled();
        expect(vi.mocked(run.deliveries.web.openPr)).not.toHaveBeenCalled();
        // api is public and the repository the agent read is private
        expect(summaryOf(run, "api")).toContain("limited to this repository's own part");
      });

      it("carries the summary of the only repository changed when the one the agent read is public", async () => {
        const run = build({ write: (w) => write(w.api, "api.txt", "a\n") });

        await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

        expect(summaryOf(run, "api")).toBe("Changed it.");
      });

      it("trusts a verdict only while the checkout's origin is still the address the server named", async () => {
        const run = build({ ...both, delivery: { api: { isPrivate: vi.fn(async () => true) }, web: { isPrivate: vi.fn(async () => true) } } });
        // the origin moves between the inventory and the pull request, as an agent that can write the shared config would move it
        git(clones.api, "remote", "set-url", "origin", "https://github.com/elsewhere/api.git");

        await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

        expect(vi.mocked(run.deliveries.api.isPrivate)).not.toHaveBeenCalled();
        // api's verdict is unknown now, so web (private) may carry the summary and api (unknown) may not
        expect(summaryOf(run, "web")).toBe("Changed it.");
        expect(summaryOf(run, "api")).toContain("limited to this repository's own part");
      });

      it("is decided from the server's remote for each repository, before any pull request exists", async () => {
        const run = build({ ...both });

        await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

        expect(vi.mocked(run.deliveries.api.isPrivate)).toHaveBeenCalledWith(expect.any(String), origins.api);
        expect(vi.mocked(run.deliveries.web.isPrivate)).toHaveBeenCalledWith(expect.any(String), origins.web);
        const asked = Math.max(...names.map((name) => vi.mocked(run.deliveries[name].isPrivate).mock.invocationCallOrder[0]));
        const opened = Math.min(...names.map((name) => vi.mocked(run.deliveries[name].openPr).mock.invocationCallOrder[0]));
        expect(asked).toBeLessThan(opened);
      });
    });

    it("treats a repository whose visibility is unknown as public, and as not known to be public", async () => {
      const run = build({ ...both, delivery: { api: { isPrivate: vi.fn(async () => null) }, web: { isPrivate: vi.fn(async () => false) } } });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

      // api (unknown) may name web (known public); web (public) may not name api (unknown)
      expect(vi.mocked(run.deliveries.api.linkRelated)).toHaveBeenCalled();
      expect(vi.mocked(run.deliveries.web.linkRelated)).not.toHaveBeenCalled();
    });

    it("does not fail the run when a description cannot be edited, and says so on the board", async () => {
      const run = build({ ...both, delivery: { api: { linkRelated: vi.fn(async () => { throw new Error("rate limited"); }) } } });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

      expect(run.reporter.delivered).toHaveBeenCalled();
      expect(run.reporter.noted).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("Could not list the other pull requests"));
    });
  });

  it("destroys every worktree once the run has delivered", async () => {
    const run = build({ write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); } });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

    for (const name of names) expect(linkedWorktrees(name)).toBe(0);
  });

  describe("when a gate refuses after an earlier push", () => {
    const suite = { code: 1, tests: ["old"], lines: new Map<string, number>(), fingerprint: "", lastLines: [] };
    const first = (w: Record<Name, string>) => write(w.api, "api.txt", "a\n");
    const both = (w: Record<Name, string>) => { first(w); write(w.web, "web.txt", "w\n"); };

    // The web repository is changed by the second step, so the first push reaches only api
    it.each([
      ["red on base", true, "only one repository", [PUSH], first],
      ["red on base", true, "both", [PUSH], both],
      ["red on base", true, "both, with pull requests open", [PUSH, PR], both],
      ["an ordinary refusal", false, "only one repository", [PUSH], first],
      ["an ordinary refusal", false, "both", [PUSH], both],
      ["an ordinary refusal", false, "both, with pull requests open", [PUSH, PR], both],
    ])("says in the comment of %s (%s) what the record says was pushed to %s", async (_what, red, _where, delivering, implement) => {
      const run = build({
        baseTests: red ? createBaseTests() : undefined,
        write: (w, call) => (call === 0 ? implement(w) : write(w.web, "late.txt", "l\n")),
        gates: { "test-run": async () => ({ ok: false, reason: "the test suite failed", suite }) },
      });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, ...delivering, { ...IMPLEMENT, name: "Polish" }, TESTS));

      const comment = red ? run.reporter.redOnBase.mock.calls[0][3] : run.reporter.gateRejected.mock.calls[0][5];
      const { pullRequests = [], pushedCommits = [] } = vi.mocked(run.deps.recordRun).mock.calls.at(-1)![1];
      const names = [...pullRequests.map(({ url, commit }) => [url, commit]), ...pushedCommits.map(({ repositoryId = "", commit }) => [repositoryId.replace("id-", ""), commit])];
      expect(names).toHaveLength(implement === first ? 1 : 2);
      expect(comment).toContain(`An earlier step of this run pushed to \`bp-1/worker\`: ${names.map(([name, commit]) => `${name} at \`${commit.slice(0, 10)}\``).join(", ")}. Nothing was pushed after that, in any repository. The work is in the worktrees`);
      expect(comment).not.toContain("Nothing was pushed, in any repository");
    });

    it.each<[string, SnapshotEntry[], (stop: { clock: number }) => Parameters<typeof build>[0], string]>([
      ["a step leaves a worktree unclean", [{ ...IMPLEMENT, name: "Polish" }], () => {
        let commits = 0;
        return { onGit: (args, cwd) => { if (args.includes("commit") && ++commits === 3) write(cwd, "left.txt", "x\n"); } };
      }, "Polish left the"],
      ["a gate is one this worker does not have", [{ ...GATE, gateKind: "unheard-of" }], () => ({}), "this worker implements no gate of kind"],
      ["a worktree is refused before the gate", [GATE], () => ({
        delivery: { web: { push: vi.fn(async (path: string) => { git(path, "init", "--quiet", join(path, "sub")); }) } },
      }), "refusing to run the Size gate over the web worktree"],
      ["the ceiling is hit between two repositories", [GATE], (at) => ({
        now: () => at.clock,
        ceilingMs: 1_200_000,
        gates: { "diff-size": async () => { at.clock += 1_190_000; return { ok: true, reason: "" }; } },
      }), "before the Size gate reached web"],
      ["the gate finds a checkout tampered with", [GATE], () => ({
        gates: { "diff-size": async () => ({ ok: false, reason: "no", tampered: "core.fsmonitor" }) },
      }), "the api checkout now has core.fsmonitor"],
    ])("says what the record says was pushed when %s", async (_when, then, over, ending) => {
      for (const pushes of [true, false]) {
        const run = build({ write: (w, call) => (call === 0 ? both(w) : write(w.web, "late.txt", "l\n")), ...over({ clock: 0 }) });
        if (then[0].gateKind === "unheard-of") run.deps.gateFor = () => null;
        if (!pushes && ending.includes("over the web")) return;

        await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, ...(pushes ? [PUSH] : []), ...then));

        const comment = [...run.reporter.failed.mock.calls, ...run.reporter.requeued.mock.calls][0][1];
        const { pushedCommits = [] } = vi.mocked(run.deps.recordRun).mock.calls.at(-1)![1];
        expect(comment).toContain(ending);
        expect(pushedCommits).toHaveLength(pushes ? 2 : 0);
        if (pushes) expect(comment).toContain(`pushed to \`bp-1/worker\`: ${pushedCommits.map(({ repositoryId = "", commit }) => `${repositoryId.replace("id-", "")} at \`${commit.slice(0, 10)}\``).join(", ")}. Nothing was pushed after that, in any repository.\n\nThe worktrees are kept`);
        else expect(comment).toContain("Nothing was pushed, in any repository: a run that spans several delivers all of them or none.\n\nThe worktrees are kept");
      }
    });

    it("never gets there when a push had no answer, which ends the run in its own words", async () => {
      const run = build({
        baseTests: createBaseTests(),
        write: both,
        gates: { "test-run": async () => ({ ok: false, reason: "the test suite failed", suite }) },
        delivery: { web: { push: vi.fn().mockRejectedValue(new UnansweredPushError("git push timed out after 120000ms")) } },
      });

      await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, TESTS));

      expect(run.reporter.redOnBase).not.toHaveBeenCalled();
      expect(run.reporter.gateRejected).not.toHaveBeenCalled();
      const reason = run.reporter.failed.mock.calls[0][1];
      expect(reason).toContain("Push failed: api `bp-1/worker` is pushed");
      expect(reason).toContain("web: Error: git push timed out after 120000ms");
      expect(reason).not.toMatch(/nothing was pushed/i);
    });
  });

  it("says nothing of pushed commits when one push got no answer and reading that remote did not settle it", async () => {
    const run = build({
      write: (w) => { write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
      delivery: { web: { push: vi.fn().mockRejectedValue(new UnansweredPushError("git push timed out after 120000ms")) } },
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

    const record = vi.mocked(run.deps.recordRun).mock.calls[0][1];
    expect(pushedTo(run, "api")).toHaveLength(1);
    expect(record).toMatchObject({ outcome: "failed", pullRequests: [] });
    expect(record).not.toHaveProperty("pushedCommits");
  });

  it.each([
    ["the run's first push", [PUSH, PR], 1],
    ["a push after its pull requests were open", [PUSH, PR, { ...IMPLEMENT, name: "Polish" }, PUSH], 2],
  ])("leaves a record of pushes it cannot answer for when it is stopped during %s", async (_when, rest, unansweredAt) => {
    const controller = new AbortController();
    let pushes = 0;
    const run = build({
      write: (w, call) => { write(w.api, `api${call}.txt`, "a\n"); write(w.web, `web${call}.txt`, "w\n"); },
      delivery: { api: { push: vi.fn(async () => {
        if (++pushes < unansweredAt) return;
        controller.abort();
        throw new UnansweredPushError("git push timed out after 120000ms");
      }) } },
      signal: controller.signal,
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, ...rest));

    expect(run.deps.recordRun).toHaveBeenCalledTimes(1);
    const record = vi.mocked(run.deps.recordRun).mock.calls[0][1];
    expect(record).toMatchObject({ outcome: "released", detail: "the run was stopped" });
    expect(record).not.toHaveProperty("pushedCommits");
    expect(record.pullRequests).toEqual(unansweredAt === 1 ? [] : [
      { url: "https://github.com/acme/api/pull/3", commit: "", checks: [] },
      { url: "https://github.com/acme/web/pull/9", commit: pushedTo(run, "web")[0][2], checks: [] },
    ]);
  });

  it.each([
    ["in its first push", "push"],
    ["in a step after it", "step"],
    ["in a gate after it", "gate"],
    ["between two steps after it", "tree"],
    ["once its last step is done", "end"],
    ["at the last pull request", "pr"],
  ])("records what it had pushed when the run is stopped %s", async (_when, at) => {
    const controller = new AbortController();
    const stop = (here: string) => { if (here === at) controller.abort(); };
    let polished = 0;
    const run = build({
      // commitAll asks for the status of each worktree first; the third one is the check of the tree after the step
      onGit: (args) => { if (polished > 0 && args.includes("status") && ++polished > 3) { stop("tree"); stop("end"); } },
      write: (w, call) => { if (call > 0) { polished = 1; return stop("step"); } write(w.api, "api.txt", "a\n"); write(w.web, "web.txt", "w\n"); },
      gates: { "diff-size": async () => { stop("gate"); return { ok: true, reason: "" }; } },
      delivery: {
        api: { push: vi.fn(async () => stop("push")) },
        web: { openPr: vi.fn(async () => { stop("pr"); return "https://github.com/acme/web/pull/9"; }) },
      },
      signal: controller.signal,
    });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, TESTS, PUSH, { ...IMPLEMENT, name: "Polish" }, ...(at === "end" ? [] : [GATE, PR])));

    const checks = [{ name: "Tests", result: "passed" }, ...(at === "pr" ? [{ name: "Size", result: "passed" }] : [])];
    const [api, web] = names.map((name) => pushedTo(run, name)[0][2]);
    expect(run.deps.recordRun).toHaveBeenCalledTimes(1);
    const record = vi.mocked(run.deps.recordRun).mock.calls[0][1];
    expect(record).toMatchObject({ outcome: "released", detail: "the run was stopped" });
    expect([record.pullRequests, record.pushedCommits]).toEqual(at === "pr"
      ? [[{ url: "https://github.com/acme/api/pull/3", commit: api, checks }, { url: "https://github.com/acme/web/pull/9", commit: web, checks }], []]
      : [[], [{ repositoryId: "id-api", commit: api, checks }, { repositoryId: "id-web", commit: web, checks }]]);
    expect(run.reporter.released).toHaveBeenCalledTimes(1);
  });

  it("stops between steps and hands the task back when the run is aborted", async () => {
    const controller = new AbortController();
    const run = build({ write: (w) => { write(w.api, "api.txt", "a\n"); controller.abort(); }, signal: controller.signal });

    await runTaskInRepositories(run.deps, taskWith(IMPLEMENT, PUSH, PR));

    expect(run.reporter.released).toHaveBeenCalled();
    expect(run.deps.recordRun).not.toHaveBeenCalled();
    for (const name of names) expect(pushedTo(run, name)).toHaveLength(0);
  });
});
