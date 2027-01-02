/**
 * Writes e2e/spec-times.json, the measured seconds of each spec that e2e/shards.ts cuts the CI jobs
 * by (BP-1332), from the request logs a run's e2e jobs uploaded. Take a green run that ran every
 * group, within the week its artifacts are kept:
 *
 *   gh run download <run> -p 'request-log-*' -D <dir>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/spec-times.ts <dir>
 *
 * A spec the run did not include keeps the time it had, and one that no longer exists is dropped.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GROUPS } from "../e2e/groups.ts";
import { jobDirs, testRunsOf } from "../e2e/request-logs.ts";

const FILE = process.env.SPEC_TIMES_FILE ?? join(import.meta.dirname, "..", "e2e", "spec-times.json");

const dir = process.argv[2];
if (!dir) {
  console.error("usage: scripts/spec-times.ts <dir>");
  process.exit(2);
}

const measured = new Map<string, number>();
for (const job of jobDirs(dir)) {
  const [firstPass = []] = testRunsOf(job);
  for (const { spec, start, end } of firstPass) measured.set(spec, (measured.get(spec) ?? 0) + (end - start) / 1000);
}
if (measured.size === 0) {
  console.error(`${dir} holds no test times`);
  process.exit(1);
}

const before = JSON.parse(readFileSync(FILE, "utf8")) as Record<string, number>;
const times: Record<string, number> = {};
for (const spec of Object.values(GROUPS).flat().sort()) {
  const seconds = measured.get(spec);
  if (seconds !== undefined) times[spec] = Math.max(1, Math.round(seconds));
  else if (before[spec] !== undefined) times[spec] = before[spec];
}
writeFileSync(FILE, `${JSON.stringify(times, null, 2)}\n`);
console.log(`measured ${measured.size} specs; ${Object.keys(times).length} have a time`);
