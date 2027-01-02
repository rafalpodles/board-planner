import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installedToolPath } from "./__fixtures__/tool-paths.js";
import { createRunner } from "./exec.js";
import { createWorkspace, nodeWorktreeDisk, WorktreeDisk } from "./workspace.js";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=w", "-c", "user.email=w@example.com", ...args], { cwd, stdio: "pipe" }).toString();

describe("a checkout of base beside the run's own", { timeout: 30_000 }, () => {
  let dir: string;
  let origin: string;
  let clone: string;
  let root: string;
  let base: string;

  const workspace = (disk: Partial<WorktreeDisk> = {}) =>
    createWorkspace(
      { repoPath: clone, worktreeRoot: root, baseBranch: "main" } as never,
      createRunner(), installedToolPath("git"), () => process.env, origin, undefined, undefined, { ...nodeWorktreeDisk, ...disk },
    );
  const left = () => (existsSync(root) ? readdirSync(root) : []);
  const registered = () => git(clone, "worktree", "list").trim().split("\n").length - 1;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "bp1295-base-")));
    origin = join(dir, "origin.git");
    clone = join(dir, "clone");
    root = join(dir, "worktrees");
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "--quiet", origin, clone], { stdio: "pipe" });
    writeFileSync(join(clone, "a.txt"), "one\ntwo\nthree\nfour\n");
    git(clone, "add", "--all");
    git(clone, "commit", "--quiet", "-m", "base");
    git(clone, "push", "--quiet", "origin", "HEAD:main");
    base = git(clone, "rev-parse", "HEAD").trim();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("is under the task's own key, writable in itself alone, and gone with its home when discarded", async () => {
    const checkout = await workspace().checkoutBase("BP-1", base);

    expect(basename(checkout.path)).toMatch(/^BP-1\.[0-9a-f]+$/);
    expect(readFileSync(join(checkout.path, "a.txt"), "utf8")).toContain("two");
    expect([checkout.dir.path, checkout.gateHome.path]).toEqual([checkout.path, `${checkout.path}.home`]);
    expect(left().sort()).toEqual([basename(checkout.path), `${basename(checkout.path)}.home`]);
    expect(registered()).toBe(1);

    checkout.discard();
    expect(left()).toEqual([]);
    expect(registered()).toBe(0);
  });

  it("leaves nothing when it cannot be finished", async () => {
    const failing = workspace({ makeDir: () => { throw new Error("disk full"); } });
    await expect(failing.checkoutBase("BP-1", base)).rejects.toThrow("disk full");
    expect(left()).toEqual([]);
    expect(registered()).toBe(0);
  });

  it("says of a file base renamed meanwhile that its old name changed too", async () => {
    git(clone, "mv", "a.txt", "b.txt");
    git(clone, "commit", "--quiet", "-m", "rename");
    git(clone, "config", "diff.renames", "true");
    git(clone, "push", "--quiet", "origin", "HEAD:main");

    const { head, files } = await workspace().changedOnBase(base);
    expect(head).toBe(git(clone, "rev-parse", "HEAD").trim());
    expect(files).toEqual(["a.txt", "b.txt"]);
    expect(await workspace().changedOnBase(head)).toEqual({ head, files: [] });
  });

  it("is fetched before it is checked out, wherever base has gone", async () => {
    const elsewhere = join(dir, "elsewhere");
    execFileSync("git", ["clone", "--quiet", origin, elsewhere], { stdio: "pipe" });
    writeFileSync(join(elsewhere, "a.txt"), "moved\n");
    git(elsewhere, "commit", "--quiet", "-am", "moved");
    git(elsewhere, "push", "--quiet", "origin", "HEAD:main");

    const space = workspace();
    const head = await space.baseHead();
    expect(head).not.toBe(base);
    expect(await space.fetchBase()).toBe(head);
    const checkout = await space.checkoutBase("BP-1", head);
    expect(readFileSync(join(checkout.path, "a.txt"), "utf8")).toBe("moved\n");
    checkout.discard();
  });
});
