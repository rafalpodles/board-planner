import type { FailedOnCommit } from "./api.js";
import { deliveryEnv, pullRequestRepository, type PullRequestState, repoArgs } from "./delivery.js";
import { type CommandResult, type Runner } from "./exec.js";
import { scrub } from "./scrub.js";
import { requireToolPath } from "./tool-path.js";
import type { FailedCheck } from "./types.js";

const TIMEOUT_MS = 60_000;
/** Of a log, read from its end: enough to find the failing step in */
const LOG_READ_CHARS = 400_000;

export interface PullRequestCi {
  state: PullRequestState;
  head: string;
  /** The workflow runs of the head that count: those that ran for the pull request's own branch */
  runs: number[];
  /** None of those waits or runs. The board knows of other checks. */
  finished: boolean;
}

/** What is behind the checks that count as the failure. */
export interface Causes {
  /** Something the change can be asked to correct */
  real: FailedOnCommit[];
  /** Cancelled, or given no machine: says nothing of the change */
  cut: FailedOnCommit[];
  /** Fails on the base branch too, or only waited for jobs that do */
  onBase: FailedOnCommit[];
  /** The workflow runs of those cut, and whether each ran once only */
  runs: { id: number; once: boolean }[];
}

export interface GithubCi {
  /** Null where GitHub did not answer, and "no access" where it will not. */
  look(cwd: string, prUrl: string): Promise<PullRequestCi | "no access" | null>;
  /** Null where GitHub did not answer. */
  causes(cwd: string, prUrl: string, now: Pick<PullRequestCi, "head" | "runs">, failed: FailedOnCommit[]): Promise<Causes | null>;
  /** Why GitHub did not run it again, or empty. */
  rerun(cwd: string, prUrl: string, run: number): Promise<string>;
  /** The end of a job's log, or null where it could not be read. */
  log(cwd: string, prUrl: string, check: FailedCheck): Promise<string | null>;
}

interface Job {
  id: number;
  run: number;
  attempt: number;
  head: string;
  failed: boolean;
  cut: boolean;
  startedAt: number;
  completedAt: number;
}

const FAILED = new Set(["failure", "timed_out", "cancelled", "startup_failure", "action_required"]);
const PAGE = 100;
const MAX_PAGES = 10;

const recordOf = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});
const listOf = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map(recordOf) : []);

const isSame = (a: unknown, b: unknown): boolean => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

function jobOf(raw: Record<string, unknown>): Job | null {
  const { id, run_id: run, run_attempt: attempt, head_sha: head, conclusion, runner_id: runner, steps } = raw;
  if (![id, run].every(Number.isSafeInteger) || typeof head !== "string") return null;
  const failed = typeof conclusion === "string" && FAILED.has(conclusion);
  const gotNoMachine = !runner && listOf(steps).length === 0;
  return {
    id: id as number,
    run: run as number,
    attempt: Number(attempt) || 1,
    head,
    failed,
    cut: failed && (conclusion === "cancelled" || gotNoMachine),
    startedAt: Date.parse(String(raw.started_at)),
    completedAt: Date.parse(String(raw.completed_at)),
  };
}

