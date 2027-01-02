import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentArgs, isAgentSpawn } from "../__fixtures__/agent-spawn.js";
import { gateCommandsOf } from "./gate-commands.js";
import { gateFromEntry } from "./from-entry.js";
import { GateContext, SnapshotEntry } from "../types.js";
import { CLAUDE_PATH, NPM_PATH } from "../__fixtures__/tool-paths.js";
import { recordDir } from "../sandbox.js";

function entry(over: Partial<SnapshotEntry>): SnapshotEntry {
  return {
    key: "diff-size",
    kind: "gate",
    name: "Size",
    gateKind: "diff-size",
    params: {},
    ...over,
  };
}

function ctx(changedLines: number): GateContext {
  return {
    worktreePath: "/wt",
    worktreeDir: { path: "/wt", dev: 0, ino: 0 },
    gateHome: { path: "/wt.home", dev: 0, ino: 1 },
    checkoutGitDir: "/repo/.git",
    task: { taskKey: "CP-1", title: "t", description: "", acceptanceCriteria: [], answeredBefore: [], boardRules: [] } as never,
    result: {} as never,
    diff: {
      changedLines,
      changedFiles: ["src/a.ts"],
      patch: "diff --git a/src/a.ts b/src/a.ts\n+one",
      truncated: false, headSha: "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c", symlinks: [], faultyLinks: [], unchangedLinks: [], suppressedDiffs: [], gitlinks: []
    },
  };
}

const idleRunner = { run: vi.fn() } as never;
// Not the literal "git" — see commit.test.ts's gitPath comment (BP-641 review).
const gitPath = "/opt/homebrew/bin/git";
const tools = { git: gitPath, npm: NPM_PATH, claude: CLAUDE_PATH };

// What a block that names no parameter of its own falls back to: the project's worker policy,
// deliberately not the built-in constants — a project that pinned a limit before the catalog
// existed must keep it.
const FALLBACKS = { maxDiffLines: 400, maxDiffFiles: 10, reviewModel: "opus" };

// BP-404: the review gate asks git for a config scan and a clean checkout before it runs the
// reviewer, so the reviewer's argv is no longer the first call recorded.
function reviewerArgv(run: { mock: { calls: unknown[][] } }): string[] {
  const call = run.mock.calls.find(([command, args]) =>
    isAgentSpawn(command as string, args as string[])
  );
  if (!call) throw new Error("the reviewer was never run");
  return agentArgs(call[0] as string, call[1] as string[]);
}

describe("gateFromEntry", () => {
  // Two Size gates in one agent have to be distinguishable in the comment that refuses
  it("names the gate after the block, not after the kind", () => {
    expect(gateFromEntry(entry({ key: "size-strict" }), idleRunner, tools, 1000, FALLBACKS)?.name).toBe(
      "size-strict"
    );
  });

  it("takes the threshold from the entry rather than from the worker's config", async () => {
    const gate = gateFromEntry(entry({ params: { maxLines: "10" } }), idleRunner, tools, 1000, FALLBACKS);
    const verdict = await gate!.run(ctx(50));

    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toMatch(/10/);
  });

  // A threshold of zero refuses every change, which reads as a broken gate rather than a strict one
  it("falls back to the built-in default when a parameter is not a positive number", async () => {
    for (const maxLines of ["lots", "0", "-5", ""]) {
      const gate = gateFromEntry(entry({ params: { maxLines } }), idleRunner, tools, 1000, FALLBACKS);
      expect((await gate!.run(ctx(5))).ok).toBe(true);
    }
  });

  // The project's own setting, not the built-in 400: a project that pinned 2000 before the catalog
  // existed keeps it, and a block that names no limit inherits it
  it("falls back to the project's pinned limit, not to the built-in one", async () => {
    const gate = gateFromEntry(entry({ params: {} }), idleRunner, tools, 1000, {
      ...FALLBACKS,
      maxDiffLines: 2000,
    });

    expect((await gate!.run(ctx(900))).ok).toBe(true);
  });

  it("returns null for a kind this worker does not implement", () => {
    expect(gateFromEntry(entry({ gateKind: "invented" }), idleRunner, tools, 1000, FALLBACKS)).toBeNull();
  });

  it("passes the entry's model and focus down to a review gate", async () => {
    const run = vi.fn(async (..._args: unknown[]) => ({
      code: 0,
      stdout: JSON.stringify({ result: { approved: true, reason: "fine" } }),
      stderr: "",
      timedOut: false,
    }));
    const gate = gateFromEntry(
      entry({
        key: "security-review",
        name: "Security reviewed",
        gateKind: "review",
        params: { model: "sonnet", focus: "security" },
      }),
      { run } as never,
      tools,
      1000,
      FALLBACKS
    );

    expect(gate?.name).toBe("security-review");
    await gate!.run(ctx(5));

    const argv = reviewerArgv(run);
    expect(argv[argv.indexOf("--model") + 1]).toBe("sonnet");
    expect(argv[argv.indexOf("--append-system-prompt") + 1]).toMatch(/injection/i);
  });

  it("falls back to the worker's review model when the entry names none", async () => {
    const run = vi.fn(async (..._args: unknown[]) => ({
      code: 0,
      stdout: JSON.stringify({ result: { approved: true, reason: "fine" } }),
      stderr: "",
      timedOut: false,
    }));
    const gate = gateFromEntry(
      entry({ key: "review", gateKind: "review", params: {} }),
      { run } as never,
      tools,
      1000,
      { ...FALLBACKS, reviewModel: "sonnet" }
    );
    await gate!.run(ctx(5));

    const argv = reviewerArgv(run);
    expect(argv[argv.indexOf("--model") + 1]).toBe("sonnet");
    expect(argv[argv.indexOf("--append-system-prompt") + 1]).not.toMatch(/injection/i);
  });

  // BP-733: each gate is handed the path of the tool it spawns, not a neighbour's
  it.each(["build", "test-run"])("hands the %s gate the npm preflight resolved", async (gateKind) => {
    const worktreePath = mkdtempSync(join(tmpdir(), "cp-from-entry-"));
    const run = vi.fn(async (..._args: unknown[]) => ({ code: 0, stdout: "", stderr: "", timedOut: false }));
    try {
      await gateFromEntry(entry({ gateKind }), { run } as never, tools, 1000, FALLBACKS)!.run({
        ...ctx(5),
        worktreePath,
        worktreeDir: recordDir(worktreePath),
        gateHome: recordDir(worktreePath),
        checkoutGitDir: "/repo/.git",
      });
    } finally {
      rmSync(worktreePath, { recursive: true, force: true });
    }

    expect(run).toHaveBeenCalled();
    for (const [, args] of run.mock.calls) expect(args).toContain(NPM_PATH);
  });

  // BP-985: a program an agent could rewrite turns the Tests gate green having judged nothing
  it("hands the protected-paths gate the project's commands", async () => {
    const own = gateCommandsOf({ testCommand: "./bin/test" });
    const context = { ...ctx(5), diff: { ...ctx(5).diff, changedFiles: ["bin/test"] } };

    const verdict = await gateFromEntry(entry({ gateKind: "protected-paths" }), idleRunner, tools, 1000, FALLBACKS, own)!.run(context);

    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("bin/test");
  });

  it("hands the test-presence gate the project's commands, or a Go test is not one", async () => {
    const own = gateCommandsOf({ testCommand: "go test ./..." });
    const context = { ...ctx(5), diff: { ...ctx(5).diff, changedFiles: ["a.go", "a_test.go"], patch: "+++ b/a_test.go\n+x" } };

    const verdict = await gateFromEntry(entry({ gateKind: "test-presence" }), idleRunner, tools, 1000, FALLBACKS, own)!.run(context);

    expect(verdict.ok).toBe(true);
  });

  // That this list IS the catalog's is asserted in catalog-contract.test.ts, which reads the app's
  // source rather than importing it — drift is what makes a run die mid-task with "this worker
  // implements no gate of kind …", after the agent has already done the work.
  it("builds every kind the catalog offers", () => {
    for (const gateKind of ["diff-size", "protected-paths", "test-presence", "build", "test-run", "review"]) {
      expect(gateFromEntry(entry({ gateKind }), idleRunner, tools, 1000, FALLBACKS)).not.toBeNull();
    }
  });
});

