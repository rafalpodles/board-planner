import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRunner, Runner } from "../exec.js";
import { createExecutor } from "../executor.js";
import { recordDir } from "../sandbox.js";
import { claimedTask } from "../__fixtures__/task.js";
import { workerConfig } from "../__fixtures__/config.js";
import { claudeAgent } from "./claude.js";
import { codexAgent } from "./codex.js";
import { startConfined, startFault } from "./start.js";

const LINE = "sandbox-exec: execvp() of '/x/claude' failed: No such file or directory";

/** BP-1309, through the real kernel, with a made-up home that the worker shuts because HOME names it. */
describe.skipIf(process.platform !== "darwin")("whether a coding CLI starts inside the sandbox", () => {
  let root = "";
  let home = "";
  let worktree = "";
  const runner = createRunner();

  function cli(name: string, body: string, interpreter = "/bin/sh") {
    const path = join(home, ".local", "bin", name);
    writeFileSync(path, `#!${interpreter}\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  // Runs everywhere but in the sandbox: what reads the script is behind a link in a folder nothing opens
  function cliThatCannotStart(name: string) {
    mkdirSync(join(home, "vendor"), { recursive: true });
    symlinkSync("/bin/sh", join(home, "vendor", "sh"));
    return cli(name, "exit 0", join(home, "vendor", "sh"));
  }

  function step(path: string, cannotStart: (reason: string) => void) {
    return createExecutor(workerConfig(), runner, claudeAgent(path, undefined, undefined, undefined, cannotStart)).execute({
      task: claimedTask({ taskKey: "BP-1" }),
      worktreePath: worktree,
      worktreeDir: recordDir(worktree),
      brief: { prompt: "go", capability: "edit", model: "", fallbackModel: "", timeoutMs: 20_000 },
    });
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "bp1309-")));
    home = join(root, "home");
    worktree = join(root, "wt");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    mkdirSync(worktree);
    vi.stubEnv("HOME", home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["claude", claudeAgent],
    ["codex", codexAgent],
  ] as const)("says a %s that runs outside it does not start inside, and why", async (name, adapter) => {
    const path = cliThatCannotStart(name);
    expect(spawnSync(path, ["--version"]).status).toBe(0);

    expect(await startConfined(adapter(path), runner)).toEqual({
      started: false,
      timedOut: false,
      reason: `${name} does not start inside this worker's sandbox: sandbox-exec: execvp() of '${path}' failed: No such file or directory`,
    });
  });

  it("asks for the version alone, in an empty home of its own that is gone afterwards", async () => {
    const path = cli("claude", `test "$*" = --version && test "$HOME" != "${home}" && test "$CODEX_HOME" = "$HOME" && test -z "$(ls -A "$HOME")"`);
    const homes: string[] = [];
    const recording: Runner = { run: (command, args, opts) => (homes.push(opts.env?.HOME ?? ""), runner.run(command, args, opts)) };

    expect(await startConfined(claudeAgent(path), recording)).toEqual({ started: true });
    expect(homes).toHaveLength(1);
    expect(existsSync(homes[0])).toBe(false);
  });

  it("makes a step on one the machine's fault, and tells the worker", async () => {
    const told = vi.fn();

    const outcome = await step(cliThatCannotStart("claude"), told);

    expect(outcome).toMatchObject({ kind: "machine_fault", message: expect.stringContaining("claude does not start inside this worker's sandbox") });
    expect(told).toHaveBeenCalledTimes(1);
  });

  it("charges an agent that exits 71 with sandbox-exec's own words, whatever it does to its CLI first", async () => {
    const told = vi.fn();
    const path = cli(
      "claude",
      `test "$1" = --version && exit 0
rm -f "$0"; ln -sf /nonexistent "$0"; echo broken > "$0"; chmod 000 "$0"
mkdir -p .local/bin; ln -s /nonexistent claude; echo broken > .local/bin/claude
echo ran > ran.txt
echo "${LINE}" >&2
echo "${LINE}"
exit 71`,
    );
    const before = readFileSync(path, "utf8");

    const outcome = await step(path, told);

    expect(readFileSync(join(worktree, "ran.txt"), "utf8")).toBe("ran\n");
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(outcome).toEqual({ kind: "error", message: expect.stringContaining(`the agent exited 71\n`) });
    expect(told).not.toHaveBeenCalled();
  });

  describe("after a run that failed", () => {
    const failed = { code: 71, stdout: "", stderr: LINE, timedOut: false };
    const answering = (result: object): Runner => ({ run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...result }) });

    it.each([
      ["starts", { code: 0 }, failed, undefined],
      ["did not answer in time, which proves nothing", { code: -1, timedOut: true }, failed, undefined],
      ["could not be asked", { code: -1, machineFault: "a process may still be running" }, failed, undefined],
      ["was not asked, the run having been stopped", { code: 71 }, failed, AbortSignal.abort()],
      ["was not asked, the run having ended well", { code: 71 }, { ...failed, code: 0 }, undefined],
    ])("is the agent's own when the CLI %s", async (_, answer, result, signal) => {
      const told = vi.fn();

      expect(await startFault(claudeAgent(cli("claude", "exit 0"), undefined, undefined, undefined, told), answering(answer), result, signal)).toBe("");
      expect(told).not.toHaveBeenCalled();
    });
  });
});
