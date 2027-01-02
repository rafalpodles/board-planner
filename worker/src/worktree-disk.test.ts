import { describe, it, expect, afterEach, vi } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeWorktreeDisk, removeTree, unlock } from "./worktree-disk.js";

const processes = vi.hoisted(() => ({ started: 0 }));
vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  const execFileSync = (...args: Parameters<typeof real.execFileSync>) => {
    processes.started++;
    return real.execFileSync(...args);
  };
  return { ...real, execFileSync };
});

const modeOf = (path: string) => statSync(path).mode & 0o777;

// macOS 15 refuses to rename a directory left at 0500 even within its parent, where 26.6 allows it,
// so the one reachable check on a newer machine is that the unlock itself does what it says
describe("unlock", () => {
  let dir = "";
  afterEach(() => {
    chmodSync(join(dir, "target"), 0o700);
    rmSync(dir, { recursive: true, force: true });
  });

  it("makes a directory a step left at 0500 writable again, and follows no symlink doing it", () => {
    dir = mkdtempSync(join(tmpdir(), "bp804-unlock-"));
    mkdirSync(join(dir, "worktree"));
    mkdirSync(join(dir, "target"));
    chmodSync(join(dir, "worktree"), 0o500);
    chmodSync(join(dir, "target"), 0o500);
    symlinkSync(join(dir, "target"), join(dir, "link"));

    unlock(join(dir, "worktree"));
    unlock(join(dir, "link"));

    expect(modeOf(join(dir, "worktree"))).toBe(0o700);
    expect(modeOf(join(dir, "target"))).toBe(0o500);
    expect(lstatSync(join(dir, "link")).isSymbolicLink()).toBe(true);
  });
});

