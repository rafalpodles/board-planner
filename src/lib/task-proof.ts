import type { Types } from "mongoose";
import { sentByWorker } from "@/lib/agent-service";
import { ciVerdict } from "@/lib/ci-verdict";
import type { ScopedDb } from "@/lib/db-scope";
import { prUrlNamesProjectRepo, sameRepo } from "@/lib/repo-match";
import { projectRepositories } from "@/lib/repositories";
import { repositoryUrlCandidates, type RepositoryFields } from "@/lib/repository";
import { cutReports, isRefusal } from "@/lib/review-row";
import { mergeWasRefused } from "@/lib/run-outcome";
import type { ApiCheckReport, ApiPullRequestProof, ApiTaskProof, DeliveredPullRequest, IAgentRun, ILinkedPR, IProject, ProofObjection, PushedCommit } from "@/types";

const MAX_REPORTS = 20;
const MAX_UNREAD = 10;
export const MAX_RUNS_READ = 200;

type Link = Pick<ILinkedPR, "url" | "state"> & Partial<Omit<ILinkedPR, "url" | "state">>;
type RunRecord = Pick<
  IAgentRun,
  "_id" | "worker" | "runId" | "outcome" | "refusedBy" | "startedAt" | "finishedAt" | "endedAt" | "pullRequests" | "pushedCommits" | "stoppedAtMerge"
> & { detail?: string };
type Machine = { name: string; owner: string | null };
export type ProofBoard = { _id: unknown } & RepositoryFields & Partial<Pick<IProject, "githubConnection">>;

interface Records {
  /** Newest first */
  runs: RunRecord[];
  /** Older ones were left unread */
  more: boolean;
  machines: Map<string, Machine>;
  board: ProofBoard | null;
}

/** By the board's clock where it has the time; `finishedAt` is the machine's own. */
const endOf = ({ endedAt, finishedAt }: Pick<IAgentRun, "finishedAt" | "endedAt">) => endedAt ?? finishedAt;

export function lastToEnd<T extends Pick<IAgentRun, "finishedAt" | "endedAt">>(runs: T[]): T | undefined {
  return runs.reduce<T | undefined>((last, run) => (last && endOf(last) >= endOf(run) ? last : run), undefined);
}

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const addressOf = (url: string) => url.toLowerCase().replace(/\/+$/, "");
const sameAddress = (a: string, b: string) => addressOf(a) === addressOf(b);

const senderOf = (run: RunRecord, machines: Map<string, Machine>) => {
  const machine = machines.get(String(run.worker));
  return {
    fromWorker: sentByWorker(run),
    machine: machine?.name ?? null,
    owner: machine?.owner ?? null,
    at: run.finishedAt.toISOString(),
  };
};

const checkRefused = (report: ApiCheckReport) => (report.checks ?? []).some(({ result }) => result === "refused");

const afterLastChange = (run: RunRecord, link: Link) => run.finishedAt.getTime() > new Date(link.updatedAt ?? 0).getTime();

function standingOf(commit: string, run: RunRecord, link: Link | null): ApiCheckReport["standing"] {
  if (!commit || !link?.headSha) return "unknown";
  if (sameText(commit, link.headSha)) return "current";
  // GitHub freezes the head of a merged pull request, so no later commit can be its
  return link.state !== "merged" && afterLastChange(run, link) ? "newer" : "outOfDate";
}

const ORDER = ["current", "newer", "unknown", "outOfDate"];

