import { logActivities } from "@/lib/activity";
import { approvalOf, approvalsAbout, approvedAs, isLeftBehind, pullRequestKey, sameNumberKeys } from "@/lib/approval";
import { aboutAny, approvalsOn, type ReadApproval } from "@/lib/approvals";
import { raiseBoardVersion } from "@/lib/board-version";
import { RULE_PATHS, type RuleBoard } from "@/lib/column-rules";
import type { ScopedDb } from "@/lib/db-scope";
import { echo } from "@/lib/echo";
import { rereadOne, waitFor, type Asking } from "@/lib/rule-evidence";
import type { ApiPullRequestApproval, ApprovalAction, ILinkedPR } from "@/types";

export type ApprovalResult =
  | { ok: true; approvals: ApiPullRequestApproval[]; commit?: string; asOfLastSync?: true }
  | { ok: false; status: 404 | 409; error: string; commit?: string };

interface Asked {
  projectId: string;
  taskId: string;
  userId: string;
  url: string;
}

const TASK_PATHS = "taskNumber linkedPRs archivedAt";
type LinkingTask = { _id: unknown; taskNumber: number; linkedPRs?: ILinkedPR[] | null; archivedAt?: Date | null };

const readTask = (db: ScopedDb, { projectId, taskId }: Asked) =>
  db.Task.findOne({ _id: taskId, project: projectId }, TASK_PATHS).lean<LinkingTask>();

const linkIn = (task: LinkingTask | null, url: string) => task?.linkedPRs?.find((link) => link.url === url);

const NOT_LINKED = { ok: false, status: 404, error: "This task has no pull request at that address" } as const;
const ARCHIVED = { ok: false, status: 409, error: "This task is archived. Restore it first." } as const;

/** An approval is about the pull request, so each task that links it says so */
async function recordApproval(db: ScopedDb, asked: Asked, action: ApprovalAction, approved: Parameters<typeof approvedAs>[0]): Promise<void> {
  const tasks = await db.Task.find({ project: asked.projectId, "linkedPRs.url": asked.url }, "_id").lean<{ _id: unknown }[]>();
  await logActivities(
    db,
    tasks.map(({ _id }) => ({ projectId: asked.projectId, taskId: String(_id), userId: asked.userId, action, field: "approval", oldValue: approvedAs(approved), newValue: asked.url }))
  );
}

/** Withdrawn or replaced, an approval must not come back under the address its repository had before */
async function dropLeftBehind(db: ScopedDb, projectId: string, link: ILinkedPR): Promise<void> {
  const [board, sameNumber] = await Promise.all([
    db.Project.findById(projectId, RULE_PATHS).lean<RuleBoard>(),
    db.PullRequestApproval.find({ project: projectId, pullRequest: sameNumberKeys(link.url) }, "pullRequest url").lean<ReadApproval[]>(),
  ]);
  const leftBehind = board ? sameNumber.filter((approval) => isLeftBehind(board, approval, link)) : [];
  if (leftBehind.length > 0) await db.PullRequestApproval.deleteMany({ _id: { $in: leftBehind.map(({ _id }) => _id) } });
}

const DUPLICATE_KEY = 11000;

/** False when somebody has approved it as it stands already: theirs stays */
async function store(db: ScopedDb, { projectId, userId, url }: Asked, commit: string, baseBranch: string | null): Promise<boolean> {
  const about = { project: projectId, pullRequest: pullRequestKey(url) };
  const given = { url, commit, baseBranch, user: userId, approvedAt: new Date() };
  const outOfDate = [{ commit: { $ne: commit } }, ...(baseBranch ? [{ baseBranch: { $nin: [baseBranch, null] } }] : [])];
  const write = () => db.PullRequestApproval.findOneAndUpdate({ ...about, $or: outOfDate }, { $set: given }, { upsert: true });
  for (let again = false; ; again = true) {
    try {
      await write();
      return true;
    } catch (err) {
      if ((err as { code?: number }).code !== DUPLICATE_KEY) throw err;
      if (again || (await db.PullRequestApproval.exists({ ...about, $nor: outOfDate }))) return false;
    }
  }
}

function whyNotKnown(link: ILinkedPR, { limit, unread }: Asking): string {
  const host = link.provider === "gitlab" ? "GitLab" : "GitHub";
  if (limit) return `${host} was asked too often. Try again in ${waitFor(limit)}.`;
  if (unread?.again === "now") return `${host} could not be read. Try again.`;
  if (unread?.passes) return `${host} could not be read. Try again later.`;
  return `${host} could not be read. Check Settings, Integrations.`;
}