// BP-985: the home of a project's own commands
describe("a gate home on disk", () => {
  let dir = "";
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("is private, and is never an existing directory taken over", () => {
    dir = mkdtempSync(join(tmpdir(), "bp985-disk-"));

    nodeWorktreeDisk.makeDir(join(dir, "home"));

    expect(modeOf(join(dir, "home"))).toBe(0o700);
    expect(() => nodeWorktreeDisk.makeDir(join(dir, "home"))).toThrow(/EEXIST/);
  });

  it.skipIf(process.platform !== "darwin")("removes locked files and folders under folders whose mode shuts them, three deep", () => {
    dir = mkdtempSync(join(tmpdir(), "bp1345-disk-"));
    const tree = join(dir, "tree");
    const shut = [join(tree, "a"), join(tree, "a/b"), join(tree, "a/b/c")];
    mkdirSync(shut[2], { recursive: true });
    writeFileSync(join(shut[2], "file"), "");
    const lock = (path: string) => execFileSync("/usr/bin/chflags", ["uchg", path]);
    lock(join(shut[2], "file"));
    chmodSync(shut[2], 0o000);
    lock(shut[2]);
    chmodSync(shut[1], 0o000);
    lock(shut[1]);
    chmodSync(shut[0], 0o000);

    removeTree(tree);

    expect(existsSync(tree)).toBe(false);
  });

  it.skipIf(process.platform !== "darwin")("removes a locked file in a folder whose mode shuts it", () => {
    dir = mkdtempSync(join(tmpdir(), "bp1345-disk-"));
    const shut = join(dir, "tree/shut");
    mkdirSync(shut, { recursive: true });
    writeFileSync(join(shut, "file"), "");
    execFileSync("/usr/bin/chflags", ["uchg", join(shut, "file")]);
    chmodSync(shut, 0o000);

    removeTree(join(dir, "tree"));

    expect(existsSync(join(dir, "tree"))).toBe(false);
  });

  // The worker does nothing else while this runs, its heartbeat included
  it.skipIf(process.platform !== "darwin")("starts no process per folder for many locked ones in a folder whose mode shuts it", () => {
    dir = mkdtempSync(join(tmpdir(), "bp1345-disk-"));
    const shut = join(dir, "tree/shut");
    for (let n = 0; n < 2000; n++) mkdirSync(join(shut, `locked-${n}`), { recursive: true });
    execFileSync("/usr/bin/find", [shut, "-name", "locked-*", "-prune", "-exec", "/bin/chmod", "000", "{}", "+"]);
    execFileSync("/usr/bin/find", [shut, "-name", "locked-*", "-prune", "-exec", "/usr/bin/chflags", "uchg", "{}", "+"]);
    chmodSync(shut, 0o000);
    processes.started = 0;

    removeTree(join(dir, "tree"));

    expect(existsSync(join(dir, "tree"))).toBe(false);
    expect(processes.started).toBeLessThan(20);
  });

  it.skipIf(process.platform !== "darwin")("leaves the modes alone of a folder a link in the tree leads to", () => {
    dir = mkdtempSync(join(tmpdir(), "bp1345-disk-"));
    const shut = join(dir, "tree/shut");
    mkdirSync(shut, { recursive: true });
    const inTarget = join(dir, "target/shut");
    mkdirSync(inTarget, { recursive: true });
    chmodSync(inTarget, 0o000);
    chmodSync(join(dir, "target"), 0o500);
    symlinkSync(join(dir, "target"), join(shut, "link"));
    chmodSync(shut, 0o000);

    removeTree(join(dir, "tree"));

    const modes = [modeOf(join(dir, "target")), modeOf(inTarget)];
    chmodSync(join(dir, "target"), 0o700);
    chmodSync(inTarget, 0o700);
    expect(existsSync(join(dir, "tree"))).toBe(false);
    expect(modes).toEqual([0o500, 0o000]);
  });

  describe.skipIf(process.platform !== "darwin")("a tree that will not go", () => {
    afterEach(() => vi.restoreAllMocks());

    function lockedNest(depth: number): string {
      dir = mkdtempSync(join(tmpdir(), "bp1345-disk-"));
      const tree = join(dir, "tree");
      const nest = Array.from({ length: depth }, (_, n) => join(tree, ...Array<string>(n + 1).fill("d")));
      mkdirSync(nest[depth - 1], { recursive: true });
      for (const folder of nest.reverse()) {
        chmodSync(folder, 0o000);
        execFileSync("/usr/bin/chflags", ["uchg", folder]);
      }
      processes.started = 0;
      return tree;
    }

    it("is tried once more when no folder in it is shut", () => {
      dir = mkdtempSync(join(tmpdir(), "bp1345-disk-"));
      mkdirSync(join(dir, "tree/folder"), { recursive: true });
      chmodSync(dir, 0o500);
      processes.started = 0;

      removeTree(join(dir, "tree"));

      chmodSync(dir, 0o700);
      expect(existsSync(join(dir, "tree"))).toBe(true);
      expect(processes.started).toBe(1);
    });

    it("is left after four passes, the last of which opens nothing", () => {
      const tree = lockedNest(6);

      removeTree(tree);

      const left = existsSync(tree);
      const started = processes.started;
      removeTree(tree);
      expect(left).toBe(true);
      // Four for the flags; in three passes one chmod for the folder that opens and one for the next, still locked
      expect(started).toBe(4 + 3 * 2);
      expect(existsSync(tree)).toBe(false);
    });

    it("gets no new pass once ten seconds have gone by", () => {
      const tree = lockedNest(1);
      const clock = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(10_000);

      removeTree(tree);

      clock.mockRestore();
      const left = existsSync(tree);
      const started = processes.started;
      removeTree(tree);
      expect(left).toBe(true);
      expect(started).toBe(0);
    });
  });

  it("says nothing of a tree it cannot find", () => {
    dir = mkdtempSync(join(tmpdir(), "bp985-disk-"));

    expect(() => removeTree(join(dir, "gone"))).not.toThrow();
  });
});
