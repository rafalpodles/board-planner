import type { RequiredCheck } from "./required-checks";

interface Run {
  name: string;
  status: string;
  conclusion: string | null;
  app?: { id?: number } | null;
  check_suite?: { id?: number } | null;
}

export const isRunOf = (check: RequiredCheck, run: Pick<Run, "name" | "app">) =>
  run.name === check.name && (check.appId === null || run.app?.id === check.appId);

const suiteOf = (run: Run) => run.check_suite?.id ?? 0;
const going = (run: Run) => run.status !== "completed";
const sameJob = (a: Run, b: Run) => a.name === b.name && a.app?.id === b.app?.id;

/**
 * The suites it must be known the workflow of before the required checks can be judged: a newer run may
 * replace an older one, and a check run names its suite but not its workflow. Empty when no answer could
 * change the verdict, which is the ordinary case and costs no request.
 */
function suitesInDoubt(required: RequiredCheck[], runs: Run[], accepted: (run: Run) => boolean): number[] {
  const doubted = required.some((check) => {
    const own = runs.filter((run) => suiteOf(run) && isRunOf(check, run));
    const reached = new Set(own.map(suiteOf));
    const notReached = runs.filter((run) => going(run) && !reached.has(suiteOf(run)));
    const isRerunOf = (old: Run, run: Run) =>
      suiteOf(run) > suiteOf(old) && runs.some((job) => suiteOf(job) === suiteOf(old) && sameJob(job, run));
    if (own.some((old) => notReached.some((run) => isRerunOf(old, run)))) return true;

    const newest = Math.max(...reached);
    const settled = own.some((run) => suiteOf(run) === newest && !going(run) && !accepted(run));
    return !settled && own.some((run) => suiteOf(run) < newest && !accepted(run));
  });
  return doubted ? [...new Set(runs.map(suiteOf).filter(Boolean))] : [];
}

/** The runs that still speak for the commit. One whose newer run has not come to the same job yet is open again. */
function standing<R extends Run>(runs: R[], workflowOf: (suite: number) => string | null): R[] {
  return runs.flatMap((run) => {
    const workflow = workflowOf(suiteOf(run));
    if (!workflow) return [run];
    const newer = runs.filter((other) => suiteOf(other) > suiteOf(run) && workflowOf(suiteOf(other)) === workflow);
    if (newer.some((other) => sameJob(other, run))) return [];
    return newer.some(going) ? [{ ...run, status: "queued", conclusion: null, completed_at: null, html_url: null }] : [run];
  });
}

const MAX_KEPT_SUITES = 5_000;
const ASK_AGAIN_MS = 60 * 60 * 1000;
// Which workflow a suite belongs to never changes, so one answer serves every later sync
const keptSuites = new Map<string, { workflow: string | null; askedAt: number }>();

function keep(key: string, workflow: string | null) {
  keptSuites.delete(key);
  keptSuites.set(key, { workflow, askedAt: Date.now() });
  for (const oldest of keptSuites.keys()) {
    if (keptSuites.size <= MAX_KEPT_SUITES) break;
    keptSuites.delete(oldest);
  }
}

function read(body: unknown): Map<number, string> {
  const listed = (body as { workflow_runs?: unknown } | null)?.workflow_runs;
  const workflows = new Map<number, string>();
  for (const run of Array.isArray(listed) ? listed : []) {
    if (Number.isSafeInteger(run?.check_suite_id) && Number.isSafeInteger(run?.workflow_id)) {
      workflows.set(run.check_suite_id, `${run.workflow_id} ${run.event}`);
    }
  }
  return workflows;
}

/**
 * `runs` without those a newer run of the same workflow has replaced, as GitHub judges a required check: it
 * looks at the newest suite of each workflow. Two workflows with a job of one name both stay, and so do runs
 * of one workflow started by different events. Where GitHub does not say which workflow ran, all stay.
 */
export async function withoutReplaced<R extends Run>(
  required: RequiredCheck[],
  runs: R[],
  accepted: (run: Run) => boolean,
  repository: string,
  askWorkflowRuns: () => Promise<unknown>
): Promise<R[]> {
  const suites = suitesInDoubt(required, runs, accepted);
  if (suites.length === 0) return runs;

  const keyOf = (suite: number) => `${repository} ${suite}`;
  const known = (suite: number) => {
    const kept = keptSuites.get(keyOf(suite));
    return kept && (kept.workflow !== null || Date.now() - kept.askedAt < ASK_AGAIN_MS);
  };
  if (!suites.every(known)) {
    try {
      const workflows = read(await askWorkflowRuns());
      for (const suite of suites) keep(keyOf(suite), workflows.get(suite) ?? null);
    } catch {
      return runs;
    }
  }
  const workflows = new Map(suites.map((suite) => [suite, keptSuites.get(keyOf(suite))?.workflow ?? null]));
  return standing(runs, (suite) => workflows.get(suite) ?? null);
}
