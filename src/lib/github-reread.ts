import crypto from "crypto";
import type { Types } from "mongoose";
import type { ScopedDb } from "./db-scope";
import { GitHubRateLimited, GitHubRefused } from "./github";
import { rereadPullRequest, syncGithubPullRequest, type SyncableProject } from "./github-sync";
import { recordDeliveryResult, type DeliverySubject } from "./github-webhook";
import { stillServed } from "./organisation-jobs";
import { countInWindow } from "./rate-limit";
import { recordTokenRejected } from "./repository-connection";
import { repositoriesOfProvider, sameRepo } from "./repo-match";
import { projectRepositoryUrl, repositoryProvider } from "./repository";
import type { GithubDeliveryResult, GithubWebhook, ILinkedPR } from "@/types";
import type { IGithubReread } from "@/models/githubReread";

/** How long deliveries for one commit are collected before GitHub is asked once for all of them. */
export const JOIN_WINDOW_MS = 3_000;
/** Longer than a reread takes, so only a process that died loses its commit to another one. */
export const REREAD_LEASE_MS = 2 * 60 * 1000;
/** One reread is two to five requests, out of 5,000 an hour that the account's other boards share. */
export const REREADS_PER_HOUR = 300;

const HOUR_MS = 60 * 60 * 1000;
const KEPT_MS = 24 * HOUR_MS;
const MAX_PULLS = 10;
const DUPLICATE_KEY = 11000;

const PROJECT_FIELDS =
  "key formerKeys githubRepo repositoryUrl repositories gitlabRepo gitlabHost githubToken githubConnection githubWebhook columns";

type RereadProject = SyncableProject & { _id: Types.ObjectId; githubWebhook?: GithubWebhook | null; githubConnection?: { rejectedAt?: Date | null } | null };
type Outcome = { result: GithubDeliveryResult; detail?: string };
type Subject = Pick<DeliverySubject, "repository" | "sha" | "mentioned">;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function listedRepository(project: SyncableProject, repository: string): string | undefined {
  const listed = repositoriesOfProvider(project, "github");
  const urls = listed.length > 0 ? listed : [projectRepositoryUrl(project)];
  return urls.find((url) => repositoryProvider({ ...project, repositoryUrl: url }) === "github" && sameRepo(url, repository));
}

async function linksAbout(db: ScopedDb, projectId: Types.ObjectId | string, subject: Subject, numbers: number[]): Promise<ILinkedPR[]> {
  const tasks = await db.Task.find(
    {
      project: projectId,
      linkedPRs: {
        $elemMatch: { provider: { $in: ["github", null] }, $or: [{ headSha: subject.sha }, { number: { $in: numbers } }] },
      },
    },
    "linkedPRs"
  ).lean();
  const byUrl = new Map<string, ILinkedPR>();
  for (const link of tasks.flatMap((task) => task.linkedPRs ?? [])) {
    const about = link.headSha === subject.sha || numbers.includes(link.number);
    const here = (link.provider ?? "github") === "github" && sameRepo(link.url.replace(/\/pull\/\d+\/?$/, ""), subject.repository);
    if (about && here) byUrl.set(link.url, link);
  }
  return [...byUrl.values()];
}

/**
 * Whether the board has anything to do with the repository a delivery names: it lists it, or a task
 * holds the pull request under it, which is how a repository renamed on GitHub looks.
 */
export async function concernsBoard(db: ScopedDb, projectId: string, subject: DeliverySubject): Promise<boolean> {
  const project = await db.Project.findById(projectId, PROJECT_FIELDS).lean<RereadProject>();
  if (!project) return false;
  if (listedRepository(project, subject.repository)) return true;
  return (await linksAbout(db, projectId, subject, [...subject.pulls, ...subject.mentioned])).length > 0;
}

/** Kept in the database rather than in this process, so that another one answers for it too. */
export async function askForReread(db: ScopedDb, projectId: string, subject: DeliverySubject, delivery: string): Promise<void> {
  const ask = () =>
    db.GithubReread.updateOne(
      { project: projectId, repository: subject.repository, sha: subject.sha },
      {
        $inc: { asked: 1 },
        $addToSet: { pulls: { $each: subject.pulls }, mentioned: { $each: subject.mentioned } },
        $set: { delivery, expiresAt: new Date(Date.now() + KEPT_MS) },
      },
      { upsert: true }
    );
  try {
    await ask();
  } catch (err) {
    // Two first deliveries both insert the row; the loser finds it there
    if ((err as { code?: number } | null)?.code !== DUPLICATE_KEY) throw err;
    await ask();
  }
}