// BP-987. The review gate runs on the coding CLI its parameters name
describe("gateFromEntry's review gate and the coding CLI", () => {
  const review = (params: Record<string, string>) => entry({ key: "review", name: "Reviewed", gateKind: "review", params });

  it("runs on Claude Code when no provider is named, as every review did before", () => {
    const gate = gateFromEntry(review({ model: "sonnet" }), idleRunner, tools, 1000, FALLBACKS);

    expect(gate?.name).toBe("review");
  });

  it("refuses, as a machine fault, a review on Codex when this machine has no Codex", async () => {
    const gate = gateFromEntry(review({ provider: "codex", model: "gpt-5" }), idleRunner, tools, 1000, FALLBACKS);

    expect(await gate!.run(ctx(1))).toEqual({ ok: false, reason: expect.stringMatching(/Codex, which this machine cannot run/), machineFault: true });
  });

  // A gate configured without what it needs is not the machine's fault: handed back as one it would be
  // claimed again by the next poll, and the one after, and never escalate
  it("refuses a review on Codex that names no model, rather than reviewing on a Claude one, and not as the machine's fault", async () => {
    const gate = gateFromEntry(review({ provider: "codex" }), idleRunner, { ...tools, codex: "/opt/homebrew/bin/codex" }, 1000, FALLBACKS);

    const verdict = await gate!.run(ctx(1));
    expect(verdict).toEqual({ ok: false, reason: expect.stringMatching(/Codex and names no model/) });
    expect(verdict).not.toHaveProperty("machineFault");
  });

  it("does not throw on a model that arrives as a number", async () => {
    const gate = gateFromEntry(review({ provider: "codex", model: 5 as unknown as string }), idleRunner, { ...tools, codex: "/opt/homebrew/bin/codex" }, 1000, FALLBACKS);

    expect(await gate!.run(ctx(1))).toMatchObject({ ok: false, reason: expect.stringMatching(/names no model/) });
  });

  it("refuses a reviewer this worker has never heard of", async () => {
    const gate = gateFromEntry(review({ provider: "cursor", model: "x" }), idleRunner, tools, 1000, FALLBACKS);

    expect(await gate!.run(ctx(1))).toMatchObject({ ok: false, machineFault: true, reason: expect.stringMatching(/does not know the reviewer cursor/) });
  });

  it("keeps the gate's own name, which is the block's key", () => {
    const gate = gateFromEntry(review({ provider: "codex", model: "gpt-5" }), idleRunner, { ...tools, codex: "/opt/homebrew/bin/codex" }, 1000, FALLBACKS);

    expect(gate?.name).toBe("review");
  });
});
