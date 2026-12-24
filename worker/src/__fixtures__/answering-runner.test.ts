import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandResult, createRunner, Runner } from "../exec.js";
import { SANDBOX_COMMAND } from "../sandbox.js";
import { answering, inLaunchServicesDump } from "./answering-runner.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bp1220-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("answering", () => {
  const sh = (script: string, timeoutMs = 10_000) =>
    answering(createRunner()).run("/bin/sh", ["-c", script], { cwd: dir, timeoutMs });

  it("hands back a command that ran, whatever its exit code", async () => {
    expect(await sh("echo refused >&2; exit 3")).toMatchObject({ code: 3, stderr: "refused\n" });
  });

  it("throws when the command was killed at its limit", async () => {
    await expect(sh("exec /bin/sleep 30", 200)).rejects.toThrow("killed at its 200 ms limit");
  });

  it("throws when a signal ended the command", async () => {
    await expect(sh("kill -KILL $$")).rejects.toThrow("a signal ended it");
  });

  it("throws when the command never started", async () => {
    const run = answering(createRunner()).run("/nonexistent/tool", [], { cwd: dir, timeoutMs: 10_000 });

    await expect(run).rejects.toThrow("ENOENT");
  });

  it("throws when the machine is at fault, even over an exit code of 0", async () => {
    const faulted: CommandResult = { code: 0, stdout: "", stderr: "", timedOut: false, machineFault: "no reaper" };
    const runner: Runner = { run: async () => faulted };

    await expect(answering(runner).run("x", [], { cwd: dir, timeoutMs: 1 })).rejects.toThrow("no reaper");
  });

  it("throws when sandbox-exec could not start the command, and not when the command itself was refused", async () => {
    const saying = (code: number, stderr: string): Runner => ({ run: async () => ({ code, stdout: "", stderr, timedOut: false }) });
    const run = (runner: Runner) => answering(runner).run(SANDBOX_COMMAND, [], { cwd: dir, timeoutMs: 1 });

    await expect(run(saying(71, "sandbox-exec: execvp() of 'x' failed: No such file or directory\n"))).rejects.toThrow("did not start it");
    expect(await run(saying(1, "/bin/sh: x: Operation not permitted\n"))).toMatchObject({ code: 1 });
  });
});

describe("inLaunchServicesDump", () => {
  function asked(body: string, timeoutMs = 10_000, runner = createRunner()) {
    const lsregister = join(dir, "lsregister");
    writeFileSync(lsregister, `#!/bin/sh\n${body}\n`);
    chmodSync(lsregister, 0o755);
    return inLaunchServicesDump(runner, lsregister, "com.example.probe", { cwd: dir, timeoutMs });
  }

  const LISTED = "echo 'identifier:                 com.example.probe'";
  const OTHER = "echo 'identifier:                 com.example.probe-2'";

  it("answers yes for a bundle the dump lists", async () => {
    expect(await asked(`${OTHER}\n${LISTED}`)).toBe(true);
  });

  it("answers no for one it does not", async () => {
    expect(await asked(OTHER)).toBe(false);
  });

  it.each([
    ["before it printed anything", ""],
    ["after it listed the bundle", LISTED],
    ["after it listed only others", OTHER],
  ])("throws when the dump is killed at the limit %s", async (_, printed) => {
    await expect(asked(`${printed}\nexec /bin/sleep 30`, 500)).rejects.toThrow("killed at its 500 ms limit");
  });

  it("throws when the dump fails, with what it said", async () => {
    await expect(asked(`${OTHER}\necho 'no database' >&2\nexit 4`)).rejects.toThrow("failed (exit 4): no database");
  });

  it.each(["exit 0", "echo 'path: /Applications/Probe.app'"])("throws when a finished dump listed no bundle: %s", async (body) => {
    await expect(asked(body)).rejects.toThrow("listed no bundle at all");
  });

  it("throws when the end of the dump did not arrive", async () => {
    const cut: Runner = { run: async () => ({ code: 0, stdout: "identifier: com.example.other\n", stderr: "", timedOut: false }) };

    await expect(asked("", 10_000, cut)).rejects.toThrow("cut short");
  });
});
