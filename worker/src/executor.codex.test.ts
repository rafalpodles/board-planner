import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codexAgent } from "./agents/codex.js";
import { UNCONFINED_ESCAPE_HATCH } from "./env.js";
import { createExecutor } from "./executor.js";
import { CommandResult, Runner } from "./exec.js";
import { markOf } from "./picture-leak.js";
import { NO_PICTURES } from "./pictures.js";
import { recordDir, SANDBOX_COMMAND } from "./sandbox.js";
import { claimedTask } from "./__fixtures__/task.js";
import { workerConfig } from "./__fixtures__/config.js";
import { TaskContext } from "./types.js";

/**
 * BP-987. A Codex step makes a home holding a copy of the operator's login before it spawns and must
 * remove it however the step ends: the common ends are the ones where nothing went well.
 */
const CODEX = "/opt/homebrew/bin/codex";
const scratch: string[] = [];
const made = () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "bp987-exec-")));
  scratch.push(path);
  return path;
};

let worktree: string;
let tmp: string;
let sourceHome: string;

beforeEach(() => {
  vi.stubEnv(UNCONFINED_ESCAPE_HATCH, "");
  worktree = made();
  tmp = made();
  sourceHome = made();
  writeFileSync(join(sourceHome, "auth.json"), "{}");
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

const leftovers = () => readdirSync(tmp).filter((name) => name.startsWith("cp-codex-"));

const OK = { status: "completed", summary: "s", filesChanged: [], testsAdded: [], blockedReason: "" };
const ok = (): CommandResult => ({
  code: 0,
  stdout: `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(OK) } })}\n${JSON.stringify({ type: "turn.completed" })}\n`,
  stderr: "",
  timedOut: false,
});

function executeWith(
  run: Runner["run"],
  over: {
    worktreeDir?: ReturnType<typeof recordDir>;
    sourceHome?: string;
    onCost?: (usd: number | undefined) => void;
    taskContext?: TaskContext;
    boardRules?: string[];
  } = {}
) {
  const executor = createExecutor(workerConfig(), { run }, codexAgent(CODEX, { sourceHome: over.sourceHome ?? sourceHome, tmp }));
  return executor.execute({
    task: claimedTask({ taskContext: over.taskContext ?? null, boardRules: over.boardRules ?? [] }),
    worktreePath: worktree,
    worktreeDir: over.worktreeDir ?? recordDir(worktree),
    brief: { prompt: "do it", capability: "edit", model: "gpt-x", fallbackModel: "", timeoutMs: 1000 },
    onCost: over.onCost,
  });
}

it("says a finished codex step named no price, rather than nothing at all", async () => {
  const onCost = vi.fn();

  expect(await executeWith(async () => ok(), { onCost })).toMatchObject({ kind: "result" });

  expect(onCost.mock.calls).toEqual([[undefined]]);
});

it("gives a codex step what the board holds around the task, as it does Claude Code (BP-1275)", async () => {
  const run = vi.fn<Runner["run"]>(async () => ok());

  await executeWith(run, { taskContext: { fields: [{ name: "Size", value: "M" }], epic: null, links: [] } });

  expect(run.mock.calls[0][1].join("\n")).toContain('- "Size": "M"');
});

it("gives a codex step that writes the board's rules, as it does Claude Code (BP-1277)", async () => {
  const run = vi.fn<Runner["run"]>(async () => ok());

  await executeWith(run, { boardRules: ["Money is in cents."] });

  expect(run.mock.calls[0][1].at(-1)).toContain('\n- "Money is in cents."\n\nThis step: do it\n\n---\n\nTask ');
});

it("tells a codex step to open a picture with the tool Codex has for it (BP-1287)", async () => {
  const run = vi.fn<Runner["run"]>(async () => ok());
  const given = [{ fileId: "6a9d0f0b5d781bded2cb9901", from: "description" as const, path: "/tmp/p/picture-1.png", mark: markOf(Buffer.from("x")) }];
  const executor = createExecutor(workerConfig(), { run }, codexAgent(CODEX, { sourceHome, tmp }), undefined, async () => ({ ...NO_PICTURES, given }));

  await executor.execute({ task: claimedTask(), worktreePath: worktree, worktreeDir: recordDir(worktree), brief: { prompt: "do it", capability: "edit", model: "gpt-x", fallbackModel: "", timeoutMs: 1000 } });

  expect(run.mock.calls[0][1].join("\n")).toContain("Open the ones you need with the view_image tool:");
});

describe("a codex step's run home", () => {
  it("is removed after a step that finished", async () => {
    const run = vi.fn<Runner["run"]>(async () => ok());

    expect(await executeWith(run)).toMatchObject({ kind: "result" });
    expect(leftovers()).toEqual([]);
  });

  it("is removed after a step that timed out", async () => {
    const run = vi.fn<Runner["run"]>(async () => ({ ...ok(), timedOut: true }));

    expect(await executeWith(run)).toEqual({ kind: "timeout" });
    expect(leftovers()).toEqual([]);
  });

  it("is removed after a machine fault", async () => {
    const run = vi.fn<Runner["run"]>(async () => ({ ...ok(), machineFault: "no space left" }));

    expect(await executeWith(run)).toEqual({ kind: "machine_fault", message: "no space left" });
    expect(leftovers()).toEqual([]);
  });

  it("is removed when the runner throws, and the throw is not swallowed", async () => {
    const run = vi.fn<Runner["run"]>(async () => {
      throw new Error("spawn exploded");
    });

    await expect(executeWith(run)).rejects.toThrow("spawn exploded");
    expect(leftovers()).toEqual([]);
  });

  it("is removed when the step cannot be confined, which spawns nothing", async () => {
    const dir = recordDir(worktree);
    rmSync(worktree, { recursive: true });
    const run = vi.fn<Runner["run"]>(async () => ok());

    expect(await executeWith(run, { worktreeDir: dir })).toMatchObject({ kind: "tampered" });
    expect(run).not.toHaveBeenCalled();
    expect(leftovers()).toEqual([]);
  });
});

describe("a codex step on a machine that is not signed in", () => {
  it("is a machine fault that spawns nothing and makes no home, rather than an error that spends the attempt", async () => {
    const run = vi.fn<Runner["run"]>(async () => ok());

    expect(await executeWith(run, { sourceHome: made() })).toEqual({
      kind: "machine_fault",
      message: expect.stringMatching(/not signed in.*codex login/),
    });
    expect(run).not.toHaveBeenCalled();
    expect(leftovers()).toEqual([]);
  });
});

describe("what a codex step is spawned with", () => {
  it("names the schema in its own home, and that home is the one it may write and is told of", async () => {
    const run = vi.fn<Runner["run"]>(async () => ok());
    await executeWith(run);

    const [command, args, options] = run.mock.calls[0];
    expect(command).toBe(SANDBOX_COMMAND);
    const home = options?.env?.CODEX_HOME;
    expect(home).toMatch(/cp-codex-/);
    expect(args[args.indexOf("--output-schema") + 1]).toBe(join(home!, "schema.json"));
    expect(args).toContain(`W1=${home}`);
    expect(args).toContain(`W0=${worktree}`);
  });
});

// BP-987. Which CLI a step runs on is the step's own, and a machine that lacks it says so
describe("choosing the CLI per step", () => {
  const run = vi.fn<Runner["run"]>(async () => ok());
  const executor = () =>
    createExecutor(workerConfig(), { run }, "/Users/me/.local/bin/claude", codexAgent(CODEX, { sourceHome, tmp }));
  const step = (brief: Record<string, unknown>) =>
    executor().execute({
      task: claimedTask({}),
      worktreePath: worktree,
      worktreeDir: recordDir(worktree),
      brief: { prompt: "do it", capability: "edit", model: "", fallbackModel: "", timeoutMs: 1000, ...brief } as never,
    });
  const spawned = () => run.mock.calls[0];
  const claudeOk = (): CommandResult => ({ ...ok(), stdout: `${JSON.stringify({ type: "result", result: JSON.stringify(OK) })}\n` });

  beforeEach(() => run.mockClear());

  it("runs a step with no provider on Claude Code, as every step did before", async () => {
    run.mockResolvedValueOnce(claudeOk());

    expect(await step({})).toMatchObject({ kind: "result" });
    expect(spawned()[1]).toContain("/Users/me/.local/bin/claude");
    expect(spawned()[1]).toContain("--permission-mode");
  });

  it("runs a step on Codex with the model it names, and not the Claude default", async () => {
    await step({ provider: "codex", model: "gpt-6.1-sol" });

    const args = spawned()[1];
    expect(args).toContain(CODEX);
    expect(args[args.indexOf("-m") + 1]).toBe("gpt-6.1-sol");
    expect(args).not.toContain("opus");
  });

  // BP-1138. Codex reads the repository through its shell; told it had none, it wrote blind or gave up
  it("does not tell a Codex step it has no shell, and still says the worker runs the checks after it", async () => {
    await step({ provider: "codex", model: "gpt-6.1-sol", laterChecks: ["protected-paths", "build", "test-run"] });

    const prompt = spawned()[1].at(-1) as string;
    expect(prompt).toContain("After this step the worker itself runs the build and the test suite");
    expect(prompt).not.toMatch(/no shell|cannot run anything/i);
  });

  it("still tells a Claude Code step it has no shell", async () => {
    run.mockResolvedValueOnce(claudeOk());
    await step({ laterChecks: ["build", "test-run"] });

    const args = spawned()[1];
    expect(args[args.indexOf("--append-system-prompt") + 1]).toContain("You have no shell and cannot run anything.");
  });

  it("says a step on Codex names no model, spending the attempt and starting nothing", async () => {
    expect(await step({ provider: "codex", model: "  " })).toEqual({ kind: "error", message: expect.stringMatching(/codex and names no model/) });
    expect(run).not.toHaveBeenCalled();
    expect(leftovers()).toEqual([]);
  });

  it("is a machine fault, not an error, when the machine has no Codex", async () => {
    const without = createExecutor(workerConfig(), { run }, "/Users/me/.local/bin/claude");

    const outcome = await without.execute({
      task: claimedTask({}),
      worktreePath: worktree,
      worktreeDir: recordDir(worktree),
      brief: { prompt: "do it", capability: "edit", provider: "codex", model: "gpt-5", fallbackModel: "", timeoutMs: 1000 },
    });

    expect(outcome).toEqual({ kind: "machine_fault", message: expect.stringMatching(/runs on codex, which this machine cannot run/) });
    expect(run).not.toHaveBeenCalled();
  });

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])("does not take %s, a property every object has, for a CLI", async (provider) => {
    expect(await step({ provider, model: "x" })).toMatchObject({ kind: "machine_fault" });
    expect(run).not.toHaveBeenCalled();
  });

  it("is a machine fault for a CLI this worker has never heard of, never a quiet run on Claude Code", async () => {
    expect(await step({ provider: "cursor", model: "x" })).toMatchObject({ kind: "machine_fault" });
    expect(run).not.toHaveBeenCalled();
  });
});
