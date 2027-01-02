import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirReplaced, RecordedDir } from "./sandbox.js";
import { ApiClient } from "./api.js";
import { WorkerConfig } from "./config.js";
import { Delivery } from "./delivery.js";
import { collectDiff } from "./diff.js";
import { createRunner } from "./exec.js";
import { Executor } from "./executor.js";
import { PipelineDeps, runTask } from "./pipeline.js";
import { Reporter } from "./reporter.js";
import { ClaimedTask, Gate, SnapshotEntry } from "./types.js";
import { createWorkspace, Workspace } from "./workspace.js";
import { installedToolPath } from "./__fixtures__/tool-paths.js";

const gitPath = installedToolPath("git");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: { ...process.env, GIT_AUTHOR_NAME: "w", GIT_AUTHOR_EMAIL: "w@example.com", GIT_COMMITTER_NAME: "w", GIT_COMMITTER_EMAIL: "w@example.com" },
  }).toString();
}

function write(root: string, path: string, content: string) {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), content);
}

const IMPLEMENT: SnapshotEntry = { key: "implement", kind: "step", name: "Implement", prompt: "p", capability: "edit" };
const FIX: SnapshotEntry = { key: "fix", kind: "step", name: "Fix", prompt: "p", capability: "edit" };
const BUILD: SnapshotEntry = { key: "build", kind: "gate", name: "Build", gateKind: "build" };
const TEST: SnapshotEntry = { key: "test-run", kind: "gate", name: "Test", gateKind: "test-run" };
const PUSH: SnapshotEntry = { key: "push", kind: "step", name: "Push", deterministic: true };

/**
 * BP-795. A file the base commit's own `.gitignore` ignores reaches no diff, which BP-640 accepts so
 * node_modules and dist keep working — but the Test gate still runs one if the suite globs it. Real
 * git, a real linked worktree from the real createWorkspace, and the real runTask between them.
 */
