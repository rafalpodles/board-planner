import { githubApiBase } from "@/lib/github-host";
import { type CheckRun, type CommitReports, type CommitStatus, fetchCheckRuns, fetchJson, GitHubRefused, headersFor } from "@/lib/github";
import { standing, withFailures } from "@/lib/workflow-reruns";

const PAGE = 100;
const MAX_PAGES = 10;
const ACTIONS = "github-actions";
/** How long a check or a posted status of another app, which nothing says is still running, is waited for */
const GIVEN_UP_AFTER_MS = 24 * 60 * 60_000;
const BROKEN = new Set(["failure", "timed_out", "startup_failure"]);
/** The status of a workflow run, and of its job, behind an environment's approval */
const WAITS_FOR_A_PERSON = "waiting";
/** What starts a workflow for a branch itself, and for no pull request, comment or other workflow */
const A_BRANCHS_OWN = new Set(["push", "schedule", "workflow_dispatch"]);

interface Repository {
  owner: string;
  repo: string;
  token: string;
}

/** What a commit is judged for: a pull request by its head, or a branch of the repository. */
export type JudgedFor = { pullRequest: number; repository: string | null; branch: string | null } | { branch: string };

interface WorkflowRun {
  check_suite_id?: number;
  workflow_id?: number;
  event?: string;
  status?: string | null;
  head_branch?: string | null;
  head_repository?: { full_name?: string } | null;
}

export interface CountedChecks extends Pick<CommitReports, "runs" | "status"> {
  workflowsRun: boolean;
  /** Which workflow a run is of and what started it, for a job of GitHub Actions */
  workflowOf: (run: CheckRun) => string | undefined;
}

const asked = <T>({ owner, repo, token }: Repository, path: string) => fetchJson<T>(`${githubApiBase()}/repos/${owner}/${repo}/${path}`, headersFor(token));

async function everyPage<T>(read: (page: string) => Promise<T[]>): Promise<{ all: T[]; complete: boolean }> {
  const all: T[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await read(`per_page=${PAGE}&page=${page}`);
    all.push(...batch);
    if (batch.length < PAGE) return { all, complete: true };
  }
  return { all, complete: false };
}

/**
 * What of a commit's checks counts for a pull request or a branch. A job of GitHub Actions counts where its workflow
 * ran for that branch of that repository. Nothing says so of another app's check or a posted status, so those count
 * while no other open pull request has the commit as its head. What waits for a person's approval, or was left open for
 * a day, is not CI that still runs, and is left out. Null where GitHub did not say, and "forbidden" where
 * the token may not read that.
 */
export async function countedChecks(at: Repository, sha: string, { runs, status }: Pick<CommitReports, "runs" | "status">, judged: JudgedFor): Promise<CountedChecks | "forbidden" | null> {
  try {
    const listed = await everyPage(async (page) => (await asked<{ workflow_runs?: WorkflowRun[] }>(at, `actions/runs?head_sha=${sha}&exclude_pull_requests=true&${page}`)).workflow_runs ?? []);
    if (!listed.complete) return null;
    const own = listed.all.filter((run) => isFor(run, judged, `${at.owner}/${at.repo}`));
    const suites = new Set(own.map((run) => run.check_suite_id));
    const workflows = new Map(own.flatMap((run) => (run.workflow_id ? [[run.check_suite_id, `${run.workflow_id} ${run.event}`] as const] : [])));
    const isActions = (run: CheckRun) => run.app?.slug === ACTIONS;
    const ofOthers = runs.some((run) => !isActions(run)) || (status?.statuses.length ?? 0) > 0;
    const othersCount = ofOthers && !(await headOfAnother(at, sha, "pullRequest" in judged ? judged.pullRequest : null));
    const workflowsRun = own.some((run) => run.status !== "completed" && run.status !== WAITS_FOR_A_PERSON);
    return {
      runs: runs
        .filter((run) => (isActions(run) ? run.check_suite?.id !== undefined && suites.has(run.check_suite.id) : othersCount))
        .filter((run) => run.conclusion !== null || (run.status !== WAITS_FOR_A_PERSON && ((isActions(run) && workflowsRun) || !isGivenUp(run.started_at)))),
      status: othersCount && status ? withoutGivenUp(status) : null,
      workflowsRun,
      workflowOf: (run) => (isActions(run) ? workflows.get(run.check_suite?.id) : undefined),
    };
  } catch (error) {
    return isLasting(error) ? "forbidden" : null;
  }
}

