import type { RequiredCheck } from "./required-checks";

export interface Run {
  name: string;
  status: string;
  conclusion: string | null;
  app?: { id?: number; slug?: string } | null;
  check_suite?: { id?: number } | null;
  /** Skipped, where the last run that did say something had not passed */
  afterFailure?: boolean;
}

export const isRunOf = (check: RequiredCheck, run: Pick<Run, "name" | "app">) =>
  run.name === check.name && (check.appId === null || run.app?.id === check.appId);

// Another app has one suite for a commit and no workflow, so nothing of its replaces or is replaced
const isWorkflowRun = (run: Run) => !!run.check_suite?.id && (run.app?.slug ?? "github-actions") === "github-actions";
const suiteOf = (run: Run) => run.check_suite!.id!;
const going = (run: Run) => run.status !== "completed";
const passed = (run: Run) => run.conclusion === "success";
const silent = (run: Run) => run.conclusion === "skipped" || run.conclusion === "neutral";
const newestOf = (runs: Run[]) => runs.reduce((newest, run) => Math.max(newest, suiteOf(run)), 0);

/** Whether the verdict on a required check hangs on which workflow each suite is of, which a check run does not say. */
function isInDoubt(check: RequiredCheck, runs: Run[]): boolean {
  const own = runs.filter((run) => isRunOf(check, run));
  if (own.length === 0) return false;
  const suites = new Set(own.map(suiteOf));
  const oldest = Math.min(...suites);
  if (runs.some((run) => suiteOf(run) > oldest && !suites.has(suiteOf(run)))) return true;
  const newest = newestOf(own);
  const failed = own.some((run) => suiteOf(run) === newest && !going(run) && !passed(run) && !silent(run));
  return !failed && own.some((run) => suiteOf(run) < newest && !passed(run) && !silent(run));
}

/**
 * What of these runs speaks for the commit; `required-checks.test.ts` has the rule as a table. The newest run
 * of each workflow decides. Where it has no such job, the job is open again, or unreported if that run is over.
 * Where it skipped the job, the last run that did not skip it still counts, unless that one did not pass.
 */
function standing<R extends Run>(runs: R[], workflowOf: (run: R) => string | undefined): R[] {
  return runs.flatMap((run) => {
    const workflow = workflowOf(run);
    if (!workflow) return [run];
    const all = runs.filter((other) => workflowOf(other) === workflow);
    const newest = newestOf(all);
    const last = all.filter((other) => suiteOf(other) === newest);
    const now = last.filter((other) => other.name === run.name);
    if (now.length === 0) {
      const open = last.some(going) ? { status: "queued", conclusion: null } : { status: "completed", conclusion: "stale" };
      return [{ ...run, ...open, completed_at: null, html_url: null }];
    }
    if (!now.every(silent)) return suiteOf(run) === newest ? [run] : [];

    const spoke = all.filter((other) => other.name === run.name && !silent(other));
    const before = spoke.filter((other) => suiteOf(other) === newestOf(spoke));
    const failed = before.some((other) => !going(other) && !passed(other));
    if (suiteOf(run) === newest) return [failed ? { ...run, afterFailure: true } : run];
    return !failed && before.includes(run) ? [run] : [];
  });
}

export const MAX_KEPT_SUITES = 5_000;
export const ASK_AGAIN_MS = 60 * 60 * 1000;
// Which workflow a suite belongs to never changes, so one answer serves every later sync
const workflows = new Map<string, string>();
const refusedUntil = new Map<string, number>();

function keep(suite: string, workflow: string) {
  workflows.delete(suite);
  workflows.set(suite, workflow);
  for (const oldest of workflows.keys()) {
    if (workflows.size <= MAX_KEPT_SUITES) break;
    workflows.delete(oldest);
  }
}

function keepRefusal(reader: string) {
  for (const [other, until] of refusedUntil) if (until <= Date.now()) refusedUntil.delete(other);
  refusedUntil.set(reader, Date.now() + ASK_AGAIN_MS);
}

function read(body: unknown): Map<number, string> {
  const listed = (body as { workflow_runs?: unknown } | null)?.workflow_runs;
  const found = new Map<number, string>();
  for (const run of Array.isArray(listed) ? listed : []) {
    if (Number.isSafeInteger(run?.check_suite_id) && Number.isSafeInteger(run?.workflow_id)) {
      found.set(run.check_suite_id, `${run.workflow_id} ${run.event}`);
    }
  }
  return found;
}

export interface WorkflowRuns {
  repository: string;
  /** Tells tokens apart, since one may be refused what another may read */
  reader: () => Promise<string>;
  ask: () => Promise<unknown>;
  isLasting: (refusal: unknown) => boolean;
}

/**
 * The runs to judge the required checks by. Two workflows with a job of one name both count, and so do runs of
 * one workflow started by different events. `unread` says GitHub did not tell which workflow ran: then only the
 * checks that do not hang on it are left, so a failure among the runs still is one and nothing else is known.
 */
export async function withoutReplaced<R extends Run>(
  required: RequiredCheck[],
  runs: R[],
  { repository, reader, ask, isLasting }: WorkflowRuns
): Promise<{ runs: R[]; unread?: "refused" | "failed" }> {
  const own = runs.filter(isWorkflowRun);
  const doubted = required.filter((check) => isInDoubt(check, own));
  if (doubted.length === 0) return { runs };

  const keyOf = (suite: number) => `${repository} ${suite}`;
  const suites = [...new Set(own.map(suiteOf))];
  const found = new Map(suites.map((suite) => [suite, workflows.get(keyOf(suite))]));
  const unread = async (why: "refused" | "failed") => {
    const settled = required.filter((check) => !doubted.includes(check));
    return { runs: runs.filter((run) => settled.some((check) => isRunOf(check, run))), unread: why };
  };
  if (![...found.values()].every(Boolean)) {
    const asking = `${repository} ${await reader()}`;
    if ((refusedUntil.get(asking) ?? 0) > Date.now()) return unread("refused");
    try {
      for (const [suite, workflow] of read(await ask())) {
        if (!found.has(suite)) continue;
        found.set(suite, workflow);
        keep(keyOf(suite), workflow);
      }
    } catch (refusal) {
      if (!isLasting(refusal)) return unread("failed");
      keepRefusal(asking);
      return unread("refused");
    }
    if (![...found.values()].every(Boolean)) return unread("failed");
  }
  return { runs: standing(runs, (run) => (isWorkflowRun(run) ? found.get(suiteOf(run)) : undefined)) };
}