/**
 * Asks GitHub once for everything delivered about a commit within the window. Whoever claims the row
 * answers for all of it; a delivery that arrives while GitHub is being asked leaves the row asking,
 * and is answered by one more round.
 */
export async function rereadWhenQuiet(db: ScopedDb, projectId: string, { repository, sha }: Pick<DeliverySubject, "repository" | "sha">): Promise<void> {
  const key = { project: projectId, repository, sha };
  let more = true;
  while (more) {
    await wait(JOIN_WINDOW_MS);
    const leaseId = crypto.randomUUID();
    const now = new Date();
    const row = await db.GithubReread.findOneAndUpdate(
      { ...key, asked: { $gt: 0 }, $or: [{ leaseUntil: null }, { leaseUntil: { $lt: now } }] },
      { $set: { leaseId, leaseUntil: new Date(now.getTime() + REREAD_LEASE_MS) } },
      { returnDocument: "after" }
    ).lean();
    if (!row) return;

    const { result, detail } = await reread(db, row);
    await recordDeliveryResult(db, row.project, row.delivery, result, detail);
    const left = await db.GithubReread.findOneAndUpdate(
      { ...key, leaseId },
      { $inc: { asked: -row.asked }, $set: { leaseId: "", leaseUntil: null } },
      { returnDocument: "after" }
    ).lean();
    more = !!left && left.asked > 0;
  }
}

async function reread(db: ScopedDb, row: IGithubReread): Promise<Outcome> {
  try {
    if (!(await stillServed(db.organisation))) return { result: "failed", detail: "This organisation is suspended." };
    const project = await db.Project.findById(row.project, PROJECT_FIELDS).lean<RereadProject>();
    if (!project) return { result: "failed" };
    if (!project.githubToken) return { result: "no_token" };
    if (project.githubConnection?.rejectedAt) return { result: "token_rejected" };
    if ((project.githubWebhook?.pausedUntil?.getTime() ?? 0) > Date.now()) return { result: "paused" };
    return await askGitHub(db, project, row);
  } catch (err) {
    console.error(`GitHub reread of ${row.sha} failed for project ${row.project}:`, err);
    return { result: "failed" };
  }
}

async function askGitHub(db: ScopedDb, project: RereadProject, row: IGithubReread): Promise<Outcome> {
  const listed = listedRepository(project, row.repository);
  const pulls = row.pulls.slice(-MAX_PULLS);
  let held = 0;
  let ciUnread = false;
  const failures: string[] = [];

  const ask = async (work: () => Promise<boolean>): Promise<Outcome | null> => {
    if ((await countInWindow(`github-webhook:rereads:${project._id}`, HOUR_MS)).count > REREADS_PER_HOUR) return { result: "capped" };
    try {
      if (await work()) held++;
      return null;
    } catch (err) {
      if (err instanceof GitHubRateLimited) {
        await db.Project.updateOne({ _id: project._id }, { $set: { "githubWebhook.pausedUntil": err.until } }, { timestamps: false });
        return { result: "paused" };
      }
      if (!(err instanceof GitHubRefused)) throw err;
      if (err.status === 401) {
        await recordTokenRejected(db, project._id, "github", project.githubToken ?? "");
        return { result: "token_rejected" };
      }
      failures.push(err.message);
      return null;
    }
  };

  for (const number of listed ? pulls : []) {
    const stop = await ask(async () => {
      const round = await syncGithubPullRequest(db, project, listed!, number);
      if (!round.ok) failures.push(round.error);
      else if (round.missingAccess?.length) ciUnread = true;
      return round.ok && round.prsLinked > 0;
    });
    if (stop) return stop;
  }

  const links = await linksAbout(db, project._id, row, [...row.mentioned, ...(listed ? [] : pulls)]);
  const unread = links.filter((link) => link.state !== "closed" && !(listed && pulls.includes(link.number)));
  for (const link of unread.slice(0, MAX_PULLS)) {
    const stop = await ask(async () => {
      const fresh = await rereadPullRequest(db, project, link);
      if (fresh?.ci === "unknown") ciUnread = true;
      return fresh !== null;
    });
    if (stop) return stop;
  }

  if (failures.length > 0) return { result: "failed", detail: failures[0] };
  if (held === 0) return { result: "no_task" };
  return { result: ciUnread ? "ci_unread" : "stored" };
}
