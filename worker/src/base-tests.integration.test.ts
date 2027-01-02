import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workerConfig } from "./__fixtures__/config.js";
import { claimedTask } from "./__fixtures__/task.js";
import { installedToolPath } from "./__fixtures__/tool-paths.js";
import type { ApiClient } from "./api.js";
import { createBaseTests } from "./base-tests.js";
import type { Delivery } from "./delivery.js";
import { collectDiff } from "./diff.js";
import { createRunner } from "./exec.js";
import { gateFromEntry } from "./gates/from-entry.js";
import { gateCommandsOf } from "./gates/gate-commands.js";
import { PipelineDeps, runTask } from "./pipeline.js";
import { createReporter } from "./reporter.js";
import type { ClaimedTask, SnapshotEntry } from "./types.js";
import { createWorkspace } from "./workspace.js";

const gitPath = installedToolPath("git");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: { ...process.env, GIT_AUTHOR_NAME: "w", GIT_AUTHOR_EMAIL: "w@example.com", GIT_COMMITTER_NAME: "w", GIT_COMMITTER_EMAIL: "w@example.com" },
  }).toString();

const SEQUENCE: SnapshotEntry[] = [
  { key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit" },
  { key: "build", kind: "gate", name: "Builds", gateKind: "build" },
  { key: "test-run", kind: "gate", name: "Tests pass", gateKind: "test-run" },
  { key: "push", kind: "step", name: "Push", deterministic: true },
  { key: "pull-request", kind: "step", name: "Pull request", deterministic: true },
];
const PR = "https://github.com/acme/api/pull/3";

// Real clones, real worktrees, the real sandbox and the real gates and reporter. The agent writes
// files, and GitHub and the board are stood in for.
describe.skipIf(process.platform !== "darwin")("tests that were red before the run", { timeout: 60_000 }, () => {
  let dir: string;
  let origin: string;
  let clone: string;
  let worktrees: string;
  let outside: string;

  function commit(files: Record<string, string>, message = "change"): string {
    const seed = join(dir, "seed");
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(seed, name, ".."), { recursive: true });
      writeFileSync(join(seed, name), text);
      if (name.endsWith(".sh")) chmodSync(join(seed, name), 0o755);
    }
    git(seed, "add", "--all");
    git(seed, "commit", "--quiet", "-m", message);
    git(seed, "push", "--quiet", origin, "HEAD:refs/heads/main");
    return git(seed, "rev-parse", "HEAD").trim();
  }

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bp1295-")));
    origin = join(dir, "origin.git");
    clone = join(dir, "clone");
    worktrees = join(dir, "worktrees");
    outside = join(dir, "outside");
    mkdirSync(outside);
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin], { stdio: "pipe" });
    execFileSync("git", ["init", "--quiet", "-b", "main", join(dir, "seed")], { stdio: "pipe" });
    commit({
      // The home says whether the install ran for this checkout, and the worktree whether it is a fresh one
      "install.sh": `#!/bin/sh\necho "$PWD" >> installs.txt\ncp installs.txt "$HOME/deps"\n`,
      "check.sh": `#!/bin/sh
test "$(cat "$HOME/deps")" = "$PWD" || { echo "no dependencies of its own"; exit 3; }
echo x > "${outside}/planted"
echo x > "$PWD/../planted"
red=0
for file in $(ls cases | sort -R); do
  grep -q broken "cases/$file" && { echo " FAIL  cases/$file > works"; echo "   × works $$ms"; echo "    at works ($PWD/cases/$file:$$:1)"; red=1; }
done
exit $red
`,
      "cases/old.txt": "fine\n",
      "cases/other.txt": "fine\n",
      ".gitignore": "installs.txt\n",
    });
    execFileSync("git", ["clone", "--quiet", origin, clone], { stdio: "pipe" });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function rig() {
    const config = workerConfig({ repoPath: clone, worktreeRoot: worktrees, baseBranch: "main", installCommand: "./install.sh", testCommand: "./check.sh" });
    const commands = gateCommandsOf(config);
    const runner = createRunner();
    const api = {
      comment: vi.fn<ApiClient["comment"]>(async () => {}),
      setStatus: vi.fn<ApiClient["setStatus"]>(async () => {}),
      release: vi.fn<ApiClient["release"]>(async () => {}),
      statusIds: async () => ({ approved: "todo", review: "in_review", done: "done" }),
    };
    const delivery = {
      push: vi.fn<Delivery["push"]>(async () => {}),
      openPr: vi.fn<Delivery["openPr"]>(async () => PR),
      noteBaseMoved: vi.fn<Delivery["noteBaseMoved"]>(async () => {}),
    };
    const gates: { kind: string; path: string }[] = [];
    const recordRun = vi.fn<PipelineDeps["recordRun"]>();
    const baseTests = createBaseTests();
    async function run(write: (worktree: string) => void, over: Partial<ClaimedTask> = {}) {
      const workspace = createWorkspace(config, runner, gitPath, () => ({}), origin, { name: "worker", email: "worker@example.com" });
      const deps: PipelineDeps = {
        config,
        api: api as unknown as ApiClient,
        boardColumns: async () => [{ id: "todo", role: "approved" }, { id: "in_review", role: "review" }, { id: "done", role: "done" }],
        createReporter: (client, statusIds) => createReporter(client, statusIds, () => {}),
        createDelivery: () => delivery as unknown as Delivery,
        workspace,
        base: workspace,
        baseTests,
        executor: {
          execute: async ({ worktreePath }) => {
            write(worktreePath);
            return { kind: "result", result: { status: "completed", summary: "Changed it.", filesChanged: [], testsAdded: [], blockedReason: "" } };
          },
        },
        collectDiff: (pinned, path, baseSha) => collectDiff(pinned, gitPath, path, baseSha),
        gateFor: (entry, pinned, timeoutMs, fallbacks) => {
          const gate = gateFromEntry(entry, pinned, { git: gitPath, npm: "/nonexistent/npm", claude: "/nonexistent/claude" }, timeoutMs, fallbacks, commands);
          return gate && { name: gate.name, run: (context) => (gates.push({ kind: entry.gateKind ?? "", path: context.worktreePath }), gate.run(context)) };
        },
        runner,
        gitPath,
        recordRun,
        quarantineProject: vi.fn(),
      };
      const task = claimedTask({ taskKey: "BP-1", ...over });
      return runTask(deps, { ...task, agent: { ...task.agent, sequence: SEQUENCE } });
    }
    return { run, api, delivery, gates, recordRun };
  }

  const left = () => (existsSync(worktrees) ? readdirSync(worktrees) : []);

  it("end the run with the attempt given back, the work pushed and the tests named, and are remembered for the next task", async () => {
    const base = commit({ "cases/old.txt": "broken\n" });
    const r = rig();

    const disposition = await r.run((worktree) => writeFileSync(join(worktree, "feature.txt"), "x\n"));

    expect(disposition).toBeUndefined();
    expect(r.api.setStatus.mock.calls).toEqual([["CP", "t1", "in_review", { refundAttempt: true }]]);
    expect(r.api.release).not.toHaveBeenCalled();
    const [[, , body]] = r.api.comment.mock.calls;
    expect(body).toContain("did not spend an attempt");
    expect(body).toContain(`This test fails on \`main\` at \`${base.slice(0, 10)}\``);
    expect(body).toContain("- `cases/old.txt > works`");
    expect(body).toContain("pushed to `bp-1/worker`");
    expect(body).not.toContain(dir);
    expect(r.delivery.push).toHaveBeenCalledOnce();
    expect(r.delivery.openPr).not.toHaveBeenCalled();
    expect(r.recordRun.mock.calls[0][1]).toMatchObject({ outcome: "machineFault", detail: expect.stringContaining("cases/old.txt > works") });

    // The second pair is base: the same gates, in a checkout of its own that is gone again
    expect(r.gates.map(({ kind }) => kind)).toEqual(["build", "test-run", "build", "test-run"]);
    expect(new Set(r.gates.map(({ path }) => path)).size).toBe(2);
    expect(left()).toEqual([]);
    expect(git(clone, "worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(existsSync(join(outside, "planted"))).toBe(false);

    await r.run((worktree) => writeFileSync(join(worktree, "other.txt"), "x\n"), { taskId: "t2", taskKey: "BP-2" });
    expect(r.gates).toHaveLength(6);
    expect(r.api.setStatus.mock.calls[1]).toEqual(["CP", "t2", "in_review", { refundAttempt: true }]);
  });

  it("refuse the change as before when it broke one of its own, saying which", async () => {
    commit({ "cases/old.txt": "broken\n" });
    const r = rig();

    await r.run((worktree) => writeFileSync(join(worktree, "cases/other.txt"), "broken\n"));

    expect(r.api.setStatus.mock.calls).toEqual([["CP", "t1", "in_review"]]);
    const [[, , body]] = r.api.comment.mock.calls;
    expect(body).toContain("blocked the merge at the **test-run** gate");
    expect(body).toContain("Only with this change:\n\n- `cases/other.txt > works`");
    expect(r.recordRun.mock.calls[0][1]).toMatchObject({ outcome: "refused" });
  });

  it("refuse the change as before when base is green", async () => {
    const r = rig();

    await r.run((worktree) => writeFileSync(join(worktree, "cases/old.txt"), "broken\n"));

    expect(r.api.comment.mock.calls[0][2]).toContain("blocked the merge at the **test-run** gate.\n\n```question\nthe test command failed");
    expect(r.api.setStatus.mock.calls).toEqual([["CP", "t1", "in_review"]]);
  });

  it("are not looked for while the tests pass, and base moving in a file the change has is told to the pull request", async () => {
    const r = rig();
    const from = git(join(dir, "seed"), "rev-parse", "HEAD").trim();
    let to = "";

    await r.run((worktree) => {
      writeFileSync(join(worktree, "cases/old.txt"), "fine too\n");
      writeFileSync(join(worktree, "mine.txt"), "x\n");
      to = commit({ "cases/old.txt": "fine as well\n", "cases/other.txt": "fine as well\n" });
    });

    expect(r.gates).toHaveLength(2);
    expect(r.delivery.noteBaseMoved).toHaveBeenCalledWith(expect.any(String), PR, { branch: "main", from, to, files: ["cases/old.txt"] });
  });
});
