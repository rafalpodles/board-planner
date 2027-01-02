import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workerConfig } from "./__fixtures__/config.js";
import { installedToolPath } from "./__fixtures__/tool-paths.js";
import { createRunner } from "./exec.js";
import { ignoredFiles } from "./hidden-files.js";
import { putBack, refusalOfRepair } from "./repaired-change.js";
import { createWorkspace, Worktree } from "./workspace.js";
import { pinGit } from "./worktree-pin.js";
import type { Runner } from "./exec.js";

const gitPath = installedToolPath("git");
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: { ...process.env, GIT_AUTHOR_NAME: "w", GIT_AUTHOR_EMAIL: "w@example.com", GIT_COMMITTER_NAME: "w", GIT_COMMITTER_EMAIL: "w@example.com" },
  }).toString();

function write(root: string, path: string, content: string) {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), content);
}

describe("the worktree around a repair", { timeout: 60_000 }, () => {
  let dir: string;
  let clone: string;
  let worktree: Worktree;
  let runner: Runner;
  let before: string;

  const files: Record<string, string> = {
    "src/a.ts": "export const a = 1;\n",
    "src/a.test.ts": "it('adds', () => { expect(1).toBe(1); });\nit('takes away', () => {});\n",
    "src/b.test.ts": "it('divides', () => {});\n",
    "src/skips.test.ts": "describe.skip('later', () => {});\n",
    "tests/helper.js": "export const help = 1;\n",
    "tests/old.js": "test('from the old days', () => {});\n",
    "src/lib.rs": "fn x() {}\n#[test]\nfn works() {}\n",
    "tests/a.bats": '@test "one" {\n}\n',
    "tests/twice.js": "test('twice', () => {});\ntest('twice', () => {});\n",
    "tests/app-test.yml": "a: 1\n",
    "run.sh": "#!/bin/sh\n",
    ".gitignore": "cache/\n",
  };

  beforeEach(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bp1273-tree-")));
    const origin = join(dir, "origin.git");
    const seed = join(dir, "seed");
    clone = join(dir, "clone");
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin], { stdio: "pipe" });
    execFileSync("git", ["init", "--quiet", "-b", "main", seed], { stdio: "pipe" });
    for (const [path, text] of Object.entries(files)) write(seed, path, text);
    git(seed, "add", "--all");
    git(seed, "commit", "--quiet", "-m", "initial");
    git(seed, "push", "--quiet", origin, "HEAD:refs/heads/main");
    execFileSync("git", ["clone", "--quiet", origin, clone], { stdio: "pipe" });
    const config = workerConfig({ repoPath: clone, worktreeRoot: join(dir, "worktrees") });
    worktree = await createWorkspace(config, createRunner(), gitPath, () => ({}), origin, { name: "worker", email: "worker@example.com" }).create("BP-1", "worker");
    runner = pinGit(createRunner(), () => [worktree.pin]);
    write(worktree.path, "src/a.ts", "export const a = 2;\n");
    before = commit();
  });
  afterEach(() => {
    execFileSync("chmod", ["-R", "u+rwx", dir]);
    rmSync(dir, { recursive: true, force: true });
  });

  function commit(): string {
    git(worktree.path, "add", "--all");
    git(worktree.path, "commit", "--quiet", "--no-verify", "-m", "work");
    return git(worktree.path, "rev-parse", "HEAD").trim();
  }

  describe("put back to the commit a check refused", () => {
    const back = (onOwnCommands = false) => putBack(runner, gitPath, worktree, before, onOwnCommands);
    const status = () => git(worktree.path, "status", "--porcelain", "--ignored").trim();

    it("loses a later commit, edits, a changed mode and everything git does not know, and keeps what it ignores", async () => {
      git(clone, "config", "core.fileMode", "false");
      write(worktree.path, "src/a.ts", "export const a = 3;\n");
      commit();
      write(worktree.path, "src/a.test.ts", "changed\n");
      chmodSync(join(worktree.path, "run.sh"), 0o755);
      git(worktree.path, "update-index", "-q", "--really-refresh");
      write(worktree.path, "left/over.txt", "x\n");
      write(worktree.path, "cache/dep.js", "x\n");

      expect(await back()).toEqual({ kind: "done" });

      expect(git(worktree.path, "rev-parse", "HEAD").trim()).toBe(before);
      expect(readFileSync(join(worktree.path, "src/a.ts"), "utf8")).toBe("export const a = 2;\n");
      expect(statSync(join(worktree.path, "run.sh")).mode & 0o111).toBe(0);
      expect(status()).toBe("!! cache/");
    });

    it.each([
      [false, ""],
      [true, "!! venv/"],
    ])("treats a folder that ignores itself as left behind, but for a project's own commands (%s)", async (onOwnCommands, left) => {
      write(worktree.path, "venv/.gitignore", "*\n");
      write(worktree.path, "venv/lib/x.py", "x\n");

      expect(await back(onOwnCommands)).toEqual({ kind: "done" });
      expect(status()).toBe(left);
    });

    it("loses of the files git ignores those that came after the list, with the folders they leave empty", async () => {
      write(worktree.path, "cache/before.js", "x\n");
      const list = await ignoredFiles(runner, gitPath, worktree.path);
      write(worktree.path, "cache/state/deep/db", "x\n");
      mkdirSync(join(worktree.path, "cache/dep"));
      execFileSync("git", ["init", "--quiet", join(worktree.path, "cache/dep")]);
      write(worktree.path, "cache/dep/x.js", "x\n");

      expect(await putBack(runner, gitPath, worktree, before, false, list)).toEqual({ kind: "done" });
      expect(readdirSync(join(worktree.path, "cache"))).toEqual(["before.js"]);
    });

    it("says so when it has no list of what was there before", async () => {
      expect(await putBack(runner, gitPath, worktree, before, false, { kind: "unreadable", detail: "no list" })).toEqual({ kind: "failed", why: "no list", atCommit: true });
    });

    it("follows no link out of the worktree", async () => {
      const outside = join(dir, "outside");
      write(outside, "precious.txt", "x\n");
      symlinkSync(outside, join(worktree.path, "link"));

      expect(await back()).toEqual({ kind: "done" });
      expect(existsSync(join(worktree.path, "link"))).toBe(false);
      expect(existsSync(join(outside, "precious.txt"))).toBe(true);
    });

    it("runs no filter somebody planted in the checkout's git config", async () => {
      const marker = join(dir, "filter-ran");
      git(clone, "config", "filter.x.smudge", `touch ${marker}; cat`);
      write(worktree.path, ".gitattributes", "* filter=x\n");

      expect(await back()).toMatchObject({ kind: "failed", why: expect.stringContaining("filter.x.smudge"), atCommit: false });
      expect(existsSync(marker)).toBe(false);
    });

    it("says so of a checkout that was tampered with, and touches nothing", async () => {
      write(worktree.path, "left.txt", "x\n");
      rmSync(join(worktree.path, ".git"));
      write(worktree.path, ".git", "gitdir: /elsewhere\n");

      expect(await back()).toMatchObject({ kind: "tampered" });
      expect(existsSync(join(worktree.path, "left.txt"))).toBe(true);
    });
  });

  describe("the commit of a repair", () => {
    const refusal = async (change: () => void) => {
      const ignored = await ignoredFiles(runner, gitPath, worktree.path);
      change();
      return refusalOfRepair(runner, gitPath, worktree.path, before, commit(), ignored);
    };

    it.each<[string, () => void]>([
      ["edits code", () => write(worktree.path, "src/a.ts", "export const a = 3;\n")],
      ["edits what a test expects", () => write(worktree.path, "src/a.test.ts", files["src/a.test.ts"].replace("toBe(1)", "toBe(2)"))],
      ["adds a test", () => write(worktree.path, "src/c.test.ts", "it('multiplies', () => {});\n")],
      ["moves a test to another file", () => {
        write(worktree.path, "src/a.test.ts", "it('adds', () => { expect(1).toBe(1); });\n");
        write(worktree.path, "src/b.test.ts", "it('divides', () => {});\nit('takes away', () => {});\n");
      }],
      ["adds a test file that opens with a guard, and deletes a helper", () => {
        write(worktree.path, "src/c.test.ts", "test.skip(!process.env.RUN_C, 'no C here');\nit('multiplies', () => {});\n");
        rmSync(join(worktree.path, "tests/helper.js"));
      }],
      ["deletes a helper that holds no test", () => rmSync(join(worktree.path, "tests/helper.js"))],
      ["deletes the settings of a test run", () => rmSync(join(worktree.path, "tests/app-test.yml"))],
    ])("is taken when it %s", async (_what, change) => {
      expect(await refusal(change)).toBeNull();
    });

    it.each<[string, () => void, string]>([
      ["deletes a test file", () => rmSync(join(worktree.path, "src/b.test.ts")), 'it removed a test file: "src/b.test.ts"'],
      ["deletes one in a language the worker does not read", () => rmSync(join(worktree.path, "tests/a.bats")), 'it removed a test file: "tests/a.bats"'],
      ["renames one", () => {
        write(worktree.path, "src/z.test.ts", files["src/b.test.ts"]);
        rmSync(join(worktree.path, "src/b.test.ts"));
      }, 'it removed a test file: "src/b.test.ts"'],
      ["puts a link where one was", () => {
        rmSync(join(worktree.path, "src/b.test.ts"));
        symlinkSync("a.test.ts", join(worktree.path, "src/b.test.ts"));
      }, 'it removed a test file: "src/b.test.ts"'],
      ["empties one", () => write(worktree.path, "src/b.test.ts", ""), 'it removed or renamed a test: "divides"'],
      ["comments a test out", () => write(worktree.path, "src/b.test.ts", "// it('divides', () => {});\n"), 'it removed or renamed a test: "divides"'],
      ["deletes a file of tests with a plain name", () => rmSync(join(worktree.path, "tests/old.js")), 'it removed or renamed a test: "from the old days"'],
      ["deletes a test beside the code", () => write(worktree.path, "src/lib.rs", "fn x() {}\n"), 'it removed or renamed a test: "works"'],
      ["skips a test", () => write(worktree.path, "src/b.test.ts", "it.skip('divides', () => {});\n"), 'it removed or renamed a test: "divides"'],
      ["skips them all from inside", () => write(worktree.path, "src/b.test.ts", "it('divides', (t) => { t.skip(); });\n"), 'it turned a test off in "src/b.test.ts"'],
      ["runs one test alone", () => write(worktree.path, "src/b.test.ts", "it('divides', () => {});\nit.only('new', () => {});\n"), 'it turned a test off in "src/b.test.ts"'],
      ["moves a test to a new file that skips it", () => {
        write(worktree.path, "src/old.test.js", `describe.skip('old', () => { ${files["tests/old.js"]} });\n`);
        rmSync(join(worktree.path, "tests/old.js"));
      }, 'it turned a test off in "src/old.test.js"'],
      ["empties a file and skips its test in a new one", () => {
        write(worktree.path, "src/b.test.ts", "");
        write(worktree.path, "src/c.test.ts", `describe.skip('moved', () => { ${files["src/b.test.ts"]} });\n`);
      }, 'it turned a test off in "src/c.test.ts"'],
      ["moves one of a file's tests to a new one that skips it", () => {
        write(worktree.path, "src/a.test.ts", files["src/a.test.ts"].split("\n")[0]);
        write(worktree.path, "src/c.test.ts", "describe.skip('moved', () => { it('takes away', () => {}); });\n");
      }, 'it turned a test off in "src/c.test.ts"'],
      ["moves one of two tests with the same name to a new file that skips it", () => {
        write(worktree.path, "tests/twice.js", "test('twice', () => {});\n");
        write(worktree.path, "src/c.test.ts", "describe.skip('moved', () => { it('twice', () => {}); });\n");
      }, 'it turned a test off in "src/c.test.ts"'],
      ["moves a skip to another file", () => {
        write(worktree.path, "src/skips.test.ts", files["src/skips.test.ts"].replace("describe.skip", "describe"));
        write(worktree.path, "src/b.test.ts", "describe.skip('all', () => { it('divides', () => {}); });\n");
      }, 'it turned a test off in "src/b.test.ts"'],
    ])("is refused when it %s", async (_what, change, reason) => {
      expect(await refusal(change)).toBe(reason);
    });

    it("is refused when it holds what git had ignored and a check wrote", async () => {
      write(worktree.path, "cache/dep.js", "x\n");
      expect(await refusal(() => write(worktree.path, ".gitignore", "\n"))).toBe('it committed files git had ignored, which a check wrote: "cache/dep.js"');
    });
  });
});