type Seen = Asked & { commit: string | null; baseBranch: string | null };

/**
 * `commit` and `baseBranch` are what the person was looking at: approving another commit, or the same one into
 * another branch, is refused, with what it is now. A null `commit` is a screen that had none to show: it is read and answered, and nothing is approved.
 */
export async function giveApproval(db: ScopedDb, asked: Seen): Promise<ApprovalResult> {
  const asking: Asking = { reread: "linked", asker: `person:${asked.userId}`, asked: [], confirmed: [], doubted: new Map(), unread: null };
  const result = await approve(db, asked, asking);
  if (!result.ok && asking.stored) await raiseBoardVersion(db, asked.projectId);
  return result;
}

async function approve(db: ScopedDb, asked: Seen, asking: Asking): Promise<ApprovalResult> {
  const { projectId, url, commit, baseBranch } = asked;
  const before = await readTask(db, asked);
  if (!before || !linkIn(before, url)) return NOT_LINKED;
  if (before.archivedAt) return ARCHIVED;
  await rereadOne(db, projectId, before, url, asking);

  const link = linkIn(await readTask(db, asked), url);
  if (!link) return NOT_LINKED;
  const { headSha } = link;
  const asOfLastSync = asking.confirmed.includes(url) ? {} : ({ asOfLastSync: true } as const);
  if (!headSha) return { ok: false, status: 409, error: whyNotKnown(link, asking) };
  if (commit === null) return { ok: true, approvals: await approvalsOn(db, projectId, [link]), commit: headSha, ...asOfLastSync };
  if (headSha !== commit) {
    return { ok: false, status: 409, error: "New commits since. Nothing was approved.", commit: headSha };
  }
  const into = link.baseBranch ?? null;
  if (into !== baseBranch) {
    const now = into ? echo(into) : "an unknown branch";
    return { ok: false, status: 409, error: `It goes into ${now} now. Nothing was approved.`, commit: headSha };
  }
  if (link.state === "closed") return { ok: false, status: 409, error: "It was closed without merging. Nothing was approved." };

  const standing = await approvalsOn(db, projectId, [link]);
  if (!standing.some(({ outOfDate }) => !outOfDate) && (await store(db, asked, headSha, into))) {
    await dropLeftBehind(db, projectId, link);
    await recordApproval(db, asked, "approval_given", { commit: headSha, baseBranch: into });
  }
  return { ok: true, approvals: await approvalsOn(db, projectId, [link]), ...asOfLastSync };
}

/** `commit` and `at` are those of the approval the person saw: one given since is not theirs to lose unseen */
export async function withdrawApproval(db: ScopedDb, asked: Asked & { commit: string; at: string }): Promise<ApprovalResult> {
  const { projectId, url, commit, at } = asked;
  const task = await readTask(db, asked);
  const link = linkIn(task, url);
  if (!link) return NOT_LINKED;
  if (task?.archivedAt) return ARCHIVED;
  const [board, stored] = await Promise.all([
    db.Project.findById(projectId, RULE_PATHS).lean<RuleBoard>(),
    db.PullRequestApproval.find(aboutAny(projectId, [link])).lean<ReadApproval[]>(),
  ]);
  const shown = board ? approvalOf(board, link, stored) : null;
  if (!board || !shown) return { ok: false, status: 404, error: "There is no approval to withdraw." };
  const { approvedAt } = shown;
  if (shown.commit !== commit || new Date(approvedAt).toISOString() !== at) {
    return { ok: false, status: 409, error: "Somebody approved again. Nothing was withdrawn.", commit: shown.commit };
  }
  const { deletedCount } = await db.PullRequestApproval.deleteOne({ _id: shown._id, commit, approvedAt });
  // Withdrawn or replaced since it was read: the answer is about what stands now
  if (deletedCount === 0) return withdrawApproval(db, asked);
  const replaced = approvalsAbout(board, link, stored).filter((one) => one.commit === commit && one._id !== shown._id);
  await db.PullRequestApproval.deleteMany({ _id: { $in: replaced.map(({ _id }) => _id) }, approvedAt: { $lte: approvedAt } });
  await dropLeftBehind(db, projectId, link);
  await recordApproval(db, asked, "approval_withdrawn", shown);
  return { ok: true, approvals: await approvalsOn(db, projectId, [link]) };
}
