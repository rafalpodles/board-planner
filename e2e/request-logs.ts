/** Reads the request logs a CI run's e2e jobs uploaded: one directory per job, or a single job's own. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { backToBack, type TestWindow } from "./route-groups.ts";

export function ndjson<T>(dir: string, file: string): T[] {
  return readFileSync(join(dir, file), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

export function filesOf(dir: string, prefix: string): string[] {
  return readdirSync(dir).filter((file) => file.startsWith(prefix) && file.endsWith(".ndjson"));
}

/** One entry per Playwright run, the first pass first; a second pass is a run of its own, with a global setup in between */
export function testRunsOf(dir: string): TestWindow[][] {
  return filesOf(dir, "tests-")
    .map((file) => {
      const lines = ndjson<TestWindow | { runEnd: number }>(dir, file);
      const runEnd = lines.find((line): line is { runEnd: number } => "runEnd" in line)?.runEnd;
      return backToBack(lines.filter((line): line is TestWindow => !("runEnd" in line)), runEnd);
    })
    .filter((run) => run.length > 0)
    .sort((a, b) => a[0].start - b[0].start);
}

export function jobDirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const own = readdirSync(dir).some((file) => file.endsWith(".ndjson")) ? [dir] : [];
  const nested = readdirSync(dir)
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isDirectory());
  return [...own, ...nested];
}
