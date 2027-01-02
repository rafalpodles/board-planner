import type { Types } from "mongoose";
import { sentByWorker } from "@/lib/agent-service";
import type { ScopedDb } from "@/lib/db-scope";
import { prUrlNamesProjectRepo } from "@/lib/repo-match";
import { repositoryUrlCandidates, type RepositoryFields } from "@/lib/repository";
import { mergeWasRefused } from "@/lib/run-outcome";
import type { ApiCheckReport, ApiPullRequestProof, ApiTaskProof, IAgentRun, ILinkedPR } from "@/types";

const MAX_REPORTS = 20;

type Link = Pick<ILinkedPR, "url" | "state"> & Partial<Pick<ILinkedPR, "provider" | "ci" | "ciLabel" | "ciUrl" | "headSha">>;
type RunRecord = Pick<
  IAgentRun,
  "task" | "worker" | "runId" | "outcome" | "refusedBy" | "detail" | "finishedAt" | "pullRequests" | "stoppedAtMerge"
>;
type Machine = { name: string; owner: string | null };

const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const senderOf = (run: RunRecord, machines: Map<string, Machine>) => {
  const machine = machines.get(String(run.worker));
  return {
    fromWorker: sentByWorker(run),
    machine: machine?.name ?? null,
    owner: machine?.owner ?? null,
    at: run.finishedAt.toISOString(),
  };
};

const refused = (report: ApiCheckReport) => (report.checks ?? []).some(({ result }) => result === "refused");

function reportsOn(url: string, head: string | null, newestFirst: RunRecord[], machines: Map<string, Machine>): ApiCheckReport[] {
  const reports = newestFirst.flatMap((run) =>
    (run.pullRequests ?? [])
      .filter((delivered) => sameText(delivered.url, url))
      .map(({ commit, checks }) => ({
        commit: commit || null,
        outOfDate: commit && head ? !sameText(commit, head) : null,
        checks: checks ? checks.map(({ name, result }) => ({ name, result })) : null,
        ...senderOf(run, machines),
      }))
  );
  const age = (report: ApiCheckReport) => (report.outOfDate === false ? 0 : report.outOfDate === null ? 2 : 4);
  const rank = (report: ApiCheckReport) => age(report) + (refused(report) ? 0 : 1);
  return reports.sort((a, b) => rank(a) - rank(b));
}

function verdictOn(state: Link["state"] | null, ci: ApiPullRequestProof["ci"], reports: ApiCheckReport[]): ApiPullRequestProof["verdict"] {
  if (state === "closed") return null;
  if (reports.some((report) => report.outOfDate === false && refused(report))) return "notProven";
  if (ci === "success") return "proven";
  return ci === "running" ? "waiting" : "notProven";
}

function ciPage(link: Link | null, ci: ApiPullRequestProof["ci"]): string | null {
  if (!link || (ci !== "failure" && ci !== "success" && ci !== "running")) return null;
  return (ci === "failure" && link.ciUrl) || `${link.url.replace(/\/+$/, "")}/checks`;
}

function proofOf(link: Link | null, url: string, runs: RunRecord[], machines: Map<string, Machine>): ApiPullRequestProof {
  const commit = link?.headSha || null;
  const ci = commit && link?.provider !== "gitlab" ? (link?.ci ?? "none") : null;
  const reports = reportsOn(url, commit, runs, machines);
  return {
    url,
    state: link?.state ?? null,
    commit,
    verdict: verdictOn(link?.state ?? null, ci, reports),
    ci,
    ciUrl: ciPage(link, ci),
    ...(ci === "failure" && link?.ciLabel ? { failedCheck: link.ciLabel } : {}),
    reports: reports.slice(0, MAX_REPORTS),
    ...(reports.length > MAX_REPORTS ? { omitted: reports.length - MAX_REPORTS } : {}),
  };
}

/** One task's proof from what the board already holds: its linked pull requests, and its run records newest first. */
export function proofFrom(
  links: Link[],
  runs: RunRecord[],
  machines: Map<string, Machine>,
  ofThisBoard: (url: string) => boolean
): ApiTaskProof | undefined {
  if (links.length === 0 && runs.length === 0) return undefined;
  const known = new Set(links.map(({ url }) => url.toLowerCase()));
  const unread = new Map<string, string>();
  for (const { url } of runs.flatMap((run) => run.pullRequests ?? [])) {
    if (!known.has(url.toLowerCase()) && ofThisBoard(url)) unread.set(url.toLowerCase(), url);
  }
  const pullRequests = [
    ...links.map((link) => proofOf(link, link.url, runs, machines)),
    ...[...unread.values()].map((url) => proofOf(null, url, runs, machines)),
  ];

  const last = runs[0];
  const listed = last?.pullRequests?.some(({ url }) => pullRequests.some((proof) => sameText(proof.url, url)));
  return {
    pullRequests,
    lastRunWithoutPullRequest:
      last && !listed
        ? { outcome: last.outcome, refusedBy: last.refusedBy ?? "", mergeRefused: mergeWasRefused(last), ...senderOf(last, machines) }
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

/**
 * What is proven about each of `tasks`, and for which commit. A task with no pull request and no finished
 * run is absent. The same facts for every reader of the board; a record's free text is not among them.
 */
export async function taskProofs(
  db: ScopedDb,
  projectId: string,
  tasks: { _id: Types.ObjectId | string; linkedPRs?: Link[] }[]
): Promise<Map<string, ApiTaskProof>> {
  const proofs = new Map<string, ApiTaskProof>();
  if (tasks.length === 0) return proofs;

  const runs = await db.AgentRun.find({ project: projectId, task: { $in: tasks.map(({ _id }) => _id) } })
    .select("task worker runId outcome refusedBy detail finishedAt pullRequests stoppedAtMerge")
    .sort({ finishedAt: -1 })
    .lean<RunRecord[]>();
  const delivered = runs.some((run) => run.pullRequests?.length);
  const [machines, project] = await Promise.all([
    machinesOf(db, runs),
    delivered
      ? db.Project.findById(projectId)
          .select("repositoryUrl repositories githubRepo gitlabRepo gitlabHost")
          .lean<({ _id: unknown } & RepositoryFields) | null>()
      : null,
  ]);
  const ofThisBoard = (url: string) =>
    project !== null && repositoryUrlCandidates(project).length > 0 && prUrlNamesProjectRepo(url, project);

  for (const task of tasks) {
    const own = runs.filter((run) => String(run.task) === String(task._id));
    const proof = proofFrom(task.linkedPRs ?? [], own, machines, ofThisBoard);
    if (proof) proofs.set(String(task._id), proof);
  }
  return proofs;
}
