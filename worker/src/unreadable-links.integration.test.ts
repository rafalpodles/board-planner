import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiClient } from "./api.js";
import { Delivery } from "./delivery.js";
import { collectDiff } from "./diff.js";
import { createRunner, Runner } from "./exec.js";
import { Executor } from "./executor.js";
import { createLoop } from "./loop.js";
import { PipelineDeps, runTask } from "./pipeline.js";
import { runTaskInRepositories } from "./pipeline-several.js";
import { createReporter } from "./reporter.js";
import { ClaimedTask, DiffStats, SnapshotEntry } from "./types.js";
import { createWorkspace } from "./workspace.js";
import { claimedTask } from "./__fixtures__/task.js";
import { workerConfig } from "./__fixtures__/config.js";
import { installedToolPath } from "./__fixtures__/tool-paths.js";

const gitPath = installedToolPath("git");
const POLLS = 8;
const ATTEMPTS = 3;
const IMPLEMENT: SnapshotEntry = { key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit" };
const GATE: SnapshotEntry = { key: "protected-paths", kind: "gate", name: "Protected files", gateKind: "protected-paths" };
const PUSH: SnapshotEntry = { key: "push", kind: "step", name: "Push", deterministic: true };

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=w", "-c", "user.email=w@example.com", ...args], { cwd, stdio: "pipe" });
}