const repositoryOf = (url: string) => url.replace(/\/(?:-\/)?(?:pull|merge_requests)\/\d+\/*$/i, "");

const numberOf = (url: string) => /(\d+)\/*$/.exec(url)?.[1];

const ofThisBoard = (url: string, board: ProofBoard | null) =>
  board !== null && repositoryUrlCandidates(board).length > 0 && prUrlNamesProjectRepo(url, board);

const isHeadOf = (link: Link | null, commit: string) => !!link?.headSha && sameText(commit, link.headSha);

/** Whether a commit pushed without a pull request may be on this one's branch. Null when the record cannot say. */
function mayCarry(link: Link, { commit, repository }: PushedCommit, board: ProofBoard | null): boolean | null {
  if (isHeadOf(link, commit)) return true;
  if (!repository) return board && projectRepositories(board).length <= 1 ? true : null;
  if (sameRepo(repository, repositoryOf(link.url))) return true;
  return ofThisBoard(link.url, board) ? false : null;
}

function statementsOn(url: string, link: Link | null, run: RunRecord, board: ProofBoard | null) {
  const named = (run.pullRequests ?? []).filter(
    (delivered) => sameAddress(delivered.url, url) || isHeadOf(link, delivered.commit)
  );
  const pushed = (run.pushedCommits ?? []).filter(
    (entry) => link && mayCarry(link, entry, board) && standingOf(entry.commit, run, link) !== "outOfDate"
  );
  return [...named, ...pushed];
}

function reportsOn(url: string, link: Link | null, { runs, machines, board }: Records): ApiCheckReport[] {
  const reports = runs.flatMap((run) =>
    statementsOn(url, link, run, board).map(({ commit, checks }) => ({
      commit: commit || null,
      standing: standingOf(commit, run, link),
      checks: checks ? checks.map(({ name, result }) => ({ name, result })) : null,
      ...(run.outcome === "refused" && !checks?.some(({ result }) => result === "refused") ? { refusedBy: run.refusedBy ?? "" } : {}),
      ...senderOf(run, machines),
    }))
  );
  const rank = (report: ApiCheckReport) => ORDER.indexOf(report.standing) * 2 + (isRefusal(report) ? 0 : 1);
  return reports.sort((a, b) => rank(a) - rank(b));
}

/** A refused run whose record leaves open whether it pushed a commit to this pull request */
function mayHaveMoved(link: Link, run: RunRecord, board: ProofBoard | null): boolean {
  if (run.outcome !== "refused" || !afterLastChange(run, link)) return false;
  if (link.mergedAt && run.startedAt.getTime() >= new Date(link.mergedAt).getTime()) return false;
  if (statementsOn(link.url, link, run, board).length > 0) return true;
  // An empty list is no answer: a refused commit accepted later is pushed with no record of its own
  if (run.pushedCommits?.length) return run.pushedCommits.some((entry) => mayCarry(link, entry, board) === null);
  return !run.pullRequests?.length;
}

function laterRunRefused(link: Link, { runs, board }: Records): boolean {
  const placed = (run: RunRecord) => statementsOn(link.url, link, run, board).some(({ commit }) => commit);
  const run = runs.find((each) => placed(each) || mayHaveMoved(link, each, board));
  return run !== undefined && !placed(run);
}

function againstIt(link: Link, reports: ApiCheckReport[], records: Records): ProofObjection[] {
  const current = reports.filter(({ standing }) => standing === "current");
  const fromGitHub = link.provider !== "gitlab" && !!link.headSha;
  const said = fromGitHub ? ciVerdict(link) : null;
  const found: Record<ProofObjection, boolean> = {
    checkRefused: current.some(checkRefused),
    runRefused: current.some(({ refusedBy }) => refusedBy !== undefined),
    newerCommit: reports.some(({ standing }) => standing === "newer"),
    laterRunRefused: laterRunRefused(link, records),
    fork: fromGitHub && !!link.headRepository && !sameRepo(link.headRepository, repositoryOf(link.url)),
    headRepositoryGone: fromGitHub && !link.headRepository && !!link.ciReadAt,
    nothingRan: said === "nothingRan",
    ciIncomplete: said === "incomplete",
    passNotRecorded: said === "passNotRecorded",
    tooManyRuns: records.more,
  };
  return (Object.keys(found) as ProofObjection[]).filter((objection) => found[objection]);
}

function ciOf(link: Link | null): ApiPullRequestProof["ci"] {
  if (!link?.headSha || link.provider === "gitlab") return null;
  if (link.ciDoubted) return "unknown";
  const ci = link.ci ?? "none";
  return ci === "none" && !link.ciReadAt ? "unknown" : ci;
}

function verdictOn(link: Link | null, ci: ApiPullRequestProof["ci"], against: ProofObjection[]): ApiPullRequestProof["verdict"] {
  if (link?.state === "closed") return null;
  if (against.length > 0) return "notProven";
  if (!link || !ci) return "notProven";
  const said = ciVerdict(link);
  if (said === "passed") return "proven";
  return said === "running" || said === "notReported" ? "waiting" : "notProven";
}

const requiredStillMissing = (link: Link | null, ci: ApiPullRequestProof["ci"]) =>
  link && ci && ciVerdict(link) === "notReported" ? (link.ciLabel ?? null) : null;

function ciPage(link: Link | null, ci: ApiPullRequestProof["ci"]): string | null {
  if (!link || (ci !== "failure" && ci !== "success" && ci !== "running") || requiredStillMissing(link, ci)) return null;
  return (ci === "failure" && link.ciUrl) || `${link.url.replace(/\/+$/, "")}/checks`;
}

function proofOf(link: Link | null, url: string, records: Records): ApiPullRequestProof {
  const ci = ciOf(link);
  const reports = reportsOn(url, link, records);
  const against = link ? againstIt(link, reports, records) : [];
  const waitingFor = requiredStillMissing(link, ci);
  return {
    url,
    state: link?.state ?? null,
    commit: link?.headSha || null,
    verdict: verdictOn(link, ci, against),
    against,
    baseBranch: link?.baseBranch ?? null,
    headRepository: link?.headRepository ?? null,
    ci,
    ciUrl: ciPage(link, ci),
    ...(ci === "failure" && link?.ciLabel ? { failedCheck: link.ciLabel } : {}),
    ...(waitingFor ? { waitingFor } : {}),
    ...cutReports(reports, reports.slice(0, MAX_REPORTS)),
  };
}

/** One task's proof from what the board already holds: its linked pull requests and its run records. */
function proofFrom(links: Link[], records: Records): ApiTaskProof {
  const { runs, machines, board } = records;
  const known = new Set(links.map(({ url }) => addressOf(url)));
  const beforeRename = (link: Link, { url, commit }: DeliveredPullRequest) => isHeadOf(link, commit) && numberOf(link.url) === numberOf(url);
  const onLink = (delivered: DeliveredPullRequest) =>
    known.has(addressOf(delivered.url)) || links.some((link) => beforeRename(link, delivered));
  const elsewhere = runs.map((run) => ({ ...run, pullRequests: run.pullRequests?.filter((delivered) => !onLink(delivered)) }));
  const unread = new Map<string, string>();
  for (const { url } of elsewhere.flatMap((run) => run.pullRequests ?? [])) {
    if (!unread.has(addressOf(url)) && ofThisBoard(url, board)) unread.set(addressOf(url), url);
  }

  const last = lastToEnd(runs);
  const listed = last?.pullRequests?.some((delivered) => onLink(delivered) || unread.has(addressOf(delivered.url)));
  const rejectedAt = board?.githubConnection?.rejectedAt;
  return {
    pullRequests: [
      ...links.map((link) => proofOf(link, link.url, records)),
      ...[...unread.values()].slice(0, MAX_UNREAD).map((url) => proofOf(null, url, { ...records, runs: elsewhere })),
    ],
    ...(unread.size > MAX_UNREAD ? { omitted: unread.size - MAX_UNREAD } : {}),
    expectsReports: runs.length > 0,
    ...(rejectedAt ? { githubRejectedAt: new Date(rejectedAt).toISOString() } : {}),
    lastRunWithoutPullRequest:
      last && !listed
        ? {
            outcome: last.outcome,
            refusedBy: last.refusedBy ?? "",
            mergeRefused: mergeWasRefused({ ...last, detail: last.detail ?? "" }),
            ...senderOf(last, machines),
            at: endOf(last).toISOString(),
          }
        : null,
  };
}

async function machinesOf(db: ScopedDb, runs: RunRecord[]): Promise<Map<string, Machine>> {
  const ids = [...new Set(runs.filter((run) => run.worker).map((run) => String(run.worker)))];
  if (ids.length === 0) return new Map();
  const workers = await db.Worker.find({ _id: { $in: ids } })
    .select("name owner")
    .populate("owner", "username")
    .lean<{ _id: unknown; name: string; owner: { username?: string } | null }[]>();
  return new Map(workers.map(({ _id, name, owner }) => [String(_id), { name, owner: owner?.username ?? null }]));
}

const RUN_FIELDS = "worker runId outcome refusedBy startedAt finishedAt endedAt pullRequests pushedCommits stoppedAtMerge";

// A query for each task, so that one with many runs cannot use up the limit of the others
const runsOf = (db: ScopedDb, projectId: string, task: Types.ObjectId | string) =>
  db.AgentRun.find({ project: projectId, task })
    .select(RUN_FIELDS)
    .sort({ finishedAt: -1 })
    .limit(MAX_RUNS_READ + 1)
    .lean<RunRecord[]>();

/** runsOf() for a list of tasks, each with its own limit, in two queries however long the list is. */
async function runsOfEach(db: ScopedDb, tasks: TaskOnBoard[]): Promise<Map<string, RunRecord[]>> {
  const projects = [...new Set(tasks.map(({ project }) => String(project)))];
  const dated = await db.AgentRun.find({ project: { $in: projects }, task: { $in: tasks.map(({ _id }) => _id) } })
    .select("task")
    .sort({ finishedAt: -1 })
    .lean<{ _id: Types.ObjectId; task: unknown }[]>();
  const newest = new Map<string, Types.ObjectId[]>();
  for (const { _id, task } of dated) {
    const ids = newest.get(String(task)) ?? [];
    if (ids.length <= MAX_RUNS_READ) newest.set(String(task), [...ids, _id]);
  }
  if (newest.size === 0) return new Map();
  const runs = await db.AgentRun.find({ _id: { $in: [...newest.values()].flat() } })
    .select(RUN_FIELDS)
    .lean<RunRecord[]>();
  const byId = new Map(runs.map((run) => [String(run._id), run]));
  return new Map([...newest].map(([task, ids]) => [task, ids.flatMap((id) => byId.get(String(id)) ?? [])]));
}

// Only an older worker's failure says in its text alone that the merge is what was refused
async function addDetailWhereItDecides(db: ScopedDb, newest: RunRecord[]) {
  const unclear = newest.filter((run) => run.outcome === "failed" && run.stoppedAtMerge === undefined);
  if (unclear.length === 0) return;
  const found = await db.AgentRun.find({ _id: { $in: unclear.map(({ _id }) => _id) } })
    .select("detail")
    .lean<Pick<RunRecord, "_id" | "detail">[]>();
  for (const run of unclear) run.detail = found.find(({ _id }) => String(_id) === String(run._id))?.detail;
}

export const PROOF_BOARD_PATHS =
  "repositoryUrl repositories githubRepo gitlabRepo gitlabHost githubConnection.rejectedAt";

type TaskWithLinks = { _id: Types.ObjectId | string; linkedPRs?: Link[] };
type TaskOnBoard = TaskWithLinks & { project: unknown };
type Found = { id: string; links: Link[]; runs: RunRecord[] };

const hasSomethingToShow = ({ links, runs }: Found) => links.length > 0 || runs.length > 0;

async function proofsFrom(db: ScopedDb, shown: Found[], boardOf: (id: string) => ProofBoard | null | Promise<ProofBoard | null>) {
  const [machines, boards] = await Promise.all([
    machinesOf(db, shown.flatMap(({ runs }) => runs)),
    Promise.all(shown.map(({ id }) => boardOf(id))),
    addDetailWhereItDecides(db, shown.flatMap(({ runs }) => lastToEnd(runs.slice(0, MAX_RUNS_READ)) ?? [])),
  ]);
  return new Map(
    shown.map(({ id, links, runs }, at) => [
      id,
      proofFrom(links, { runs: runs.slice(0, MAX_RUNS_READ), more: runs.length > MAX_RUNS_READ, machines, board: boards[at] }),
    ])
  );
}

/**
 * What is proven about each of `tasks`, and for which commit. A task with no pull request and no finished
 * run is absent. The same facts for every reader of the board; a record's free text is not among them.
 */
export async function taskProofs(db: ScopedDb, projectId: string, tasks: TaskWithLinks[]): Promise<Map<string, ApiTaskProof>> {
  const all = await Promise.all(
    tasks.map(async ({ _id, linkedPRs = [] }) => ({ id: String(_id), links: linkedPRs, runs: await runsOf(db, projectId, _id) }))
  );
  const shown = all.filter(hasSomethingToShow);
  if (shown.length === 0) return new Map();
  const board = Promise.resolve(db.Project.findById(projectId).select(PROOF_BOARD_PATHS).lean<ProofBoard | null>());
  return proofsFrom(db, shown, () => board);
}

/** taskProofs() for tasks of several boards, which the caller has read by PROOF_BOARD_PATHS. */
export async function proofsAcrossBoards(
  db: ScopedDb,
  boards: ReadonlyMap<string, ProofBoard>,
  tasks: TaskOnBoard[]
): Promise<Map<string, ApiTaskProof>> {
  if (tasks.length === 0) return new Map();
  const runs = await runsOfEach(db, tasks);
  const projectOf = new Map(tasks.map(({ _id, project }) => [String(_id), String(project)]));
  const shown = tasks
    .map(({ _id, linkedPRs = [] }) => ({ id: String(_id), links: linkedPRs, runs: runs.get(String(_id)) ?? [] }))
    .filter(hasSomethingToShow);
  return proofsFrom(db, shown, (id) => boards.get(projectOf.get(id)!) ?? null);
}
