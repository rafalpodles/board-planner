import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  // One for the file: the runner builds its reaper there, once
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "bp1309-tmp-")));
  afterAll(() => rmSync(temp, { recursive: true, force: true }));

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

  function step(path: string, cannotStart: (reason: string) => void = () => {}, provider: "claude" | "codex" = "claude") {
    return createExecutor(
      workerConfig(),
      runner,
      claudeAgent(path, undefined, undefined, undefined, cannotStart),
      codexAgent(path, { sourceHome: join(root, "login"), hold: cannotStart }),
    ).execute({
      task: claimedTask({ taskKey: "BP-1" }),
      worktreePath: worktree,
      worktreeDir: recordDir(worktree),
      brief: { prompt: "go", capability: "edit", provider, model: provider === "codex" ? "gpt-x" : "", fallbackModel: "", timeoutMs: 20_000 },
    });
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "bp1309-")));
    home = join(root, "home");
    worktree = join(root, "wt");
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    mkdirSync(worktree);
    vi.stubEnv("HOME", home);
    vi.stubEnv("TMPDIR", temp);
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
      reason: `${name} does not start inside this worker's sandbox: sandbox-exec: execvp() of '${path}' failed: No such file or directory${name === "claude" ? " (this check keeps ~/.claude and the Keychain shut)" : ""}`,
    });
  });

  const NEEDS: [string, boolean, string, string?][] = [
    ["finds its program through $HOME", true, 'test -x "$HOME/.local/bin/program"'],
    ["must write to $TMPDIR", false, 'echo x > "$TMPDIR/needed"'],
    ["must write to $HOME", false, 'echo x > "$HOME/needed"'],
    ["must write beside the folder it is started in", false, "echo x > ../needed"],
    ["must write to $CODEX_HOME", true, 'echo x > "$CODEX_HOME/needed"', "codex"],
  ];
  const both = NEEDS.flatMap(([need, starts, body, only]) =>
    (["claude", "codex"] as const).filter((name) => !only || name === only).map((name) => ({ name, need, starts, body })),
  );

  it.each(both)("says of a $name that $need what a step finds: $starts", async ({ name, starts, body }) => {
    mkdirSync(join(root, "login"));
    writeFileSync(join(root, "login", "auth.json"), "{}");
    cli("program", "exit 0");
    const path = cli(name, `{ ${body}; } || exit 9\ntest "$1" = --version && exit 0\necho ran > ran.txt\nexit 1`);
    const told = vi.fn();

    const outcome = await step(path, told, name);

    expect(existsSync(join(worktree, "ran.txt"))).toBe(starts);
    expect(outcome.kind).toBe(starts ? "error" : "machine_fault");
    expect(told).toHaveBeenCalledTimes(starts ? 0 : 1);
    expect((await startConfined((name === "claude" ? claudeAgent : codexAgent)(path), runner)).started).toBe(starts);
  });

  // A step with the least to write: Claude Code always has its worktree, Codex only the home made for the run
  it.each([
    ["claude", claudeAgent, true],
    ["codex", codexAgent, false],
  ] as const)("asks a %s that must write where it is started what the strictest step finds", async (name, adapter, starts) => {
    expect((await startConfined(adapter(cli(name, "echo x > needed")), runner)).started).toBe(starts);
  });

  it("asks for the version alone, in an empty folder that is gone afterwards, with the session and the keychain shut", async () => {
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", "login"), "fake");
    const path = cli("claude", 'test "$*" = --version && test -z "$(ls -A)" && ! cat "$HOME/.claude/login"');
    const asked: { cwd: string; args: string[] }[] = [];
    const recording: Runner = { run: (command, args, opts) => (asked.push({ cwd: opts.cwd, args }), runner.run(command, args, opts)) };

    expect(await startConfined(claudeAgent(path), recording)).toEqual({ started: true });
    expect(asked).toHaveLength(1);
    expect(asked[0].args[1]).toContain('(deny mach-lookup (global-name "com.apple.SecurityServer")');
    expect(existsSync(asked[0].cwd)).toBe(false);
  });

  it("does not start one whose links loop", async () => {
    symlinkSync("claude", join(home, ".local", "bin", "claude"));

    expect(await startConfined(claudeAgent(join(home, ".local", "bin", "claude")), runner)).toMatchObject({
      started: false,
      reason: expect.stringContaining("its links loop"),
    });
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

  it.each([0, -1])("does not start one that gave no answer in time, whatever it exited with (%s)", async (code) => {
    const silent: Runner = { run: async () => ({ code, stdout: "", stderr: "", timedOut: true }) };

    expect(await startConfined(claudeAgent(cli("claude", "exit 0")), silent)).toMatchObject({ started: false, timedOut: true, reason: expect.stringContaining("did not answer within 20s") });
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

    it("is not blamed on the machine when the stop came while the CLI was being asked", async () => {
      const told = vi.fn();
      const stop = new AbortController();
      const stopped: Runner = { run: async (_command, _args, opts) => (stop.abort(), { code: opts.signal?.aborted ? -1 : 0, stdout: "", stderr: "", timedOut: false }) };

      expect(await startFault(claudeAgent(cli("claude", "exit 0"), undefined, undefined, undefined, told), stopped, failed, stop.signal)).toBe("");
      expect(told).not.toHaveBeenCalled();
    });
  });
});
