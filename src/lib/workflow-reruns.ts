import type { RequiredCheck } from "./required-checks";

export interface Run {
  name: string;
  status: string;
  conclusion: string | null;
  app?: { id?: number; slug?: string } | null;
  check_suite?: { id?: number } | null;
  /** Of a skipped one: the runs before it that failed, and that it says nothing of */
  afterFailure?: Run[];
}

export const isRunOf = (check: RequiredCheck, run: Pick<Run, "name" | "app">) =>
  run.name === check.name && (check.appId === null || run.app?.id === check.appId);

// Another app has one suite for a commit and no workflow, so nothing of its replaces or is replaced
const isWorkflowRun = (run: Run) => !!run.check_suite?.id && (run.app?.slug ?? "github-actions") === "github-actions";
const suiteOf = (run: Run) => run.check_suite!.id!;
const going = (run: Run) => run.status !== "completed";
const passed = (run: Run) => run.conclusion === "success";
const silent = (run: Run) => run.conclusion === "skipped" || run.conclusion === "neutral";
const failed = (run: Run) => !going(run) && !passed(run) && !silent(run);
const newestOf = (runs: Run[]) => runs.reduce((newest, run) => Math.max(newest, suiteOf(run)), 0);

// A matrix and a reusable workflow list their jobs under longer names once they start
const jobOf = (run: Run) => run.name.split(" / ")[0].replace(/ \(.*$/, "");

interface Unasked {
  /** The suites whose workflow would settle the check, none where no answer could change it */
  toAsk: number[];
  /** What to say of the check without an answer: all its runs, its newest only, or that it is not known */
  otherwise: "all" | "newest" | "unknown";
}

/**
 * What the runs of a commit say about a required check while nobody has said which workflow each suite is of.
 * A newest run that failed or is going is no pass whatever the answer. A later suite without the check may be
 * a run that has not come to it, unless it shares no job with the check's own: every run lists its first jobs.
 */
function unasked(check: RequiredCheck, runs: Run[]): Unasked {
  const own = runs.filter((run) => isRunOf(check, run));
  if (own.length === 0) return { toAsk: [], otherwise: "all" };
  const suites = new Set(own.map(suiteOf));
  const oldest = Math.min(...suites);
  const newest = own.filter((run) => suiteOf(run) === newestOf(own));
  const spoke = own.filter((run) => !silent(run));
  const lastGoes = spoke.some((run) => suiteOf(run) === newestOf(spoke) && going(run));
  const agree = newest.some(failed) || !own.some((run) => failed(run) || (going(run) && !lastGoes));

  const others = runs.filter((run) => suiteOf(run) > oldest && !suites.has(suiteOf(run)));
  if (agree && others.length === 0) return { toAsk: [], otherwise: "all" };
  const beside = runs.filter((run) => suites.has(suiteOf(run)));
  const mayReplace = others.some((later) => beside.some((run) => suiteOf(run) < suiteOf(later) && jobOf(run) === jobOf(later)));
  return {
    toAsk: [...new Set(runs.map(suiteOf))].filter((suite) => suite >= oldest),
    otherwise: agree && !mayReplace ? "all" : newest.some((run) => failed(run) || going(run)) ? "newest" : "unknown",
  };
}

/**
 * What of these runs speaks for the commit; `required-checks.test.ts` has the rule as a table. The newest run
 * of each workflow decides. Where it has no such job, the job is open again, or unreported if that run is over.
 * Where it skipped the job, the last run that did not skip it still counts, unless that one did not pass.
 */
export function standing<R extends Run>(runs: R[], workflowOf: (run: R) => string | undefined, withoutJobs: Map<number, string>): R[] {
  return runs.flatMap((run) => {
    const workflow = workflowOf(run);
    if (!workflow) return [run];
    const all = runs.filter((other) => workflowOf(other) === workflow);
    const empty = [...withoutJobs].filter(([, other]) => other === workflow).map(([suite]) => suite);
    const newest = Math.max(newestOf(all), ...empty);
    const last = all.filter((other) => suiteOf(other) === newest);
    const now = last.filter((other) => other.name === run.name);
    if (now.length === 0) {
      const open = last.some(going) ? { status: "queued", conclusion: null } : { status: "completed", conclusion: "stale" };
      return [{ ...run, ...open, completed_at: null, html_url: null }];
    }
    if (!now.every(silent)) return suiteOf(run) === newest ? [run] : [];

    const spoke = all.filter((other) => other.name === run.name && !silent(other));
    const before = spoke.filter((other) => suiteOf(other) === newestOf(spoke));
    const afterFailure = before.filter(failed);
    if (suiteOf(run) === newest) return [afterFailure.length > 0 ? { ...run, afterFailure } : run];
    return afterFailure.length === 0 && before.includes(run) ? [run] : [];
  });
}

/** The same, to tell what has to be corrected: the failures a skipped run stands for, in its place. */
export const withFailures = <R extends Run>(runs: R[]): R[] => [...new Set(runs.flatMap((run) => (run.afterFailure as R[] | undefined) ?? [run]))];

export const MAX_KEPT_SUITES = 5_000;
export const ASK_AGAIN_MS = 60 * 60 * 1000;
export const MAX_RUN_PAGES = 3;
const PAGE = 100;
// Which workflow a suite belongs to never changes, so one answer serves every later sync
const workflows = new Map<string, string>();
/** By commit, the runs GitHub listed that had no job yet, as one that waits for an approval */
const jobless = new Map<string, Map<number, string>>();
const refusedAt = new Map<string, number>();

function keep<V>(kept: Map<string, V>, key: string, value: V) {
  kept.delete(key);
  kept.set(key, value);
  for (const oldest of kept.keys()) {
    if (kept.size <= MAX_KEPT_SUITES) break;
    kept.delete(oldest);
  }
}

function read(body: unknown): { found: [number, string][]; last: boolean } {
  const answer = (body as { workflow_runs?: unknown } | null)?.workflow_runs;
  const listed = Array.isArray(answer) ? answer : [];
  const named = listed.filter((run) => Number.isSafeInteger(run?.check_suite_id) && Number.isSafeInteger(run?.workflow_id));
  return { found: named.map((run) => [run.check_suite_id, `${run.workflow_id} ${run.event}`]), last: listed.length < PAGE };
}

export interface WorkflowRuns {
  repository: string;
  sha: string;
  /** Tells tokens apart, since one may be refused what another may read */
  reader: () => Promise<string>;
  ask: (page: number) => Promise<unknown>;
  isLasting: (refusal: unknown) => boolean;
  /** A lasting refusal from before this is asked about again; an hour ago when left out */
  since?: number;
  /** Called before GitHub is asked, with what is to be said should it not answer */
  meanwhile?: (given: Standing<Run>) => void;
}

interface Standing<R extends Run> {
  runs: R[];
  unread?: "refused" | "failed";
}

/**
 * The runs to judge the required checks by. Two workflows with a job of one name both count, and so do runs of
 * one workflow started by different events. Where GitHub does not tell which workflow ran, a check no answer
 * could make a pass or take one from is still given (`unasked`). `unread` says another one is left: then only
 * the known ones are here, so a failure among them still is one and nothing else may be concluded.
 */
export async function withoutReplaced<R extends Run>(
  required: RequiredCheck[],
  runs: R[],
  { repository, sha, reader, ask, isLasting, since = Date.now() - ASK_AGAIN_MS, meanwhile }: WorkflowRuns
): Promise<Standing<R>> {
  const ofWorkflows = runs.filter(isWorkflowRun);
  const checks = required.map((check) => ({ check, ...unasked(check, ofWorkflows) })).filter(({ toAsk }) => toAsk.length > 0);
  if (checks.length === 0) return { runs };

  const commit = `${repository} ${sha}`;
  const present = new Set(ofWorkflows.map(suiteOf));
  const found = new Map<number, string>();
  for (const suite of present) {
    const workflow = workflows.get(`${repository} ${suite}`);
    if (workflow) found.set(suite, workflow);
  }
  const isKnown = ({ toAsk }: Unasked) => toAsk.every((suite) => found.has(suite));

  const given = (why: Standing<R>["unread"]): Standing<R> => {
    const standingRuns = standing(runs, (run) => (isWorkflowRun(run) ? found.get(suiteOf(run)) : undefined), jobless.get(commit) ?? new Map());
    const notTold = checks.filter((check) => !isKnown(check));
    if (notTold.length === 0) return { runs: standingRuns };

    const own = notTold.flatMap(({ check, otherwise }) => {
      const all = runs.filter((run) => isRunOf(check, run));
      const newest = newestOf(all.filter(isWorkflowRun));
      if (otherwise === "unknown") return [];
      return otherwise === "all" ? all : all.filter((run) => !isWorkflowRun(run) || suiteOf(run) === newest);
    });
    const rest = standingRuns.filter((run) => !notTold.some(({ check }) => isRunOf(check, run)));
    if (notTold.every(({ otherwise }) => otherwise !== "unknown")) return { runs: [...new Set([...own, ...rest])] };
    return { runs: [...new Set([...own, ...rest.filter((run) => required.some((check) => isRunOf(check, run)))])], unread: why };
  };

  const askGitHub = async (): Promise<"refused" | "failed"> => {
    const asking = `${repository} ${await reader()}`;
    if ((refusedAt.get(asking) ?? 0) > since) return "refused";
    meanwhile?.(given("failed"));
    const empty = new Map<number, string>();
    try {
      for (let page = 1; page <= MAX_RUN_PAGES && !checks.every(isKnown); page++) {
        const answer = read(await ask(page));
        for (const [suite, workflow] of answer.found) {
          if (!present.has(suite)) {
            empty.set(suite, workflow);
            continue;
          }
          found.set(suite, workflow);
          keep(workflows, `${repository} ${suite}`, workflow);
        }
        if (answer.last) break;
      }
      refusedAt.delete(asking);
    } catch (refusal) {
      if (!isLasting(refusal)) return "failed";
      keep(refusedAt, asking, Date.now());
      return "refused";
    }
    keep(jobless, commit, empty);
    return "failed";
  };
  return given(checks.every(isKnown) ? undefined : await askGitHub());
}
