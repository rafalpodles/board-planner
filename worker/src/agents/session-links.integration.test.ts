import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { recordDir } from "../sandbox.js";
import { confineAgent } from "../sealed-home.js";
import { NO_RUN } from "./agent.js";
import { claudeAgent } from "./claude.js";
import { codexAgent, codexLoginStamp, codexUsable } from "./codex.js";

const SECRET = "fake-secret-bp1310";
const SESSION = ["settings.json", "projects/p/session.jsonl", "missing.json"];

/** BP-1310, through the real kernel, with a made-up home and login. */
describe.skipIf(process.platform !== "darwin")("a session kept behind a link", () => {
  let root = "";
  let home = "";
  let worktree = "";

  const at = (...parts: string[]) => join(home, ...parts);

  function file(path: string, body: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }

  function link(target: string, path: string) {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
  }

  function claudeFolder(path: string) {
    file(join(path, "settings.json"), "settings\n");
    file(join(path, "projects/p/session.jsonl"), "session\n");
  }

  // `cat` for the CLI, confined the way a step confines it
  function reads(paths: string[]) {
    const agent = { ...claudeAgent("/bin/cat"), tool: "claude" as const };
    return paths.map((path) => {
      const spawn = confineAgent(agent, NO_RUN, [path], { writable: [recordDir(worktree)], readable: [worktree] });
      if ("refusal" in spawn) throw new Error(spawn.refusal);
      const { status, stdout, stderr } = spawnSync(spawn.command, spawn.args, { cwd: worktree, encoding: "utf8" });
      return status === 0 ? stdout : stderr.trim().split(": ").pop();
    });
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "bp1310-")));
    home = join(root, "home");
    worktree = join(root, "wt");
    mkdirSync(home);
    mkdirSync(worktree);
    vi.stubEnv("HOME", home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("reads the same files of a linked ~/.claude as of a real one, through one link or two", () => {
    claudeFolder(at(".claude"));
    const real = reads(SESSION.map((name) => at(".claude", name)));
    rmSync(at(".claude"), { recursive: true });

    claudeFolder(at("dotfiles/claude"));
    link("dotfiles/claude", at(".claude"));
    const once = reads(SESSION.map((name) => at(".claude", name)));
    rmSync(at(".claude"));
    link(at("dotfiles/claude"), at("config/claude"));
    link("config/claude", at(".claude"));
    const twice = reads(SESSION.map((name) => at(".claude", name)));

    expect(real).toEqual(["settings\n", "session\n", "No such file or directory"]);
    expect(once).toEqual(real);
    expect(twice).toEqual(real);
  });

  it("reads a linked ~/.claude.json", () => {
    file(at("dotfiles/claude.json"), "{}\n");
    link("dotfiles/claude.json", at(".claude.json"));

    expect(reads([at(".claude.json")])).toEqual(["{}\n"]);
  });

  it("opens nothing beside the folder, the file or the links", () => {
    claudeFolder(at("dotfiles/claude"));
    file(at("dotfiles/claude.json"), "{}\n");
    link(at("dotfiles/claude"), at("config/claude"));
    link("config/claude", at(".claude"));
    link("dotfiles/claude.json", at(".claude.json"));
    const beside = [at("dotfiles/id_x"), at("dotfiles/claude.json.bak"), at("config/id_x"), at(".ssh/id_x")];
    for (const path of beside) file(path, SECRET);

    expect(reads(beside)).toEqual(beside.map(() => "No such file or directory"));
  });

  it("does not open a secret that a link inside the folder points at", () => {
    claudeFolder(at("dotfiles/claude"));
    file(at(".ssh/id_x"), SECRET);
    link(at(".ssh/id_x"), at("dotfiles/claude/key"));
    link("dotfiles/claude", at(".claude"));

    expect(reads([at(".claude/key")])).toEqual(["No such file or directory"]);
  });

  it("follows no link that stands in the worktree, whatever leads there", () => {
    file(at(".ssh/settings.json"), SECRET);
    link(at(".ssh"), join(worktree, "claude"));
    link(join(worktree, "claude"), at(".claude"));

    expect(reads([at(".claude/settings.json"), at(".ssh/settings.json"), join(worktree, "claude/settings.json")])).toEqual(Array(3).fill("No such file or directory"));
  });

  it("does not open the home for a ~/.claude that is a link to it", () => {
    file(at("id_x"), SECRET);
    link(".", at(".claude"));

    expect(reads([at("id_x"), at(".claude/id_x")])).toEqual(Array(2).fill("No such file or directory"));
  });

  // The disk ignores case, and has every folder of the data volume under a second path
  describe.each([
    ["in another case", (path: string) => join(dirname(path), basename(path).toUpperCase())],
    ["through the data volume", (path: string) => `/System/Volumes/Data${path}`],
  ])("with a folder spelt %s", (_, spelt) => {
    it("does not open the home for a ~/.claude that is a link to it", () => {
      file(at("id_x"), SECRET);
      link(spelt(home), at(".claude"));

      expect(reads([at("id_x"), at(".claude/id_x")])).toEqual(Array(2).fill("No such file or directory"));
    });

    it("follows no link that stands in the worktree", () => {
      file(at(".ssh/settings.json"), SECRET);
      link(at(".ssh"), join(worktree, "claude"));
      link(join(spelt(worktree), "claude"), at(".claude"));

      expect(reads([at(".claude/settings.json"), at(".ssh/settings.json")])).toEqual(Array(2).fill("No such file or directory"));
    });

    it("shuts a home that HOME names so, and reads the session in it", () => {
      claudeFolder(at("dotfiles/claude"));
      link(spelt(at("dotfiles/claude")), at(".claude"));
      file(at(".ssh/id_x"), SECRET);
      vi.stubEnv("HOME", spelt(home));

      expect(reads([at(".ssh/id_x"), join(spelt(home), ".ssh/id_x"), at(".claude/settings.json")])).toEqual([...Array(2).fill("No such file or directory"), "settings\n"]);
    });

    it("refuses to make a folder writable that holds the home", () => {
      const spawn = confineAgent(claudeAgent("/bin/cat"), NO_RUN, [], { writable: [spelt(root)], readable: [] });

      expect(spawn).toMatchObject({ refusal: expect.stringContaining("it holds that home") });
    });
  });

  it("lets a script find its way through a home that HOME and the worktree spell in another case", () => {
    const spelt = join(root, "HOME");
    vi.stubEnv("HOME", spelt);
    file(at("work/wt/lib.cjs"), 'module.exports = "found";\n');
    file(at("work/wt/main.cjs"), 'console.log(require("./lib.cjs"));\n');
    const dir = recordDir(join(spelt, "work", "wt"));

    const spawn = confineAgent(claudeAgent(process.execPath), NO_RUN, [join(dir.path, "main.cjs")], { writable: [dir], readable: [dir.path] });
    if ("refusal" in spawn) throw new Error(spawn.refusal);

    expect(spawnSync(spawn.command, spawn.args, { cwd: dir.path, encoding: "utf8" })).toMatchObject({ stdout: "found\n", status: 0 });
  });

  // The worker reads it, outside the sandbox, and the run gets a copy
  it("needs nothing opened for a linked Codex folder: the run reads its own copy of the login", async () => {
    file(at("dotfiles/codex/auth.json"), JSON.stringify({ tokens: { access_token: "fake", refresh_token: "fake" } }));
    link("dotfiles/codex", at(".codex"));
    file(at("bin/codex"), "");
    const agent = codexAgent(at("bin/codex"), { sourceHome: at(".codex") });

    expect(codexUsable(at("bin/codex"), at(".codex"))).toBe(true);
    expect(codexLoginStamp(at(".codex"))).toBeGreaterThan(0);
    const run = await agent.prepare({}, "/nowhere");
    if ("refusal" in run) throw new Error(run.refusal);
    try {
      expect(JSON.parse(readFileSync(join(run.dir!, "auth.json"), "utf8")).tokens.access_token).toBe("fake");
      expect(agent.sessionReadable()).toEqual([]);
    } finally {
      await run.cleanup();
    }
    expect(existsSync(run.dir!)).toBe(false);
  });
});
