import type { Types } from "mongoose";
import { sentByWorker } from "@/lib/agent-service";
import type { ScopedDb } from "@/lib/db-scope";
import { prUrlNamesProjectRepo } from "@/lib/repo-match";
import { repositoryUrlCandidates, type RepositoryFields } from "@/lib/repository";
import { mergeWasRefused } from "@/lib/run-outcome";
import { projectRunsWorkers } from "@/lib/worker-gate";
import type { ApiCheckReport, ApiPullRequestProof, ApiTaskProof, IAgentRun, ILinkedPR, IProject, ProofObjection } from "@/types";

const MAX_REPORTS = 20;
const MAX_UNREAD = 10;
export const MAX_RUNS_READ = 200;

type Link = Pick<ILinkedPR, "url" | "state"> & Partial<Omit<ILinkedPR, "url" | "state">>;
type RunRecord = Pick<
  IAgentRun,
  "_id" | "worker" | "runId" | "outcome" | "refusedBy" | "startedAt" | "finishedAt" | "pullRequests" | "stoppedAtMerge"
> & { detail?: string };
type Machine = { name: string; owner: string | null };
type Board = { _id: unknown } & RepositoryFields & Partial<Pick<IProject, "worker" | "githubConnection">>;

interface Records {
  /** Newest first */
  runs: RunRecord[];
  /** Older ones were left unread */
  more: boolean;
  machines: Map<string, Machine>;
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
const isRefusal = (report: ApiCheckReport) => report.refusedBy !== undefined || checkRefused(report);

const afterLastChange = (run: RunRecord, link: Link) => run.finishedAt.getTime() > new Date(link.updatedAt ?? 0).getTime();

function standingOf(commit: string, run: RunRecord, link: Link | null): ApiCheckReport["standing"] {
  if (!commit || !link?.headSha) return "unknown";
  if (sameText(commit, link.headSha)) return "current";
  // GitHub freezes the head of a merged pull request, so no later commit can be its
  return link.state !== "merged" && afterLastChange(run, link) ? "newer" : "outOfDate";
}

const ORDER = ["current", "newer", "unknown", "outOfDate"];

function reportsOn(url: string, link: Link | null, { runs, machines }: Records): ApiCheckReport[] {
  const reports = runs.flatMap((run) =>
    (run.pullRequests ?? [])
      .filter((delivered) => sameAddress(delivered.url, url))
      .map(({ commit, checks }) => ({
        commit: commit || null,
        standing: standingOf(commit, run, link),
        checks: checks ? checks.map(({ name, result }) => ({ name, result })) : null,
        ...(run.outcome === "refused" && !checks?.length ? { refusedBy: run.refusedBy ?? "" } : {}),
        ...senderOf(run, machines),
      }))
  );
  const rank = (report: ApiCheckReport) => ORDER.indexOf(report.standing) * 2 + (isRefusal(report) ? 0 : 1);
  return reports.sort((a, b) => rank(a) - rank(b));
}

/** A refused run may have pushed a commit to this pull request, and a record that names none cannot say. */
function laterRunRefused(link: Link, runs: RunRecord[]): boolean {
  const about = (run: RunRecord) => (run.pullRequests ?? []).filter(({ url }) => sameAddress(url, link.url));
  const run = runs.find((each) => about(each).length > 0 || (each.outcome === "refused" && !each.pullRequests?.length));
  if (run?.outcome !== "refused" || about(run).some(({ commit }) => commit) || !afterLastChange(run, link)) return false;
  return !link.mergedAt || run.startedAt.getTime() < new Date(link.mergedAt).getTime();
}

const repositoryIn = (url: string) => /^https?:\/\/[^/]+\/(.+?)\/pull\/\d+\/*$/i.exec(url)?.[1] ?? "";

function againstIt(link: Link, reports: ApiCheckReport[], { runs, more }: Records): ProofObjection[] {
  const current = reports.filter(({ standing }) => standing === "current");
  const fromGitHub = link.provider !== "gitlab" && !!link.headSha;
  const green = fromGitHub && link.ci === "success" && link.ciPassed !== true;
  const found: Record<ProofObjection, boolean> = {
    checkRefused: current.some(checkRefused),
    runRefused: current.some(({ refusedBy }) => refusedBy !== undefined),
    newerCommit: reports.some(({ standing }) => standing === "newer"),
    laterRunRefused: laterRunRefused(link, runs),
    fork: fromGitHub && !!link.headRepository && !sameText(link.headRepository, repositoryIn(link.url)),
    headRepositoryGone: fromGitHub && !link.headRepository && !!link.ciReadAt,
    nothingRan: green && !!link.ciReadAt && !link.ciLabel,
    ciIncomplete: green && !(link.ciReadAt && !link.ciLabel),
    tooManyRuns: more,
  };
  return (Object.keys(found) as ProofObjection[]).filter((objection) => found[objection]);
}

function ciOf(link: Link | null): ApiPullRequestProof["ci"] {
  if (!link?.headSha || link.provider === "gitlab") return null;
  const ci = link.ci ?? "none";
  return ci === "none" && !link.ciReadAt ? "unknown" : ci;
}

function verdictOn(link: Link | null, ci: ApiPullRequestProof["ci"], against: ProofObjection[]): ApiPullRequestProof["verdict"] {
  if (link?.state === "closed") return null;
  if (against.length > 0) return "notProven";
  if (ci === "success") return "proven";
  return ci === "running" ? "waiting" : "notProven";
}

function ciPage(link: Link | null, ci: ApiPullRequestProof["ci"]): string | null {
  if (!link || (ci !== "failure" && ci !== "success" && ci !== "running")) return null;
  return (ci === "failure" && link.ciUrl) || `${link.url.replace(/\/+$/, "")}/checks`;
}

function proofOf(link: Link | null, url: string, records: Records): ApiPullRequestProof {
  const ci = ciOf(link);
  const reports = reportsOn(url, link, records);
  const against = link ? againstIt(link, reports, records) : [];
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
    reports: reports.slice(0, MAX_REPORTS),
    ...(reports.length > MAX_REPORTS ? { omitted: reports.length - MAX_REPORTS } : {}),
  };
}

const ofThisBoard = (url: string, board: Board | null) =>
  board !== null && repositoryUrlCandidates(board).length > 0 && prUrlNamesProjectRepo(url, board);

/** One task's proof from what the board already holds: its linked pull requests and its run records. */
function proofFrom(links: Link[], records: Records, board: Board | null): ApiTaskProof {
  const { runs, machines } = records;
  const known = new Set(links.map(({ url }) => addressOf(url)));
  const unread = new Map<string, string>();
  for (const { url } of runs.flatMap((run) => run.pullRequests ?? [])) {
    if (!known.has(addressOf(url)) && !unread.has(addressOf(url)) && ofThisBoard(url, board)) unread.set(addressOf(url), url);
  }

  const last = runs[0];
  const listed = last?.pullRequests?.some(({ url }) => known.has(addressOf(url)) || unread.has(addressOf(url)));
  const rejectedAt = board?.githubConnection?.rejectedAt;
  return {
    pullRequests: [
      ...links.map((link) => proofOf(link, link.url, records)),
      ...[...unread.values()].slice(0, MAX_UNREAD).map((url) => proofOf(null, url, records)),
    ],
    ...(unread.size > MAX_UNREAD ? { omitted: unread.size - MAX_UNREAD } : {}),
    expectsReports: runs.length > 0 || projectRunsWorkers(board?.worker),
    ...(rejectedAt ? { githubRejectedAt: new Date(rejectedAt).toISOString() } : {}),
    lastRunWithoutPullRequest:
      last && !listed
        ? {
            outcome: last.outcome,
            refusedBy: last.refusedBy ?? "",
            mergeRefused: mergeWasRefused({ ...last, detail: last.detail ?? "" }),
            ...senderOf(last, machines),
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

// A query for each task, so that one with many runs cannot use up the limit of the others
const runsOf = (db: ScopedDb, projectId: string, task: Types.ObjectId | string) =>
  db.AgentRun.find({ project: projectId, task })
    .select("worker runId outcome refusedBy startedAt finishedAt pullRequests stoppedAtMerge")
    .sort({ finishedAt: -1 })
    .limit(MAX_RUNS_READ + 1)
    .lean<RunRecord[]>();

// Only an older worker's failure says in its text alone that the merge is what was refused
async function addDetailWhereItDecides(db: ScopedDb, newest: RunRecord[]) {
  const unclear = newest.filter((run) => run.outcome === "failed" && run.stoppedAtMerge === undefined);
  if (unclear.length === 0) return;
  const found = await db.AgentRun.find({ _id: { $in: unclear.map(({ _id }) => _id) } })
    .select("detail")
    .lean<Pick<RunRecord, "_id" | "detail">[]>();
  for (const run of unclear) run.detail = found.find(({ _id }) => String(_id) === String(run._id))?.detail;
}

/**
 * What is proven about each of `tasks`, and for which commit. A task with no pull request and no finished
 * run is absent. The same facts for every reader of the board; a record's free text is not among them.
 */
export async function taskProofs(
  db: ScopedDb,
  projectId: string,
  tasks: { _id: Types.ObjectId | string; linkedPRs?: Link[] }[]
): Promise<Map<string, ApiTaskProof>> {
  const all = await Promise.all(
    tasks.map(async ({ _id, linkedPRs = [] }) => ({ id: String(_id), links: linkedPRs, runs: await runsOf(db, projectId, _id) }))
  );
  const shown = all.filter(({ links, runs }) => links.length > 0 || runs.length > 0);
  if (shown.length === 0) return new Map();

  const [machines, board] = await Promise.all([
    machinesOf(db, shown.flatMap(({ runs }) => runs)),
    db.Project.findById(projectId)
      .select(
        "repositoryUrl repositories githubRepo gitlabRepo gitlabHost worker.enabled worker.lockedByInstance githubConnection.rejectedAt"
      )
      .lean<Board | null>(),
    addDetailWhereItDecides(db, shown.flatMap(({ runs }) => runs.slice(0, 1))),
  ]);
  return new Map(
    shown.map(({ id, links, runs }) => [
      id,
      proofFrom(links, { runs: runs.slice(0, MAX_RUNS_READ), more: runs.length > MAX_RUNS_READ, machines }, board),
    ])
  );
}