export function createGithubCi(runner: Runner, ghPath: string, githubToken?: string): GithubCi {
  const gh = (cwd: string, args: string[], over: { lastStdoutChars?: number } = {}): Promise<CommandResult> =>
    runner.run(requireToolPath("gh", ghPath), args, { cwd, timeoutMs: TIMEOUT_MS, env: deliveryEnv(ghPath, githubToken), ...over });

  /** A number is GitHub's own refusal, which asking again does not change. */
  async function answerTo(cwd: string, prUrl: string, path: string): Promise<Record<string, unknown> | number | null> {
    const at = pullRequestRepository(prUrl);
    if (!at) return null;
    const result = await gh(cwd, ["api", "--hostname", at.host, `repos/${at.owner}/${at.repo}/${path}`]);
    if (result.code !== 0) return /rate limit/i.test(result.stderr) ? null : Number(/\(HTTP (40[134])\)/.exec(result.stderr)?.[1]) || null;
    try {
      return recordOf(JSON.parse(result.stdout));
    } catch {
      return null;
    }
  }

  async function api(cwd: string, prUrl: string, path: string): Promise<Record<string, unknown> | null> {
    const answer = await answerTo(cwd, prUrl, path);
    return typeof answer === "number" ? null : answer;
  }

  async function workflowRuns(cwd: string, prUrl: string, head: string): Promise<Record<string, unknown>[] | number | null> {
    const all: Record<string, unknown>[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const answer = await answerTo(cwd, prUrl, `actions/runs?head_sha=${encodeURIComponent(head)}&exclude_pull_requests=true&per_page=${PAGE}&page=${page}`);
      if (!answer || typeof answer === "number") return answer;
      const batch = listOf(answer.workflow_runs);
      all.push(...batch);
      if (batch.length < PAGE) return all;
    }
    return null;
  }

  return {
    async look(cwd, prUrl) {
      const number = /\/pull\/(\d+)\/?$/.exec(prUrl)?.[1];
      const pull = number ? await answerTo(cwd, prUrl, `pulls/${number}`) : null;
      if (typeof pull === "number") return "no access";
      if (!pull) return null;
      const { sha: head, ref, repo } = recordOf(pull.head);
      const state = pull.merged === true ? "merged" : pull.state;
      if (typeof head !== "string" || (state !== "open" && state !== "merged" && state !== "closed")) return null;
      if (state !== "open") return { state, head, runs: [], finished: false };
      const workflows = await workflowRuns(cwd, prUrl, head);
      if (typeof workflows === "number") return "no access";
      if (!workflows) return null;
      const own = workflows.filter((run) => run.head_branch === ref && isSame(recordOf(run.head_repository).full_name, recordOf(repo).full_name));
      return { state, head, runs: own.map(({ id }) => Number(id)), finished: own.every(({ status }) => status === "completed" || status === "waiting") };
    },

    async causes(cwd, prUrl, { head, runs }, failed) {
      const found: Causes = { real: [], cut: [], onBase: [], runs: [] };
      const add = (to: FailedOnCommit[], check: FailedOnCommit) => void (to.includes(check) || to.push(check));
      const ofRun = new Map<number, Job[]>();
      for (const check of failed.filter(({ blocks }) => blocks)) {
        if (check.onBase) {
          add(found.onBase, check);
          continue;
        }
        const raw = check.job ? await answerTo(cwd, prUrl, `actions/jobs/${check.job}`) : 404;
        if (typeof raw === "number") {
          add(check.cancelled ? found.cut : found.real, check);
          continue;
        }
        const own = raw && jobOf(raw);
        if (!own || own.head !== head || !runs.includes(own.run)) return null;
        if (!ofRun.has(own.run)) {
          const jobs = await api(cwd, prUrl, `actions/runs/${own.run}/jobs?per_page=100`);
          if (!jobs) return null;
          ofRun.set(own.run, listOf(jobs.jobs).map(jobOf).filter((job) => job !== null));
        }
        // A job that only waits for others fails because of them, and comes after all of them
        const others = ofRun.get(own.run)!.filter((job) => job.id !== own.id);
        const before = others.filter((job) => job.failed && job.completedAt <= own.startedAt);
        const waited = !others.some((job) => job.startedAt < own.startedAt && job.completedAt > own.startedAt);
        const reported = (job: Job) => failed.find((each) => each.job === job.id);
        const ofTheChange = before.filter((job) => !reported(job)?.onBase);
        if (!own.cut && waited && before.length > 0 && ofTheChange.length === 0) {
          for (const job of before) add(found.onBase, reported(job)!);
          continue;
        }
        const real = ofTheChange.filter((job) => !job.cut && reported(job));
        const cut = own.cut ? [own] : waited && ofTheChange.length > 0 && ofTheChange.every((job) => job.cut) ? ofTheChange : [];
        for (const job of cut) {
          add(found.cut, reported(job) ?? check);
          const known = found.runs.find(({ id }) => id === job.run);
          if (!known) found.runs.push({ id: job.run, once: job.attempt === 1 });
        }
        if (cut.length > 0) continue;
        for (const job of real) add(found.real, reported(job)!);
        add(found.real, check);
      }
      return found;
    },

    async rerun(cwd, prUrl, run) {
      const result = await gh(cwd, ["run", "rerun", String(run), "--failed", ...repoArgs(prUrl)]);
      if (result.code === 0) return "";
      return scrub(`${result.stderr}\n${result.stdout}`).trim().split("\n")[0].slice(0, 300) || "no reason given";
    },

    async log(cwd, prUrl, { job }) {
      const at = pullRequestRepository(prUrl);
      if (!at || !job) return null;
      const result = await gh(cwd, ["api", "--hostname", at.host, `repos/${at.owner}/${at.repo}/actions/jobs/${job}/logs`], { lastStdoutChars: LOG_READ_CHARS });
      return result.code === 0 && result.stdout.trim() ? result.stdout : null;
    },
  };
}