const isGivenUp = (since: string | null | undefined): boolean => Date.now() - Date.parse(since ?? "") > GIVEN_UP_AFTER_MS;

function withoutGivenUp(status: CommitStatus): CommitStatus {
  const statuses = status.statuses.filter(({ state, updated_at }) => state !== "pending" || !isGivenUp(updated_at));
  return { ...status, statuses, total_count: (status.total_count ?? status.statuses.length) - (status.statuses.length - statuses.length) };
}

function isFor({ event, head_branch, head_repository }: WorkflowRun, judged: JudgedFor, home: string): boolean {
  const repository = "pullRequest" in judged ? judged.repository : home;
  if (!repository || !judged.branch || head_branch !== judged.branch) return false;
  if (head_repository?.full_name?.toLowerCase() !== repository.toLowerCase()) return false;
  return "pullRequest" in judged || A_BRANCHS_OWN.has(event ?? "");
}

async function headOfAnother(at: Repository, sha: string, number: number | null): Promise<boolean> {
  const open = await everyPage((page) => asked<{ number: number; head?: { sha?: string } }[]>(at, `pulls?state=open&${page}`));
  return !open.complete || open.all.some((pull) => pull.number !== number && pull.head?.sha === sha);
}

export const areUnfinished = ({ runs, status, workflowsRun }: CountedChecks): boolean =>
  workflowsRun || runs.some((run) => run.conclusion === null) || !!status?.statuses.some(({ state }) => state === "pending");

export interface BranchCi {
  failing: Set<string>;
  /** Whether a check of that name may still report there */
  mayReport: (name: string) => boolean;
}

export const NO_BRANCH: BranchCi = { failing: new Set(), mayReport: () => false };

/** No access, or nothing there: asking again says the same. */
export const isLasting = (error: unknown): boolean => error instanceof GitHubRefused && [401, 403, 404].includes(error.status);

/** What the branch's own checks say of its newest commit, null where GitHub did not say it just now. */
export async function branchCi(at: Repository, branch: string): Promise<BranchCi | null> {
  let sha: string | undefined;
  try {
    sha = (await asked<{ commit?: { sha?: string } }>(at, `branches/${encodeURIComponent(branch)}`)).commit?.sha;
  } catch (error) {
    return isLasting(error) ? NO_BRANCH : null;
  }
  if (!sha) return NO_BRANCH;

  const commit = `${githubApiBase()}/repos/${at.owner}/${at.repo}/commits/${sha}`;
  const [found, posted] = await Promise.all([
    fetchCheckRuns(commit, headersFor(at.token)),
    fetchJson<CommitStatus>(`${commit}/status?per_page=100`, headersFor(at.token)).then(
      (status) => ({ status, refusal: undefined }),
      (refusal: unknown) => ({ status: null, refusal })
    ),
  ]);
  const refusals = [found.refusal, posted.refusal].filter((each) => each !== undefined);
  if (!refusals.every(isLasting)) return null;
  const counted = await countedChecks(at, sha, { runs: found.runs, status: posted.status }, { branch });
  if (!counted || counted === "forbidden") return null;

  const open = new Set<string>();
  const over = new Set<string>();
  const failing = new Set<string>();
  for (const { name, conclusion } of withFailures(standing(counted.runs, counted.workflowOf, new Map()))) {
    (conclusion === null ? open : over).add(name);
    if (BROKEN.has(conclusion ?? "")) failing.add(name);
  }
  for (const { context, state } of counted.status?.statuses ?? []) {
    (state === "pending" ? open : over).add(context);
    if (state === "failure" || state === "error") failing.add(context);
  }
  // A job that waits for others is not there before they are over
  const moreToCome = counted.workflowsRun && !found.refusal;
  return { failing, mayReport: (name) => open.has(name) || (moreToCome && !over.has(name)) };
}
