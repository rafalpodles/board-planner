// The "CI passed" job: $NEEDS is its `needs` context. A macOS job that never got a runner counts as passed
// when its `_on_intel` twin passed (BP-1202). `needs` cannot tell that from a runner that died mid-job, so
// "never got a runner" is read from the jobs API, by the job names in $JOB_NAMES. Runs with no `npm ci`.

export const TWIN_SUFFIX = "_on_intel";
export const FINAL_RESULTS = ["success", "failure", "skipped"];

type Need = { result: string; outputs?: Record<string, string> };
type Job = { name: string; runner_name?: string | null; steps?: unknown[] };

export interface Verdict {
  passed: boolean;
  errors: string[];
  warnings: string[];
}

const passes = (need: Need) => need.result === "success" || need.result === "skipped";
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
    if (passes(need)) continue;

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

async function jobsOfThisAttempt(): Promise<Job[]> {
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
  if (Object.entries(needs).some(([job, need]) => job + TWIN_SUFFIX in needs && unfinished(need))) {
    try {
      runnerless = runnerlessJobs(names, await jobsOfThisAttempt());
    } catch (error) {
      console.log(`::warning title=CI passed::could not read this run's jobs, so no Intel twin counts: ${error}`);
    }
  }

  const { passed, errors, warnings } = judge(needs, runnerless);
  for (const warning of warnings) console.log(`::warning title=CI passed::${warning}`);
  for (const error of errors) console.log(`::error title=CI passed::${error}`);
  return passed ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
