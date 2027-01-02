import { randomBytes } from "crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "fs";
import { execFileSync } from "child_process";
import { dirname, isAbsolute, join, resolve } from "path";

const CHFLAGS = "/usr/bin/chflags";
const CHMOD = "/bin/chmod";

/**
 * What the worker does to a worktree with its own, unconfined, uid (BP-804).
 *
 * `git worktree remove` deletes by path and re-resolves it as it goes, so a worktree a leftover
 * confined process swapped for a symlink had git empty the symlink's target. `discard` never hands
 * a path to anything that deletes: it renames the entry beside itself — a symlink moves as a link,
 * and no sandbox rule names the new path — and removes it there, which follows no symlink.
 * `forget` then unregisters exactly the worktrees it is told are ours, where `worktree prune`
 * would also take any other whose directory happens to be missing.
 */
export interface WorktreeDisk {
  names(root: string): string[];
  makeDir(path: string): void;
  discard(root: string, path: string): void;
  /** Removes each admin dir under `adminRoot` whose `gitdir` names a worktree `owns` accepts. */
  forget(adminRoot: string, owns: (workTree: string) => boolean): void;
  /** Each attempt's worktree gets a name no earlier attempt's confinement can have named. */
  nonce(): string;
}

export const DISCARDED = ".discard-";

export const nodeWorktreeDisk: WorktreeDisk = {
  names(root) {
    try {
      return readdirSync(root);
    } catch {
      return [];
    }
  },
  makeDir(path) {
    mkdirSync(path, { mode: 0o700 });
  },
  discard(root, path) {
    // Beside it rather than into a directory of its own: moving a directory to another parent needs
    // write access to the directory itself, which a confined step can take away with `chmod`. macOS 15
    // refuses even this rename for a directory left at 0500 (EACCES, measured on 15.7.9, where 26.6
    // allows it), so a refusal unlocks it
    // Never throws: a path that will not move stays where it is, and the next attempt's name is
    // a fresh one anyway
    const trash = join(root, `${DISCARDED}${randomBytes(6).toString("hex")}`);
    try {
      renameSync(path, trash);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      // `chflags uchg` and `chmod` are writes a confined step may make to its own worktree
      clearFlags(path);
      unlock(path);
      try {
        renameSync(path, trash);
      } catch {
        return;
      }
    }
    removeTree(trash);
  },
  forget(adminRoot, owns) {
    for (const name of this.names(adminRoot)) {
      const admin = join(adminRoot, name);
      const workTree = namedWorkTree(admin);
      if (workTree !== null && owns(workTree)) rmSync(admin, { recursive: true, force: true });
    }
  },
  nonce: () => randomBytes(6).toString("hex"),
};

function namedWorkTree(admin: string): string | null {
  try {
    if (!lstatSync(admin).isDirectory()) return null;
    const pointer = join(admin, "gitdir");
    if (!lstatSync(pointer).isFile()) return null;
    const named = readFileSync(pointer, "utf8").replace(/\n$/, "");
    return dirname(isAbsolute(named) ? named : resolve(admin, named));
  } catch {
    return null;
  }
}

// Each pass reaches one locked folder deeper; what is nested deeper stays. Fixed, because the worker waits for it.
const UNLOCK_PASSES = 4;
const UNLOCK_DEADLINE_MS = 10_000;

// Never throws: a tree a step made unwritable is left for whoever clears it next
export function removeTree(trash: string): void {
  const deadline = performance.now() + UNLOCK_DEADLINE_MS;
  const late = () => performance.now() >= deadline;
  if (removed(trash)) return;
  for (let pass = 1; !late(); pass++) {
    clearFlags(trash);
    if (removed(trash) || pass === UNLOCK_PASSES || late() || !openedFolders(trash)) return;
  }
}

function removed(trash: string): boolean {
  try {
    rmSync(trash, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

// -R without -H or -L follows no symlink. `schg` needs root, which a confined step does not have.
function clearFlags(path: string): void {
  try {
    execFileSync(CHFLAGS, ["-R", "nouchg,nouappnd", path], { stdio: "ignore" });
  } catch {
    // what it could not clear, the removal reports by failing
  }
}

// `chmod -h` changes a symlink rather than its target: the entry is still at a path a leftover
// process can swap. Not fs.lchmodSync, which opens the path and fails on a directory with EISDIR.
export function unlock(...paths: string[]): void {
  try {
    execFileSync(CHMOD, ["-h", "u+rwx", ...paths], { stdio: "ignore" });
  } catch {
    // the rename or removal that follows reports what is still wrong by failing
  }
}

const PATHS_PER_CHMOD = 500;

/** Whether any folder that was shut is open now: if none is, another pass would find the same tree. */
function openedFolders(root: string): boolean {
  let opened = false;
  for (let level = [root]; level.length > 0; level = level.flatMap(foldersIn)) {
    const shut = level.filter(isShut);
    for (let from = 0; from < shut.length; from += PATHS_PER_CHMOD) unlock(...shut.slice(from, from + PATHS_PER_CHMOD));
    opened ||= shut.some((folder) => !isShut(folder));
  }
  return opened;
}

function isShut(folder: string): boolean {
  try {
    return (lstatSync(folder).mode & 0o700) !== 0o700;
  } catch {
    return false;
  }
}

function foldersIn(folder: string): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(folder, entry.name));
  } catch {
    return [];
  }
}
