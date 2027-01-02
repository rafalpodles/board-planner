/**
 * Decides which e2e/groups.ts Playwright groups a CI run needs, cuts them into jobs of about even
 * time (e2e/shards.ts), and says whether the macOS worker jobs can be affected
 * (e2e/affected-worker.ts). Appends both straight to $GITHUB_OUTPUT, as `e2e=[...]`, the matrix of
 * the `e2e` job as it is, and `worker=true|false` — not to stdout:
 * piping this script's stdout through `$(...)` reliably came back empty on the Linux runner for
 * reasons that were never pinned down, so the workflow step no longer captures it that way.
 *
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/plan-e2e-groups.ts
 *
 * Runs before `npm ci`, so it must import nothing outside this repo's own TypeScript — Node 26
 * runs that directly (see scripts/audit-production.ts).
 *
 * Full, never partial, whenever the answer isn't cheap and safe to compute: a manual
 * workflow_dispatch re-run, a push straight to main (the branch Railway auto-deploys from, and the
 * one place a partial answer would run right before a deploy), a diff that names no file, or any
 * failure along the way — including a bug in this file itself, when ci.yml runs every group whole. Ambiguity always errs toward running more tests, not fewer.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { GROUP_NAMES, type GroupName } from "../e2e/groups.ts";
import { computeAffectedGroups } from "../e2e/affected-groups.ts";
import { workerAffected } from "../e2e/affected-worker.ts";
import { planShards } from "../e2e/shards.ts";
import TIMES from "../e2e/spec-times.json" with { type: "json" };

function changedFiles(): string[] {
  // --no-renames: a moved route file keeps the groups e2e/route-groups.json measured under its old path
  const out = execFileSync("git", ["diff", "--name-only", "--no-renames", "origin/main...HEAD"], {
    encoding: "utf8",
  });
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

interface Plan {
  groups: GroupName[];
  worker: boolean;
}

const EVERYTHING: Plan = { groups: GROUP_NAMES, worker: true };

function decide(): Plan {
  if (process.env.GITHUB_EVENT_NAME === "workflow_dispatch") return EVERYTHING;
  if (process.env.GITHUB_REF_NAME === "main") return EVERYTHING;
  const files = changedFiles();
  const groups = computeAffectedGroups(files);
  return groups.length === 0 ? EVERYTHING : { groups, worker: workerAffected(files) };
}

let plan: Plan;
try {
  plan = decide();
} catch {
  plan = EVERYTHING;
}

const jobs = planShards(plan.groups, TIMES);
const output = `e2e=${JSON.stringify(jobs)}\nworker=${plan.worker}\n`;
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, output);
  for (const { group, server, shard, specs, seconds } of jobs) {
    console.log(`${group} (shard ${shard}, ${server}): ${specs.split(" ").length} specs, about ${(seconds / 60).toFixed(1)} min of tests`);
  }
} else {
  process.stdout.write(output);
}