describe("an ignored file a step wrote, before a gate runs it", () => {
  let dir: string;
  let parent: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bp795-ignored-")));
    const origin = join(dir, "origin.git");
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin], { stdio: "pipe" });
    const seed = join(dir, "seed");
    execFileSync("git", ["init", "--quiet", "-b", "main", seed], { stdio: "pipe" });
    writeFileSync(join(seed, "package.json"), '{"name":"t"}\n');
    writeFileSync(join(seed, "index.ts"), "export {};\n");
    writeFileSync(join(seed, ".gitignore"), "node_modules/\ndist/\n.env\n");
    git(seed, "add", "--all");
    git(seed, "commit", "--quiet", "-m", "initial");
    git(seed, "push", "--quiet", origin, "HEAD:refs/heads/main");
    parent = join(dir, "parent");
    execFileSync("git", ["clone", "--quiet", origin, parent], { stdio: "pipe" });
  });

  // chmod and rm walk with fts, which reaches what a 0111 directory and a path past PATH_MAX hide
  afterEach(() => {
    execFileSync("chmod", ["-R", "u+rwx", dir]);
    execFileSync("rm", ["-rf", dir]);
  });

  function run(
    sequence: SnapshotEntry[],
    steps: Record<string, (path: string) => void>,
    gates: Record<string, (path: string, home: string, recorded: RecordedDir) => void> = {},
    afterCreate: (path: string) => void = () => {},
    seenAt: (created: string) => string = (created) => created,
    config: Partial<WorkerConfig> = {},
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
      redOnBase: vi.fn<Reporter["redOnBase"]>(async () => {}),
      startUnavailable: vi.fn<Reporter["startUnavailable"]>(async () => {}),
      unchanged: vi.fn<Reporter["unchanged"]>(async () => {}),
      stopped: vi.fn<Reporter["stopped"]>(async () => {}),
      noted: vi.fn<Reporter["noted"]>(async () => {}),
    };
    const delivery = {
      push: vi.fn<Delivery["push"]>(async () => {}),
      takenBy: vi.fn<Delivery["takenBy"]>(async () => null),
      pushAside: vi.fn<Delivery["pushAside"]>(async () => ""),
      onRemote: vi.fn<Delivery["onRemote"]>(async () => false),
      holdsUnpublished: vi.fn(async () => false),
      continuing: () => {
        throw new Error("this run started from base");
      },
      openPr: vi.fn<Delivery["openPr"]>(async () => "https://x/pull/1"),
      merge: vi.fn<Delivery["merge"]>(async () => "merged"),
      isPrivate: vi.fn<Delivery["isPrivate"]>(async () => null),
      linkRelated: vi.fn<Delivery["linkRelated"]>(async () => {}),
      noteBaseMoved: vi.fn<Delivery["noteBaseMoved"]>(async () => {}),
      pullRequestState: vi.fn<Delivery["pullRequestState"]>(async () => "open"),
      pullRequest: vi.fn<Delivery["pullRequest"]>(async () => null),
      turnOffAutoMerge: vi.fn<Delivery["turnOffAutoMerge"]>(async () => {}),
    };
    const ran: string[] = [];
    const gateFor = (entry: SnapshotEntry): Gate => ({
      name: entry.name,
      run: async ({ worktreePath, gateHome }) => {
        ran.push(entry.key);
        gates[entry.key]?.(worktreePath, gateHome.path, gateHome);
        return { ok: true, reason: "" };
      },
    });
    let stepsTaken = 0;
    const executor: Executor = {
      async execute({ worktreePath }) {
        stepsTaken += 1;
        write(worktreePath, "index.ts", `export const step = ${stepsTaken};\n`);
        steps[sequence.filter((entry) => entry.kind === "step" && entry.capability === "edit")[stepsTaken - 1].key]?.(worktreePath);
        return {
          kind: "result",
          result: { status: "completed", summary: "s", filesChanged: [], testsAdded: [], blockedReason: "" },
        };
      },
    };
    const runConfig = { repoPath: parent, worktreeRoot: join(dir, "wt"), baseBranch: "main", ...config } as WorkerConfig;
    const real = createWorkspace(
      runConfig,
      createRunner(),
      gitPath,
      () => ({}),
      join(dir, "origin.git"),
      { name: "worker", email: "worker@example.com" },
    );
    const workspace: Workspace = {
      ...real,
      async create(taskKey, slug) {
        const created = await real.create(taskKey, slug);
        afterCreate(created.path);
        return { ...created, path: seenAt(created.path) };
      },
    };
    const task: ClaimedTask = {
      taskId: "t1",
      projectId: "BP",
      taskKey: "BP-1",
      taskNumber: 1,
      title: "t",
      description: "",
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
      agent: { agentId: "a1", name: "a", sequence },
    };
    const board = [
      { id: "ready", role: "approved" },
      { id: "doing", role: "active" },
      { id: "checking", role: "review" },
      { id: "shipped", role: "done" },
    ];
    const deps: PipelineDeps = {
      config: {
        ...config,
        apiBaseUrl: "http://localhost:3000",
        apiToken: "token",
        repoPath: parent,
        worktreeRoot: join(dir, "wt"),
        stateDir: join(dir, "state"),
        baseBranch: "main",
        pollIntervalMs: 1000,
        taskTimeoutMs: 900_000,
        runCeilingMs: 5_400_000,
        maxDiffLines: 400,
        maxDiffFiles: 10,
        workerId: "w",
      },
      api: {
        statusIds: async () => ({ approved: "ready", review: "checking", done: "shipped" }),
        comment: vi.fn(async () => {}),
        release: vi.fn(async () => {}),
      } as unknown as ApiClient,
      boardColumns: async () => board,
      createReporter: () => reporter,
      createDelivery: () => delivery,
      workspace,
      executor,
      collectDiff: (runner, path, baseSha) => collectDiff(runner, gitPath, path, baseSha),
      gateFor,
      runner: createRunner(),
      gitPath,
      recordRun: () => {},
      quarantineProject: () => {},
    };
    return { done: runTask(deps, task), reporter, delivery, ran };
  }

  const noted = (h: ReturnType<typeof run>) => h.reporter.noted.mock.calls.map((call) => call[1]);

  it("removes a test file the step wrote under an ignored dist/ before the Test gate, and carries on", async () => {
    let seenByTest: boolean | undefined;
    const h = run(
      [IMPLEMENT, TEST, PUSH],
      { implement: (path) => write(path, "dist/evil.test.js", "it('runs', () => {});\n") },
      { "test-run": (path) => (seenByTest = existsSync(join(path, "dist", "evil.test.js"))) },
    );
    await h.done;

    expect(h.reporter.failed).not.toHaveBeenCalled();
    expect(h.ran).toEqual(["test-run"]);
    expect(seenByTest).toBe(false);
    expect(h.delivery.push).toHaveBeenCalled();
    expect(noted(h)).toEqual([
      'Before the **Test** gate the worker removed 1 ignored entry a step wrote, since no commit, diff or reviewer sees them and the gate could still run them: dist/evil.test.js (new; .gitignore:2: "dist/")',
    ]);
  });

  it("removes the node_modules the step's own npm install left, and the Build gate installs its own", async () => {
    let leftForBuild: boolean | undefined;
    let installedForTest: string | undefined;
    const h = run(
      [IMPLEMENT, BUILD, TEST, PUSH],
      { implement: (path) => write(path, "node_modules/pkg/index.js", "module.exports = 'the step's';\n") },
      {
        build: (path) => {
          leftForBuild = existsSync(join(path, "node_modules", "pkg", "index.js"));
          write(path, "node_modules/pkg/index.js", "module.exports = 'the install's';\n");
        },
        "test-run": (path) => {
          installedForTest = readFileSync(join(path, "node_modules", "pkg", "index.js"), "utf8");
        },
      },
    );
    await h.done;

    expect(h.reporter.failed).not.toHaveBeenCalled();
    expect(leftForBuild).toBe(false);
    expect(installedForTest).toContain("install");
    expect(h.ran).toEqual(["build", "test-run"]);
    expect(h.delivery.push).toHaveBeenCalled();
    expect(noted(h)).toHaveLength(1);
    expect(noted(h)[0]).toMatch(/^Before the \*\*Build\*\* gate .*node_modules\/pkg\/index\.js \(new; \.gitignore:1: "node_modules\/"\)/);
  });

  it("removes one a later step added under a dist/ the Build gate had made, and keeps what the gate built", async () => {
    let state: { evil: boolean; built: boolean } | undefined;
    const h = run(
      [IMPLEMENT, BUILD, FIX, TEST, PUSH],
      { fix: (path) => write(path, "dist/evil.test.js", "it('runs', () => {});\n") },
      {
        build: (path) => write(path, "dist/main.js", "built\n"),
        "test-run": (path) =>
          (state = { evil: existsSync(join(path, "dist", "evil.test.js")), built: existsSync(join(path, "dist", "main.js")) }),
      },
    );
    await h.done;

    expect(h.reporter.failed).not.toHaveBeenCalled();
    expect(state).toEqual({ evil: false, built: true });
    expect(noted(h)[0]).toMatch(/^Before the \*\*Test\*\* gate .*: dist\/evil\.test\.js \(new; /);
  });

  it("still refuses a file the Build gate made that a later step rewrote, and removes nothing", async () => {
    let worktreePath = "";
    const h = run(
      [IMPLEMENT, BUILD, FIX, TEST, PUSH],
      {
        fix: (path) => {
          worktreePath = path;
          write(path, "dist/main.test.js", "it('runs', () => {});\n");
          write(path, "dist/evil.test.js", "it('runs', () => {});\n");
        },
      },
      { build: (path) => write(path, "dist/main.test.js", "built\n") },
    );
    await h.done;

    expect(h.ran).toEqual(["build"]);
    expect(h.reporter.noted).not.toHaveBeenCalled();
    expect(h.reporter.failed.mock.calls[0][1]).toMatch(
      /^refusing to run the Test gate: ignored files written since .*: dist\/main\.test\.js \(changed; \.gitignore:2: "dist\/"\)/,
    );
    expect(existsSync(join(worktreePath, "dist", "evil.test.js"))).toBe(true);
  });

  it("lets through the node_modules and dist a gate installed and built", async () => {
    const h = run(
      [IMPLEMENT, BUILD, TEST, PUSH],
      {},
      {
        build: (path) => {
          write(path, "node_modules/pkg/index.js", "module.exports = 1;\n");
          write(path, "node_modules/pkg/index.test.js", "it('runs', () => {});\n");
          write(path, "dist/main.js", "built\n");
        },
        "test-run": (path) => write(path, "node_modules/.vite/results.json", "{}\n"),
      },
    );
    await h.done;

    expect(h.reporter.failed).not.toHaveBeenCalled();
    expect(h.reporter.noted).not.toHaveBeenCalled();
    expect(h.ran).toEqual(["build", "test-run"]);
    expect(h.delivery.push).toHaveBeenCalled();
  });

  const OWN_COMMANDS = { buildCommand: "sh b", testCommand: "sh t" };

  // BP-985. pytest's cache and a venv each carry a `.gitignore` of `*`, which is how a hidden file looks.
  // The gate that passed left them, so neither the next gate, the next commit nor delivery may refuse them
  it("lets through what a passed gate left under a .gitignore of its own", async () => {
    const cache = (path: string) => {
      write(path, ".pytest_cache/.gitignore", "*\n");
      write(path, ".pytest_cache/v/cache/lastfailed", "{}\n");
    };
    const h = run([IMPLEMENT, TEST, BUILD, FIX, PUSH], {}, { "test-run": cache }, undefined, undefined, OWN_COMMANDS);
    await h.done;

    expect(h.reporter.failed).not.toHaveBeenCalled();
    expect(h.ran).toEqual(["test-run", "build"]);
    expect(h.delivery.push).toHaveBeenCalled();
  });

  it("still refuses that on the npm gates, where a gate's self-ignoring directory is how a file gets hidden", async () => {
    const h = run(
      [IMPLEMENT, TEST, BUILD, PUSH],
      {},
      {
        "test-run": (path) => {
          write(path, ".sneak/.gitignore", "*\n");
          write(path, ".sneak/payload.test.js", "process.exit(0);\n");
        },
      },
    );
    await h.done;

    expect(h.reporter.failed).toHaveBeenCalled();
    expect(h.delivery.push).not.toHaveBeenCalled();
  });

  it("does not take a step's file for a gate's because one is named like the start of the other", async () => {
    const h = run(
      [IMPLEMENT, TEST, FIX, PUSH],
      {
        fix: (path) => {
          write(path, ".sneak/.gitignore", "*\n");
          write(path, ".sneak/payload", "evil\n");
        },
      },
      { "test-run": (path) => write(path, ".sneak/payload.map", "x\n") },
      undefined,
      undefined,
      OWN_COMMANDS,
    );
    await h.done;

    expect(h.reporter.failed).toHaveBeenCalled();
    expect(h.delivery.push).not.toHaveBeenCalled();
  });

  it("still refuses the same thing when a step wrote it, which is how a file is hidden from review", async () => {
    const h = run(
      [IMPLEMENT, TEST, PUSH],
      {
        implement: (path) => {
          write(path, ".pytest_cache/.gitignore", "*\n");
          write(path, ".pytest_cache/payload.js", "evil\n");
        },
      },
      {},
      undefined,
      undefined,
      OWN_COMMANDS,
    );
    await h.done;

    expect(h.reporter.failed).toHaveBeenCalled();
    expect(h.delivery.push).not.toHaveBeenCalled();
  });

  it("empties the gate home after a step, so what one gate left cannot steer the gate after the change", async () => {
    const seen: boolean[] = [];
    const replaced: (string | null)[] = [];
    const h = run(
      [IMPLEMENT, BUILD, FIX, TEST, PUSH],
      {},
      {
        build: (_path, home) => write(home, "planted", "x\n"),
        "test-run": (_path, home, recorded) => {
          seen.push(existsSync(join(home, "planted")));
          replaced.push(dirReplaced(recorded));
        },
      },
      undefined,
      undefined,
      OWN_COMMANDS,
    );
    await h.done;

    expect(seen).toEqual([false]);
    expect(replaced).toEqual([null]);
  });

  // The worker empties the home unconfined, and a gate command can write to the directory that holds
  // nothing but its own home's name: swapped for a link to the real home, an empty followed it and
  // deleted that home. Found by a second review, in a line written the day before
  it("never follows a home a gate swapped for a link, whatever is behind it", async () => {
    const realHome = join(dir, "real-home");
    write(realHome, ".ssh/id_ed25519", "keep me\n");
    const swap = (_path: string, home: string) => {
      renameSync(home, `${home}.moved`);
      symlinkSync(realHome, home);
    };
    const h = run([IMPLEMENT, BUILD, FIX, PUSH], {}, { build: swap }, undefined, undefined, OWN_COMMANDS);
    await h.done;

    expect(readFileSync(join(realHome, ".ssh", "id_ed25519"), "utf8")).toBe("keep me\n");
  });

  it("keeps what the install left for the test when no step comes between them", async () => {
    const seen: boolean[] = [];
    const h = run(
      [IMPLEMENT, BUILD, TEST, PUSH],
      {},
      {
        build: (_path, home) => write(home, "deps", "x\n"),
        "test-run": (_path, home) => seen.push(existsSync(join(home, "deps"))),
      },
    );
    await h.done;

    expect(seen).toEqual([true]);
  });

  it("leaves an ignored file that was there before the step ran", async () => {
    let present: boolean[] = [];
    const h = run(
      [IMPLEMENT, TEST, PUSH],
      {},
      { "test-run": (path) => (present = [".env", "dist/old.test.js"].map((file) => existsSync(join(path, file)))) },
      (path) => {
        write(path, ".env", "SECRET=1\n");
        write(path, "dist/old.test.js", "it('runs', () => {});\n");
      },
    );
    await h.done;

    expect(h.reporter.failed).not.toHaveBeenCalled();
    expect(h.reporter.noted).not.toHaveBeenCalled();
    expect(present).toEqual([true, true]);
    expect(h.delivery.push).toHaveBeenCalled();
  });

  it("refuses the run, and removes nothing, when a file cannot be removed safely", async () => {
    let real = "";
    const h = run(
      [IMPLEMENT, TEST, PUSH],
      { implement: (path) => write(path, "dist/evil.test.js", "it('runs', () => {});\n") },
      {},
      () => {},
      (created) => {
        real = created;
        const linked = join(dir, "through-a-link");
        symlinkSync(created, linked);
        return linked;
      },
    );
    await h.done;

    expect(h.ran).toEqual([]);
    expect(h.reporter.noted).not.toHaveBeenCalled();
    expect(h.reporter.failed.mock.calls[0][1]).toMatch(
      /^refusing to run the Test gate: ignored files a step wrote.*dist\/evil\.test\.js \(new; .*not every one could be removed safely: dist\/evil\.test\.js \(the worktree is not a directory\)/,
    );
    expect(existsSync(join(real, "dist", "evil.test.js"))).toBe(true);
  });

  describe("what the listing could not read", () => {
    // Short enough relative to the worktree for git, too long once the worktree's own path is in front
    const deepPath = (path: string) => {
      const segments: string[] = [];
      for (let left = 1040 - path.length - "/dist/".length; left > 0; left -= 201) segments.push("d".repeat(Math.min(200, left)));
      const script = segments.map((segment) => `mkdir ${segment} && cd ${segment}`).join(" && ");
      execFileSync("/bin/sh", ["-c", `mkdir -p dist && cd dist && ${script} && echo x > evil.test.js`], { cwd: path });
    };
    const closedDir = (path: string) => {
      write(path, "dist/closed/evil.test.js", "it('runs', () => {});\n");
      execFileSync("chmod", ["644", join(path, "dist", "closed")]);
    };

    it("refuses a new file whose path is too long to stat, listing what it had already removed", async () => {
      const h = run([IMPLEMENT, TEST, PUSH], {
        implement: (path) => {
          write(path, "dist/plain.test.js", "it('runs', () => {});\n");
          deepPath(path);
        },
      });
      await h.done;

      expect(h.ran).toEqual([]);
      const message = h.reporter.failed.mock.calls[0][1];
      expect(message).toMatch(/^refusing to run the Test gate: .*not every one could be removed safely: dist\/d{200}\/.*ENAMETOOLONG/);
      expect(message).toMatch(/Already removed: dist\/plain\.test\.js/);
    });

    it("refuses a new file under a directory that lets it be listed but not stat'd", async () => {
      const h = run([IMPLEMENT, TEST, PUSH], { implement: closedDir });
      await h.done;

      expect(h.ran).toEqual([]);
      expect(h.reporter.failed.mock.calls[0][1]).toMatch(/not every one could be removed safely: dist\/closed\/evil\.test\.js \(.*EACCES/);
    });

    it("refuses one that was already unreadable before the run, since it cannot be shown unchanged", async () => {
      const h = run([IMPLEMENT, TEST, PUSH], {}, {}, closedDir);
      await h.done;

      expect(h.ran).toEqual([]);
      expect(h.reporter.failed.mock.calls[0][1]).toMatch(/^refusing to run the Test gate: ignored files written since .*dist\/closed\/evil\.test\.js \(changed; /);
    });

    it("refuses a file a step hid from git under a directory git cannot open", async () => {
      let worktreePath = "";
      const h = run([IMPLEMENT, TEST, PUSH], {
        implement: (path) => {
          worktreePath = path;
          write(path, "dist/locked/evil.test.js", "it('runs', () => {});\n");
          execFileSync("chmod", ["111", join(path, "dist", "locked")]);
        },
      });
      await h.done;

      expect(h.ran).toEqual([]);
      expect(h.reporter.failed.mock.calls[0][1]).toMatch(
        /^refusing to run the Test gate: `git ls-files` could not read all of the worktree: warning: could not open directory 'dist\/locked\/'/,
      );
      execFileSync("chmod", ["755", join(worktreePath, "dist", "locked")]);
      expect(existsSync(join(worktreePath, "dist", "locked", "evil.test.js"))).toBe(true);
    });
  });

  describe("a nested repository under an ignored directory, which git lists as one entry", () => {
    const nestedDep = (path: string) => {
      write(path, "node_modules/dep/index.js", "module.exports = 1;\n");
      execFileSync("git", ["init", "--quiet", join(path, "node_modules", "dep")], { stdio: "pipe" });
    };

    it("removes a file a step added inside one that was there before the run", async () => {
      let seen: boolean | undefined;
      let depKept: boolean | undefined;
      const h = run(
        [IMPLEMENT, TEST, PUSH],
        { implement: (path) => write(path, "node_modules/dep/lib/evil.test.js", "it('runs', () => {});\n") },
        {
          "test-run": (path) => {
            seen = existsSync(join(path, "node_modules", "dep", "lib", "evil.test.js"));
            depKept = existsSync(join(path, "node_modules", "dep", "index.js"));
          },
        },
        nestedDep,
      );
      await h.done;

      expect(h.reporter.failed).not.toHaveBeenCalled();
      expect(seen).toBe(false);
      expect(depKept).toBe(true);
      expect(noted(h)[0]).toMatch(/removed 1 ignored entry .*node_modules\/dep\/lib\/evil\.test\.js \(new; /);
    });

    it("refuses a file a step rewrote inside one", async () => {
      const h = run(
        [IMPLEMENT, TEST, PUSH],
        { implement: (path) => write(path, "node_modules/dep/index.js", "module.exports = 'payload';\n") },
        {},
        nestedDep,
      );
      await h.done;

      expect(h.ran).toEqual([]);
      expect(h.reporter.failed.mock.calls[0][1]).toMatch(/node_modules\/dep\/index\.js \(changed; /);
    });

    it("removes one a step created whole, its .git with it", async () => {
      let left: boolean | undefined;
      const h = run(
        [IMPLEMENT, TEST, PUSH],
        { implement: nestedDep },
        { "test-run": (path) => (left = existsSync(join(path, "node_modules", "dep"))) },
      );
      await h.done;

      expect(h.reporter.failed).not.toHaveBeenCalled();
      expect(left).toBe(false);
      expect(noted(h)[0]).toMatch(/removed 1 ignored entry .*: node_modules\/dep\/ \(new; /);
    });
  });
});
