import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildGate } from "./build.js";
import { CommandResult, Runner } from "../exec.js";
import { GateContext } from "../types.js";
import { claimedTask } from "../__fixtures__/task.js";
import { recordDir, SANDBOX_COMMAND, UNCONFINED_REASON } from "../sandbox.js";
import { GIT_DEPENDENCIES_REFUSED_NOTE, LOOPBACK_ONLY_NOTE, NPM_CONFIG_PINNED, npmCacheDir } from "./confined-npm.js";
import { NPM_PATH } from "../__fixtures__/tool-paths.js";
import { UNCONFINED_ESCAPE_HATCH } from "../env.js";

const TIMEOUT_MS = 5000;

// A real directory: the gate confines both commands to it since BP-608, and seatbelt matches the
// resolved path.
let worktree = "";

beforeEach(() => {
  worktree = mkdtempSync(join(tmpdir(), "bp608-build-"));
  context.worktreePath = worktree;
  context.worktreeDir = recordDir(worktree);
});

afterEach(() => {
  rmSync(worktree, { recursive: true, force: true });
});

const context: GateContext = {
  worktreePath: "/wt",
  worktreeDir: { path: "/wt", dev: 0, ino: 0 },
  gateHome: { path: "/wt.home", dev: 0, ino: 1 },
  checkoutGitDir: "/repo/.git",
  task: claimedTask({ taskKey: "CP-1", taskNumber: 1, title: "t", description: "d" }),
  result: { status: "completed", summary: "", filesChanged: [], testsAdded: [], blockedReason: "" },
  diff: { changedLines: 10, changedFiles: ["src/a.ts"], patch: "", truncated: false, headSha: "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c" , symlinks: [], faultyLinks: [], unchangedLinks: [], suppressedDiffs: [], gitlinks: []},
};

const ok: CommandResult = { code: 0, stdout: "", stderr: "", timedOut: false };

function runner(...results: CommandResult[]) {
  const run = vi.fn<Runner["run"]>();
  for (const result of results) run.mockResolvedValueOnce(result);
  run.mockResolvedValue(ok);
  return { runner: { run }, run };
}

function slowInstall(installMs: number, ...rest: CommandResult[]) {
  vi.useFakeTimers();
  const run = vi.fn<Runner["run"]>();
  run.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(installMs);
    return ok;
  });
  for (const result of rest) run.mockResolvedValueOnce(result);
  run.mockResolvedValue(ok);
  return { runner: { run }, run };
}

