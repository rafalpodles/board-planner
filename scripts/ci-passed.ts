// The "CI passed" job: $NEEDS is its `needs` context. A macOS job GitHub cancelled for want of an arm64
// runner counts as passed when its `_on_intel` twin passed (BP-1202). Runs with no `npm ci`.

export const TWIN_SUFFIX = "_on_intel";

type Need = { result: string };

export interface Verdict {
  passed: boolean;
  errors: string[];
  warnings: string[];
}

const passes = (result: string | undefined) => result === "success" || result === "skipped";

export function judge(needs: Record<string, Need>): Verdict {
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const [job, { result }] of Object.entries(needs)) {
    const primary = job.endsWith(TWIN_SUFFIX) ? job.slice(0, -TWIN_SUFFIX.length) : null;
    if (primary !== null && primary in needs) continue;
    if (passes(result)) continue;

    const twin = needs[job + TWIN_SUFFIX];
    if (result !== "cancelled" || twin === undefined) {
      errors.push(`${job}: ${result}`);
    } else if (twin.result === "success") {
      warnings.push(`${job} got no macOS arm64 runner; ${job}${TWIN_SUFFIX} ran it on Intel and passed`);
    } else if (twin.result === "cancelled") {
      errors.push(
        `${job} got no runner on macOS arm64 nor on Intel: GitHub had no capacity, no test failed. Re-run the failed jobs.`
      );
    } else if (twin.result === "skipped") {
      errors.push(`${job}: cancelled after a runner took it, or with the whole run`);
    } else {
      errors.push(`${job} got no macOS arm64 runner, and ${job}${TWIN_SUFFIX} on Intel: ${twin.result}`);
    }
  }

  return { passed: errors.length === 0, errors, warnings };
}

if (import.meta.main) {
  const needs = JSON.parse(process.env.NEEDS ?? "{}") as Record<string, Need>;
  for (const [job, { result }] of Object.entries(needs)) console.log(`${job}: ${result}`);
  const { passed, errors, warnings } = judge(needs);
  for (const warning of warnings) console.log(`::warning title=CI passed::${warning}`);
  for (const error of errors) console.log(`::error title=CI passed::${error}`);
  process.exit(passed ? 0 : 1);
}
