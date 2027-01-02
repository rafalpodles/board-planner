import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Directories a worker that was killed never got to remove: each carries its worker's pid after the
 * prefix, and one whose process is gone is nobody's. Judged by the process and not by the age of the
 * directory, whose mtime says nothing of a run that has long since stopped adding files to it.
 */
export function sweepAbandoned(prefix: string, tmp: string, remove: (path: string) => void, alive: (pid: number) => boolean = pidAlive): void {
  let names: string[];
  try {
    names = readdirSync(tmp);
  } catch {
    return;
  }
  const owned = new RegExp(`^${prefix}(\\d+)-`);
  for (const name of names) {
    const owner = owned.exec(name);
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