describe("buildGate", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("installs dependencies before building a fresh worktree", async () => {
    const { runner: r, run } = runner(ok, ok);

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result.ok).toBe(true);
    expect(result.commands).toEqual(["npm ci --ignore-scripts --no-audit --no-fund", "npm run build"]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0][0]).toBe(SANDBOX_COMMAND);
    // The install's own arguments, after everything the sandbox wrapper put in front of them
    expect(run.mock.calls[0][1].slice(-5)).toEqual([
      NPM_PATH,
      "ci",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
    ]);
    expect(run.mock.calls[0][2].cwd).toBe(worktree);
    expect(run.mock.calls[1][1].slice(-3)).toEqual([NPM_PATH, "run", "build"]);
    expect(run.mock.calls[1][2].cwd).toBe(worktree);
  });

  /**
   * BP-608. `npm ci` runs a dependency's lifecycle scripts — `--ignore-scripts` is why it does not,
   * today — and `npm run build` runs the worktree's own build script, which the agent wrote.
   * Neither was inside a profile.
   */
  it("confines the install to the worktree, a temp directory and the npm cache", async () => {
    const { runner: r, run } = runner(ok, ok);

    await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    const args = run.mock.calls[0][1];
    const writable = args.filter((_, index) => args[index - 1] === "-D");
    expect(writable).toEqual([
      `W0=${realpathSync(worktree)}`,
      // This run's own scratch directory, inside the machine's temp tree and gone when the
      // command ends — not the whole of `/var/folders`, which every process of this user writes to
      expect.stringMatching(/^W1=.*cp-gate-/),
      `W2=${realpathSync(npmCacheDir())}`,
      // The same for the cache directory macOS names for the user (BP-1345)
      expect.stringMatching(/^W3=\/private\/var\/folders\/[^/]+\/[^/]+\/C\/cp-gate-/),
    ]);
    // npm is told where it is, or it would reach for the operator's own `~/.npm` and be denied
    expect(run.mock.calls[0][2].env?.npm_config_cache).toBe(npmCacheDir());
    expect(existsSync(npmCacheDir())).toBe(true);
    // The suite is the agent's code, and a `git add` in it must not set assume-unchanged (BP-794)
    expect(run.mock.calls[0][2].env).toMatchObject({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.ignoreStat",
      GIT_CONFIG_VALUE_0: "false",
    });
  });

  // The build does not need the cache, and it runs the agent's own script: a cache it can write is
  // one every later run on this machine installs from.
  it("does not give the build the npm cache", async () => {
    const { runner: r, run } = runner(ok, ok);

    await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    const args = run.mock.calls[1][1];
    // The list, not its length: as many entries with the npm cache swapped in for the scratch
    // directory is the same length, and that is the mistake this test exists to catch (found in review)
    expect(args.filter((_, index) => args[index - 1] === "-D")).toEqual([
      `W0=${realpathSync(worktree)}`,
      expect.stringMatching(/^W1=.*cp-gate-/),
      // The same for the cache directory macOS names for the user (BP-1345)
      expect.stringMatching(/^W2=\/private\/var\/folders\/[^/]+\/[^/]+\/C\/cp-gate-/),
    ]);
    expect(args.join(" ")).not.toContain(npmCacheDir());
  });

  // BP-720: the build script is the agent's, and reads stay open, so a credential under HOME is one
  // `fetch` away; the install is the one command that needs the registry.
  it("builds with the network limited to loopback, and installs with it open", async () => {
    const { runner: r, run } = runner(ok, ok);

    await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    const profileOf = (call: number) => run.mock.calls[call][1][run.mock.calls[call][1].indexOf("-p") + 1];
    expect(profileOf(0)).not.toContain("(deny network-outbound)");
    expect(profileOf(0)).not.toContain('(remote ip "localhost:*")');
    expect(profileOf(1)).toContain("(deny network-outbound)");
  });

  // A project `.npmrc` cannot name the git binary or a proxy for the one command with the network
  it("pins git and the proxies for the install and the build, over any project .npmrc", async () => {
    const { runner: r, run } = runner(ok, ok);

    await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(run.mock.calls[0][2].env).toMatchObject(NPM_CONFIG_PINNED);
    expect(run.mock.calls[1][2].env).toMatchObject(NPM_CONFIG_PINNED);
  });

  // An empty value loses to a project `.npmrc`, and "null" becomes the literal string for a
  // string-typed key, so only these two nullable URL keys may be pinned to it
  it("pins every key to a value that beats a project .npmrc", () => {
    const nullableNonString = ["npm_config_proxy", "npm_config_https_proxy"];

    for (const [key, value] of Object.entries(NPM_CONFIG_PINNED)) {
      expect(value, key).not.toBe("");
      if (value === "null") expect(nullableNonString, key).toContain(key);
    }
  });

  // BP-812: a git dependency is prepared by a child npm that reads non-canonical project keys over
  // every other pin, so no git dependency is fetched at all
  it("refuses git dependencies for every npm command", () => {
    expect(NPM_CONFIG_PINNED.npm_config_allow_git).toBe("none");
  });

  it("says git dependencies are refused when the install fails on one", async () => {
    const { runner: r } = runner({
      ...ok,
      code: 1,
      stderr: 'npm error code EALLOWGIT\nnpm error Fetching packages of type "git" have been disabled',
    });

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result.reason).toMatch(new RegExp(`^dependency install failed \\(exit 1; ${GIT_DEPENDENCIES_REFUSED_NOTE}\\):\\n`));
    expect(result.reason).toContain("EALLOWGIT");
  });

  it("says the network was loopback-only when the build fails", async () => {
    const { runner: r } = runner(ok, { ...ok, code: 1, stderr: "Error: connect EPERM 1.1.1.1:443" });

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result.reason).toContain(LOOPBACK_ONLY_NOTE);
  });

  it("does not claim a loopback-only network where the escape hatch left it open", async () => {
    vi.stubEnv(UNCONFINED_ESCAPE_HATCH, "1");
    try {
      const { runner: r, run } = runner(ok, { ...ok, code: 1, stderr: "Type error" });

      const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

      expect(run.mock.calls[1][0]).toBe(NPM_PATH);
      expect(result.reason).toMatch(/^build failed \(exit 1\):/);
      expect(result.reason).not.toContain(LOOPBACK_ONLY_NOTE);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses rather than installing or building unconfined", async () => {
    const { runner: r, run } = runner(ok, ok);
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });

    try {
      const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

      expect(result.ok).toBe(false);
      expect(result.reason).toContain(UNCONFINED_REASON);
      expect(result.machineFault).toBe(true);
      expect(run).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });

  // BP-733
  it("stops at the install, as the machine's fault, when a process the install started survived it", async () => {
    const { runner: gateRunner, run } = runner({ ...ok, machineFault: "a process a confined step started may still be running: cannot kill process 42" });

    const result = await buildGate(gateRunner, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result).toMatchObject({ ok: false, machineFault: true, reason: "a process a confined step started may still be running: cannot kill process 42" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("refuses as a machine fault, installing nothing, when no npm path was resolved", async () => {
    const { runner: r, run } = runner(ok, ok);

    const result = await buildGate(r, "", TIMEOUT_MS).run(context);

    expect(result).toMatchObject({
      ok: false,
      reason: "no absolute npm path was resolved; refusing to run npm by name on PATH",
      machineFault: true,
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("passes the signal through to both the install and the build, so a stop can kill either", async () => {
    const controller = new AbortController();
    const { runner: r, run } = runner(ok, ok);

    await buildGate(r, NPM_PATH, TIMEOUT_MS).run({ ...context, signal: controller.signal });

    expect(run.mock.calls[0][2].signal).toBe(controller.signal);
    expect(run.mock.calls[1][2].signal).toBe(controller.signal);
  });

  // The control for the two above: an ordinary failure of the suite or the build is the change's,
  // and must NOT be reported as the machine's — that would refund the attempt for a red build.
  it("reports a failing build as the change's, not the machine's", async () => {
    const { runner: r } = runner(ok, { ...ok, code: 1, stderr: "Type error on line 4" });

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result.ok).toBe(false);
    expect(result.machineFault).toBeFalsy();
  });

  it("rejects and carries the tail of the output", async () => {
    const { runner: r } = runner(ok, { ...ok, code: 1, stderr: "Type error on line 4" });

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/Type error on line 4/);
  });

  it("names the exit code when the build fails without printing anything", async () => {
    const { runner: r } = runner(ok, { ...ok, code: 127 });

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/127/);
  });

  it("keeps stdout when stderr carries only warnings", async () => {
    const { runner: r } = runner(ok, {
      ...ok,
      code: 1,
      stdout: "Failed to compile.\n./src/a.ts:5:10\nType error: no such property",
      stderr: "(node:1) DeprecationWarning: punycode",
    });

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/Type error: no such property/);
  });

  it("rejects on timeout", async () => {
    const { runner: r } = runner(ok, { code: -1, stdout: "", stderr: "", timedOut: true });

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/timed out/i);
  });

  it("names a failed dependency install and does not run the build", async () => {
    const { runner: r, run } = runner({
      ...ok,
      code: 1,
      stderr: "npm error code ENOTFOUND",
    });

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/install/i);
    expect(result.reason).toMatch(/ENOTFOUND/);
    expect(result.reason).not.toContain(LOOPBACK_ONLY_NOTE);
    expect(result.reason).not.toContain(GIT_DEPENDENCIES_REFUSED_NOTE);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("rejects when the dependency install times out", async () => {
    const { runner: r } = runner({ code: -1, stdout: "", stderr: "", timedOut: true });

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/install .*timed out/i);
  });

  it("truncates a long failure to the tail and says so", async () => {
    const stdout = `${"noise\n".repeat(2000)}Type error: the last line matters`;
    const { runner: r } = runner(ok, { ...ok, code: 1, stdout });

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result.reason).toMatch(/Type error: the last line matters/);
    expect(result.reason).toMatch(/truncated/i);
    expect(result.reason.length).toBeLessThan(2200);
  });

  it("gives the build only the time the install left", async () => {
    const { runner: r, run } = slowInstall(3000);

    await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(run.mock.calls[1][2].timeoutMs).toBe(TIMEOUT_MS - 3000);
  });

  it("names the budget the build actually got, not the whole one", async () => {
    const { runner: r } = slowInstall(4000, {
      code: -1,
      stdout: "",
      stderr: "",
      timedOut: true,
    });

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/timed out after 1000ms/);
    expect(result.reason).toMatch(/install took 4000ms of the 5000ms budget/);
  });

  it("says the build never started when the install consumed the budget", async () => {
    const { runner: r, run } = slowInstall(TIMEOUT_MS);

    const result = await buildGate(r, NPM_PATH, TIMEOUT_MS).run(context);

    expect(result).toMatchObject({ ok: false, outOfTime: true });
    expect(result.reason).toMatch(/never started/);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
