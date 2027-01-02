// The "CI passed" job: $NEEDS is its `needs` context. Which e2e jobs a run has is plan_e2e's answer, so each one it
// chose is looked up in the jobs API: one that failed, was cancelled or never ran is red, whatever `needs` makes of
// the matrix (BP-1332). A macOS job that never got a runner counts as passed
// when its `_on_intel` twin passed (BP-1202). `needs` cannot tell that from a runner that died mid-job, so
// "never got a runner" is read from the jobs API, by the job names in $JOB_NAMES. Runs with no `npm ci`.

import { GROUP_NAMES } from "../e2e/groups.ts";

export const TWIN_SUFFIX = "_on_intel";
export const FINAL_RESULTS = ["success", "failure", "skipped"];

// The jobs whose own `if:` may leave them out. Any other job that was skipped did not do its part
export const MAY_BE_SKIPPED: readonly string[] = ["worker", "smoke_worker", "smoke_licence"];

type Need = { result: string; outputs?: Record<string, string> };
type Job = { name: string; conclusion?: string | null; runner_name?: string | null; steps?: unknown[] };

export interface Verdict {
  passed: boolean;
  errors: string[];
  warnings: string[];
}

const passes = (job: string, need: Need) =>
  need.result === "success" || (need.result === "skipped" && MAY_BE_SKIPPED.includes(job));
const unfinished = (need: Need) => !FINAL_RESULTS.includes(need.result) && need.outputs?.acquired !== "true";

export function judge(needs: Record<string, Need>, runnerless: ReadonlySet<string>): Verdict {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (Object.keys(needs).length === 0) {
    return { passed: false, errors: ["NEEDS names no job: there is nothing to judge"], warnings };
  }

  const neverStarted = (job: string) => unfinished(needs[job]) && runnerless.has(job);

  for (const [job, need] of Object.entries(needs)) {
    const primary = job.endsWith(TWIN_SUFFIX) ? job.slice(0, -TWIN_SUFFIX.length) : null;
    if (primary !== null && primary in needs) continue;
    if (passes(job, need)) continue;

    const twin = job + TWIN_SUFFIX;
    if (!(twin in needs) || !neverStarted(job)) {
      errors.push(`${job}: ${need.result}`);
    } else if (needs[twin].result === "success") {
      warnings.push(`${job} never got a macOS arm64 runner; ${twin} ran it on Intel and passed`);
    } else if (neverStarted(twin)) {
      errors.push(
        `${job} got no runner on macOS arm64 nor on Intel: GitHub had no capacity, no test failed. Re-run the failed jobs.`
      );
    } else if (needs[twin].result === "skipped") {
      errors.push(`${job}: ${need.result}, and the whole run was cancelled`);
    } else {
      errors.push(`${job} never got a macOS arm64 runner, and ${twin} on Intel: ${needs[twin].result}`);
    }
  }

  return { passed: errors.length === 0, errors, warnings };
}

export function runnerlessJobs(names: Record<string, string>, jobs: Job[]): Set<string> {
  const runnerless = new Set<string>();
  for (const [job, name] of Object.entries(names)) {
    const record = jobs.find((candidate) => candidate.name === name);
    if (record && !record.runner_name && (record.steps?.length ?? 0) === 0) runnerless.add(job);
  }
  return runnerless;
}

/** The e2e jobs the run had to have, by name: the plan's, or every group whole where ci.yml falls back to that. */
export function plannedE2eJobs(plan: Need | undefined): string[] {
  const answer = plan?.result === "success" ? plan.outputs?.e2e : undefined;
  const chosen = JSON.parse(answer || "[]") as { group: string; shard: number; server?: string }[];
  const jobs = chosen.length > 0 ? chosen : GROUP_NAMES.map((group) => ({ group, shard: 1, server: undefined }));
  return jobs.map(({ group, shard, server = "dev" }) => `End to end — ${group} (shard ${shard}, ${server})`);
}

export function e2eErrors(planned: readonly string[], jobs: readonly Job[]): string[] {
  return planned.flatMap((name) => {
    const conclusion = jobs.find((job) => job.name === name)?.conclusion;
    if (conclusion === "success") return [];
    return [`${name}: ${conclusion ?? "planned, and never ran"}`];
  });
}

const RETRY_AFTER_MS = (process.env.JOBS_RETRY_AFTER_MS ?? "2000,5000,15000,30000").split(",").map(Number);

/** The jobs API can lag behind: a job that is over may still have no conclusion, or not be listed yet. */
async function jobsOfThisAttempt(planned: readonly string[], waits = RETRY_AFTER_MS): Promise<Job[]> {
  const again = async () => {
    await new Promise((resolve) => setTimeout(resolve, waits[0]));
    return jobsOfThisAttempt(planned, waits.slice(1));
  };
  let jobs: Job[];
  try {
    jobs = await readJobs();
  } catch (error) {
    if (waits.length === 0) throw error;
    return again();
  }
  const settled = planned.every((name) => jobs.find((job) => job.name === name)?.conclusion);
  return settled || waits.length === 0 ? jobs : again();
}

async function readJobs(): Promise<Job[]> {
  const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_TOKEN } = process.env;
  const url = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}/jobs?per_page=100`;
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return ((await response.json()) as { jobs: Job[] }).jobs;
}

async function main(): Promise<number> {
  let needs: Record<string, Need>;
  let names: Record<string, string>;
  try {
    needs = JSON.parse(process.env.NEEDS || "{}");
    names = JSON.parse(process.env.JOB_NAMES || "{}");
  } catch {
    console.log("::error title=CI passed::NEEDS or JOB_NAMES is not JSON");
    return 1;
  }
  for (const [job, { result }] of Object.entries(needs)) console.log(`${job}: ${result}`);

  let runnerless = new Set<string>();
  let e2e: string[] = [];
  const twinMayCount = Object.entries(needs).some(([job, need]) => job + TWIN_SUFFIX in needs && unfinished(need));
  let planned: string[] = [];
  try {
    if ("e2e" in needs) planned = plannedE2eJobs(needs.plan_e2e);
  } catch {
    e2e = ["plan_e2e's answer cannot be read, so nothing says which e2e jobs had to run; re-run all jobs for a new plan"];
  }
  if (planned.length > 0 || twinMayCount) {
    try {
      const jobs = await jobsOfThisAttempt(planned);
      runnerless = runnerlessJobs(names, jobs);
      e2e.push(...e2eErrors(planned, jobs));
    } catch (error) {
      console.log(`::warning title=CI passed::could not read this run's jobs, so no Intel twin counts: ${error}`);
      if (planned.length > 0) e2e = ["could not tell whether every planned e2e job ran; re-run this job alone"];
    }
  }

  const { errors, warnings } = judge(needs, runnerless);
  errors.push(...e2e);
  for (const warning of warnings) console.log(`::warning title=CI passed::${warning}`);
  for (const error of errors) console.log(`::error title=CI passed::${error}`);
  return errors.length === 0 ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
