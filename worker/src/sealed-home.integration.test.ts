import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRunner } from "./exec.js";
import { createExecutor } from "./executor.js";
import { confine, recordDir } from "./sandbox.js";
import { programDirectory, sealedHomesFor } from "./sealed-home.js";
import { claimedTask } from "./__fixtures__/task.js";
import { workerConfig } from "./__fixtures__/config.js";

const SECRET = "fake-secret-bp1308";

/** BP-1308, through the real kernel: the home is a made-up one that the worker shuts because HOME names it. */
describe.skipIf(process.platform !== "darwin")("a program behind links in a shut home", () => {
  let root = "";
  let home = "";
  let worktree = "";

  const at = (...parts: string[]) => join(home, ...parts);

  function file(path: string, body: string, mode = 0o644) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    chmodSync(path, mode);
  }

  const program = (path: string, body: string) => file(path, `#!/bin/sh\n${body}\n`, 0o755);

  function link(target: string, path: string) {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
  }

  function prepared(command: string, args: string[] = [], pathEntries: string[] = []) {
    const PATH = [...pathEntries, "/usr/bin", "/bin"].join(":");
    const spawn = confine(command, args, {
      writable: [worktree],
      env: {},
      sealedHomes: sealedHomesFor([programDirectory(command)], { HOME: home, PATH }),
    });
    return { spawn, PATH };
  }

  function run({ spawn, PATH }: ReturnType<typeof prepared>) {
    if ("refusal" in spawn) throw new Error(`refused: ${spawn.refusal}`);
    const { status, stdout, stderr } = spawnSync(spawn.command, spawn.args, { cwd: worktree, env: { PATH, HOME: worktree }, encoding: "utf8" });
    return { status, stdout, stderr };
  }

  const start = (command: string, args: string[] = [], pathEntries: string[] = []) => run(prepared(command, args, pathEntries));

  const bundled = (version: string) => at(".local/share/claude/versions/bundles", version, "claude.app/Contents/MacOS/claude");

  function installClaude(version: string, body: string) {
    program(bundled(version), body);
    link(`bundles/${version}/claude.app/Contents/MacOS/claude`, at(".local/share/claude/versions", version));
    rmSync(at(".local/bin/claude"), { force: true });
    link(at(".local/share/claude/versions", version), at(".local/bin/claude"));
    return at(".local/bin/claude");
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "bp1308-")));
    home = join(root, "home");
    worktree = join(root, "wt");
    mkdirSync(home);
    mkdirSync(worktree);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("has the executor start Claude Code laid out as 2.1.358 lays it out, and again once it updated itself", async () => {
    vi.stubEnv("HOME", home);
    const claude = installClaude("2.1.358", "echo first > ran.txt");
    const executor = createExecutor(workerConfig(), createRunner(), claude);
    const step = () =>
      executor.execute({
        task: claimedTask({ taskKey: "BP-1" }),
        worktreePath: worktree,
        worktreeDir: recordDir(worktree),
        brief: { prompt: "go", capability: "edit", model: "", fallbackModel: "", timeoutMs: 20_000 },
      });

    await step();
    expect(readFileSync(join(worktree, "ran.txt"), "utf8")).toBe("first\n");

    installClaude("2.1.359", "echo second > ran.txt");
    rmSync(bundled("2.1.358"));
    await step();
    expect(readFileSync(join(worktree, "ran.txt"), "utf8")).toBe("second\n");
  });

  it("starts a program behind three links, absolute and relative, and lets it find where it really is", () => {
    file(at("d/real.js"), "");
    program(at("d/tool"), `exec "${process.execPath}" -e 'const fs = require("fs"); console.log(fs.realpathSync(process.argv[1]), fs.realpathSync.native(process.argv[1]))' "$0"`);
    link("../d/tool", at("c/tool"));
    link(at("c/tool"), at("b/tool"));
    link("../b/tool", at("a/tool"));

    expect(start(at("a/tool"), [], [dirname(process.execPath)])).toMatchObject({ status: 0, stdout: `${at("d/tool")} ${at("d/tool")}\n` });
  });

  it("starts one in a PATH folder that is a link, by its path and by its name, with the lib beside it", () => {
    file(at("candidates/java/21.0.1/lib/modules"), "modules\n");
    program(at("candidates/java/21.0.1/bin/java"), 'cat "$(dirname "$0")/../lib/modules"');
    link("21.0.1", at("candidates/java/current"));
    const bin = at("candidates/java/current/bin");

    expect(start(join(bin, "java"), [], [bin])).toMatchObject({ status: 0, stdout: "modules\n" });
    expect(start("/bin/sh", ["-c", "java"], [bin])).toMatchObject({ status: 0, stdout: "modules\n" });
  });

  it("keeps the folders the links stand in shut: no file beside one, and no listing", () => {
    const claude = installClaude("2.1.358", 'for path in "$@"; do cat "$path"; ls "$(dirname "$path")"; done; exit 0');
    file(at(".local/share/claude/versions/beside"), SECRET);
    file(at("candidates/java/beside"), SECRET);
    mkdirSync(at("candidates/java/21/bin"), { recursive: true });
    link("21", at("candidates/java/current"));

    const seen = start(claude, [at(".local/share/claude/versions/beside"), at("candidates/java/beside")], [at("candidates/java/current/bin")]);

    expect(seen.status).toBe(0);
    expect(seen.stdout).toBe("");
    expect(seen.stderr.match(/No such file or directory/g)).toHaveLength(4);
  });

  it("does not open a secret a link points at: on the PATH, in a PATH folder, or put in the worktree", () => {
    file(at(".aws/credentials"), SECRET, 0o600);
    file(at(".ssh/id_x"), SECRET, 0o600);
    link(at(".aws/credentials"), at("entry"));
    link(at(".ssh/id_x"), at("bin/key"));
    symlinkSync(at(".ssh/id_x"), join(worktree, "key"));

    const script = `cat "${at("entry")}"; cat "${at(".aws/credentials")}"; cat "${at("bin/key")}"; cat key; cat "${at(".ssh/id_x")}"; exit 0`;
    const seen = start("/bin/sh", ["-c", script], [at("entry"), at("bin")]);

    expect(seen.stdout).toBe("");
    expect(seen.stderr.match(/No such file or directory/g)).toHaveLength(5);
  });

  it("does not read a file that took a link's place after the profile was made", () => {
    program(at("real/tool"), "exit 0");
    link(at("real/tool"), at("mid/tool"));
    link(at("mid/tool"), at("bin/tool"));
    const before = prepared(at("bin/tool"), [], []);
    if ("refusal" in before.spawn) throw new Error(before.spawn.refusal);
    const reading = { ...before, spawn: { ...before.spawn, args: [...before.spawn.args.slice(0, -1), "/bin/cat", at("mid/tool")] } };
    file(at("mid/new"), SECRET);
    renameSync(at("mid/new"), at("mid/tool"));

    expect(run(reading)).toMatchObject({ status: 1, stdout: "" });
  });

  it("refuses a loop and a chain the kernel would not follow, in words, and starts the longest it does", () => {
    program(at("chain/0"), "echo started");
    for (let index = 1; index <= 33; index += 1) link(String(index - 1), at("chain", String(index)));
    link("b", at("loop/a"));
    link("a", at("loop/b"));

    expect(start(at("chain/32"))).toMatchObject({ status: 0, stdout: "started\n" });
    expect(spawnSync(at("chain/33")).error).toMatchObject({ code: "ELOOP" });
    for (const path of [at("chain/33"), at("loop/a")]) {
      expect(prepared(path).spawn).toEqual({ refusal: `cannot start ${path}: its links loop, or there are more than 32 of them before the real file` });
    }
  });

  it("starts with a PATH entry that loops or is gone, which a shell passes over too", () => {
    program(at("bin/tool"), "echo started");
    link("b", at("loop/a"));
    link("a", at("loop/b"));

    expect(start("/bin/sh", ["-c", "tool"], [at("loop/a"), at("gone"), at("bin")])).toMatchObject({ status: 0, stdout: "started\n" });
    expect(existsSync(at("loop/a"))).toBe(false);
  });
});
