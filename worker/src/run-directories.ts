import { lstatSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What a directory of one run is called in the temp directory: whose it is, then what mkdtemp adds. */
export const runDirectoryPrefix = (prefix: string): string => `${prefix}${process.pid}-`;

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Directories a worker that was killed never got to remove: each carries its worker's pid in its name,
 * and one whose process is gone is nobody's. Judged by the process and not by the age of the directory,
 * whose mtime says nothing of a run that has long since stopped adding files to it. A live sibling's are
 * left alone.
 */
export function sweepRunDirectories(
  prefix: string,
  remove: (path: string) => void,
  tmp: string = tmpdir(),
  alive: (pid: number) => boolean = pidAlive,
): void {
  let names: string[];
  try {
    names = readdirSync(tmp);
  } catch {
    return;
  }
  for (const name of names) {
    const owner = new RegExp(`^${prefix}(\\d+)-`).exec(name);
    if (!owner || alive(Number(owner[1]))) continue;
    const path = join(tmp, name);
    try {
      if (!lstatSync(path).isDirectory()) continue;
    } catch {
      continue;
    }
    remove(path);
  }
}