/** A sparse partial clone: the link lies outside the sparse folders, so no checkout brings what it says. */
describe.each(["one repository", "several repositories"])("links that a partial clone did not bring, in %s", (kind) => {
  let dir: string;
  let origin: string;
  let clone: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bp1305-links-")));
    origin = join(dir, "origin");
    clone = join(dir, "clone");
    mkdirSync(join(origin, "deep"), { recursive: true });
    git(origin, "init", "--quiet", "-b", "main");
    git(origin, "config", "uploadpack.allowFilter", "true");
    writeFileSync(join(origin, "a.txt"), "a\n");
    symlinkSync("../a.txt", join(origin, "deep", "link"));
    git(origin, "add", "-A");
    git(origin, "commit", "--quiet", "-m", "base");
    git(dir, "clone", "--quiet", "--filter=blob:none", "--sparse", `file://${origin}`, clone);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // The remote is private: without the token, git may fetch nothing
  function privateRemote(refuse: (args: string[]) => boolean = () => false): Runner {
    const real = createRunner();
    return {
      run: async (command, args, opts) => {
        if (opts.env?.GH_TOKEN) return real.run(command, args, opts);
        if (refuse(args)) return { code: 128, stdout: "", stderr: "fatal: could not fetch", timedOut: false };
        return real.run(command, args, { ...opts, env: { ...opts.env, GIT_NO_LAZY_FETCH: "1" } });
      },
    };
  }

  async function poll(runner: Runner, sequence: SnapshotEntry[]) {
    const base = claimedTask({ projectId: "p1", taskKey: "BP-1", taskNumber: 1 });
    const task: ClaimedTask = { ...base, agent: { ...base.agent, sequence } };
    const board = { attempts: 0, parked: false, claims: 0, comments: [] as string[] };
    const api = {
      claim: async () => {
        if (board.parked || board.attempts >= ATTEMPTS) return null;
        board.attempts += 1;
        board.claims += 1;
        return task;
      },
      release: async (_project: string, _task: string, options?: { refund?: boolean }) => {
        if (options?.refund !== false) board.attempts -= 1;
      },
      statusIds: async () => ({ approved: "todo", review: "review", done: "done" }),
      setStatus: async () => void (board.parked = true),
      comment: async (_project: string, _task: string, body: string) => void board.comments.push(body),
    } as unknown as ApiClient;

    const diffs: DiffStats[] = [];
    const execute = vi.fn<Executor["execute"]>(async ({ worktreePath, repositories }) => {
      writeFileSync(join(repositories?.[0]?.path ?? worktreePath, "new.txt"), `${board.claims}\n`);
      return { kind: "result", result: { status: "completed", summary: "", filesChanged: [], testsAdded: [], blockedReason: "" } };
    });
    const push = vi.fn<Delivery["push"]>(async () => {});
    const config = workerConfig({ repoPath: clone, worktreeRoot: join(dir, "worktrees"), baseBranch: "main" });
    const workspace = createWorkspace(config, runner, gitPath, () => ({ GH_TOKEN: "t" }), `file://${origin}`, { name: "worker", email: "worker@example.com" });
    const createDelivery = () => ({ push, takenBy: async () => null, isPrivate: async () => false }) as unknown as Delivery;
    const shared = {
      config,
      api,
      boardColumns: async () => [
        { id: "todo", role: "approved" },
        { id: "doing", role: "active" },
        { id: "review", role: "review" },
        { id: "done", role: "done" },
      ],
      createReporter: (client: ApiClient, statusIds: Parameters<PipelineDeps["createReporter"]>[1]) => createReporter(client, statusIds, () => {}),
      executor: { execute },
      collectDiff: async (...[through, path, baseSha]: Parameters<PipelineDeps["collectDiff"]>) => {
        const diff = await collectDiff(through, gitPath, path, baseSha);
        diffs.push(diff);
        return diff;
      },
      gateFor: (entry: SnapshotEntry) => ({ name: entry.name, run: async () => ({ ok: true, reason: "" }) }),
      runner,
      gitPath,
      recordRun: () => {},
    };

    let polls = 0;
    const loop = createLoop({
      pollIntervalMs: () => 0,
      assignments: () => ["p1"],
      api,
      execute: (claimed) =>
        kind === "one repository"
          ? runTask({ ...shared, workspace, createDelivery, quarantineProject: () => {} }, claimed)
          : runTaskInRepositories(
              { ...shared, repositories: [{ id: "r-api", name: "api", remote: origin, config, workspace, createDelivery }], quarantineCheckout: () => {} },
              claimed
            ),
      sleep: async () => void (++polls >= POLLS && loop.stop()),
      log: () => {},
    });
    await loop.start();
    return { board, execute, push, diffs };
  }

  it("fetches them with the credentials of the remote before the first step, and every diff can read them", async () => {
    const { execute, push, diffs, board } = await poll(privateRemote(), [IMPLEMENT, GATE, PUSH]);

    expect(board.comments.join("\n")).not.toContain("could not");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledTimes(1);
    for (const { unchangedLinks } of diffs) expect(unchangedLinks).toEqual([{ path: "deep/link", target: "../a.txt", at: "a.txt" }]);
  }, 60_000);

  it("runs no step while they cannot be fetched, charges nothing and says what to do", async () => {
    git(clone, "remote", "set-url", "origin", `file://${join(dir, "gone")}`);

    const { board, execute } = await poll(privateRemote(), [IMPLEMENT, GATE, PUSH]);

    expect(execute).not.toHaveBeenCalled();
    expect(board).toMatchObject({ claims: POLLS, attempts: 0, parked: false });
    expect(board.comments[0]).toContain(`could not read the symlinks of main: run \`git fetch --refetch --no-filter origin\` in ${clone}`);
  }, 60_000);

  it.each([
    ["at a gate, until the attempts are spent", [IMPLEMENT, GATE, PUSH], ATTEMPTS],
    ["at the push, once, and a person has it", [IMPLEMENT, PUSH], 1],
  ])("charges a failure to read them later: %s", async (_where, sequence, runs) => {
    const { board, execute, push } = await poll(privateRemote((args) => args.includes("cat-file") && args.includes("--batch")), sequence);

    expect(execute).toHaveBeenCalledTimes(runs);
    expect(board).toMatchObject({ claims: runs, attempts: runs });
    expect(push).not.toHaveBeenCalled();
    expect(board.comments[0]).toContain("could not read where the repository's symlinks lead");
  }, 60_000);
});
