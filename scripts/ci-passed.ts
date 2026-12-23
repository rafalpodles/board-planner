// The "CI passed" job: $NEEDS is its `needs` context. A macOS job GitHub cancelled before any runner took
// it counts as passed when its `_on_intel` twin passed (BP-1202). Runs with no `npm ci`.

export const TWIN_SUFFIX = "_on_intel";

type Need = { result: string; outputs?: Record<string, string> };

export interface Verdict {
  passed: boolean;
  errors: string[];
  warnings: string[];
}

const passes = (need: Need) => need.result === "success" || need.result === "skipped";
const started = (need: Need) => need.outputs?.acquired === "true";
export const FINAL_RESULTS = ["success", "failure", "skipped"];
const neverStarted = (need: Need) => !FINAL_RESULTS.includes(need.result) && !started(need);

export function judge(needs: Record<string, Need>): Verdict {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (Object.keys(needs).length === 0) {
    return { passed: false, errors: ["NEEDS names no job: there is nothing to judge"], warnings };
  }

  for (const [job, need] of Object.entries(needs)) {
    const primary = job.endsWith(TWIN_SUFFIX) ? job.slice(0, -TWIN_SUFFIX.length) : null;
    if (primary !== null && primary in needs) continue;
    if (passes(need)) continue;

    const twin = needs[job + TWIN_SUFFIX];
    if (twin === undefined || !neverStarted(need)) {
      errors.push(`${job}: ${need.result}`);
    } else if (twin.result === "success") {
      warnings.push(`${job} was cancelled before it started; ${job}${TWIN_SUFFIX} ran it on Intel and passed`);
    } else if (neverStarted(twin)) {
      errors.push(
        `${job} got no runner on macOS arm64 nor on Intel: GitHub had no capacity, no test failed. Re-run the failed jobs.`
      );
    } else if (twin.result === "skipped") {
      errors.push(`${job}: cancelled with the whole run`);
    } else {
      errors.push(`${job} was cancelled before it started, and ${job}${TWIN_SUFFIX} on Intel: ${twin.result}`);
    }
  }

  return { passed: errors.length === 0, errors, warnings };
}

if (import.meta.main) {
  let needs: Record<string, Need>;
  try {
    needs = JSON.parse(process.env.NEEDS || "{}");
  } catch {
    console.log("::error title=CI passed::NEEDS is not JSON");
    process.exit(1);
  }
  for (const [job, { result }] of Object.entries(needs)) console.log(`${job}: ${result}`);
  const { passed, errors, warnings } = judge(needs);
  for (const warning of warnings) console.log(`::warning title=CI passed::${warning}`);
  for (const error of errors) console.log(`::error title=CI passed::${error}`);
  process.exit(passed ? 0 : 1);
}
