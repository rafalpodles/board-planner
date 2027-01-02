import { Types } from "mongoose";
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { logActivities } from "@/lib/activity";
import { isOwnPullRequest } from "@/lib/column-rules";
import { raiseBoardVersion } from "@/lib/board-version";
import { columnFor, columnIdsWithRole } from "@/lib/columns";
import { rereadPullRequest } from "@/lib/github-sync";
import { handoverVerdict } from "@/lib/handover-verdict";
import { openSendBack, stopsSinceDelivery } from "@/lib/last-question";
import { readPullRequestComments } from "@/lib/pull-request-comments";
import { parseRemote } from "@/lib/repo-match";
import { hasSeveralRepositories, projectRepositories } from "@/lib/repositories";
import type { RepositoryFields } from "@/lib/repository";
import {
  ANOTHER_PULL_REQUEST,
  ARCHIVED,
  CHANGE_UNDER_WAY,
  COMMENTS_CHANGED,
  COMMENTS_UNREAD,
  MAX_PICKED_CHARS,
  NOTHING_DELIVERED_HERE,
  NO_AGENT_TO_CORRECT,
  NO_PULL_REQUEST,
  QUESTION_WAITS,
  RUN_UNDER_WAY,
  wasSettled,
} from "@/lib/send-back-words";
import { judgeHold, refuseHold, UNATTENDED, WITH_HOLD, type HoldActor } from "@/lib/task-hold";
import { taskKeyOf } from "@/lib/task-key";
import { answersAsAPerson, NO_WAY_BACK, whyUnanswerable } from "@/lib/task-question-record";
import { taskVerdict } from "@/lib/task-permission";
import { announceStatusChange, CHANGED_MEANWHILE, HANDED_ON, NO_RUN, stillAssignable, taskPopulateFields } from "@/lib/task-service";
import { MAX_ROUNDS } from "@/lib/follow-up";
import { CONTINUE_PULL_REQUEST, CORRECT_CI } from "@/lib/worker-capabilities";
import { claimingMachineIds } from "@/lib/machine-limit";
import { JUDGED_MACHINE_FIELDS } from "@/lib/machine-judgement";
import { liveMachinesFor } from "@/lib/worker-service";
import type { ApiPullRequestComment, ApiPullRequestComments, ApiSendBack, ApiTaskHold, ILinkedPR, IProject, ITask, ITaskSentBack, IUser, PickedComment } from "@/types";

/** Kept on a task; the oldest go first */
export const SENT_BACK_KEPT = 20;

export const SEND_BACK_NEEDS_A_PERSON = "sending work back to an agent needs an interactive session";
export const SENT_BACK_FIELDS = "+sentBack";

export const SEND_BACK_PROJECT_FIELDS = "columns key name repositoryUrl repositories githubRepo gitlabRepo gitlabHost githubToken worker";

interface PullRequest {
  url: string;
  number: number;
  title: string;
  /** Absent where the board has no link to it, only what a run said it delivered */
  link?: ILinkedPR;
}

/** What a board has to be read with to tell where its delivered work would go back to */
export type SendBackBoard = RepositoryFields & Pick<IProject, "columns" | "worker">;
type Sendable = Pick<ITask, "_id" | "status" | "archivedAt" | "agent" | "question" | "decision"> & { linkedPRs?: ILinkedPR[]; execution?: Partial<ITask["execution"]> | null };

const numberOf = (url: string) => Number(/\/pull\/(\d+)\/?$/.exec(url)?.[1] ?? 0);

/** Opened from the repository itself, as far as the board knows: a fork's branch is not the worker's to push to. */
function fromTheRepository(link: ILinkedPR, project: SendBackBoard): boolean {
  const ours = parseRemote(projectRepositories(project)[0]?.url).repo;
  return !link.headRepository || link.headRepository.toLowerCase() === ours.toLowerCase();
}

/**
 * The one pull request a correction would go to: the last one a run delivered while it is open, else the
 * only open one on the task. Null where there is none or it cannot be told which.
 */
async function pullRequestOf(db: ScopedDb, project: SendBackBoard, task: Sendable): Promise<PullRequest | null> {
  return pullRequestAmong(project, task, (await lastDelivered(db, [task])).get(String(task._id)) ?? "");
}

/** By task, the last pull request a run delivered */
async function lastDelivered(db: ScopedDb, tasks: Pick<ITask, "_id">[]): Promise<Map<string, string>> {
  const newest = await db.AgentRun.aggregate<{ _id: Types.ObjectId; url?: string | null }>([
    { $match: { task: { $in: tasks.map(({ _id }) => _id) }, worker: { $ne: null }, held: { $ne: false }, outcome: { $in: ["delivered", "merged"] } } },
    { $sort: { createdAt: -1, _id: -1 } },
    { $group: { _id: "$task", url: { $first: { $arrayElemAt: ["$pullRequests.url", -1] } } } },
  ]);
  return new Map(newest.map(({ _id, url }) => [String(_id), url ?? ""]));
}

function pullRequestAmong(project: SendBackBoard, task: Sendable, delivered: string): PullRequest | null {
  if (hasSeveralRepositories(project)) return null;
  const links = (task.linkedPRs ?? []).filter((link) => (link.provider ?? "github") === "github" && numberOf(link.url) > 0 && isOwnPullRequest(project, link.url));
  const base = project.worker?.policy?.baseBranch;
  const open = links.filter((link) => link.state === "open" && fromTheRepository(link, project) && (!base || !link.baseBranch || link.baseBranch === base));
  const link = open.find(({ url }) => url === delivered) ?? (open.length === 1 ? open[0] : undefined);
  if (link) return { url: link.url, number: link.number, title: link.title, link };
  // A board with no token links nothing, and its worker said where it delivered
  if (links.length > 0 || !numberOf(delivered) || !isOwnPullRequest(project, delivered)) return null;
  return { url: delivered, number: numberOf(delivered), title: "" };
}

function whyNotNow(project: SendBackBoard, task: Sendable): string {
  if (task.archivedAt) return ARCHIVED;
  if (task.execution?.runId) return RUN_UNDER_WAY;
  const role = columnFor(project, task.status)?.role;
  if (role !== "review" && role !== "blocked") return NOTHING_DELIVERED_HERE;
  // One that cannot be answered where the task is now stands in nobody's way
  if (task.question && !whyUnanswerable(task, String(task.question._id))) return QUESTION_WAITS;
  if (task.decision?.state === "accepted") return CHANGE_UNDER_WAY;
  return task.agent ? "" : NO_AGENT_TO_CORRECT;
}

/** Of tasks this reader may edit and move, those whose page offers to send them back. One query however many there are. */
export async function offeredToSendBack(
  db: ScopedDb,
  boards: ReadonlyMap<string, SendBackBoard>,
  tasks: (Sendable & { project: unknown })[]
): Promise<Set<string>> {
  const boardOf = (task: { project: unknown }) => boards.get(String(task.project))!;
  const open = tasks.filter((task) => !whyNotNow(boardOf(task), task));
  if (open.length === 0) return new Set();
  const delivered = await lastDelivered(db, open);
  return new Set(open.map((task) => [String(task._id), task] as const).filter(([id, task]) => pullRequestAmong(boardOf(task), task, delivered.get(id) ?? "")).map(([id]) => id));
}

/** What the task page shows of sending work back, or undefined where there is nothing to say. */
export async function sendBackView(
  db: ScopedDb,
  user: IUser,
  projectId: string,
  task: ITask,
  now = new Date()
): Promise<ApiSendBack | undefined> {
  if (task.archivedAt) return undefined;
  const project = await db.Project.findById(projectId, SEND_BACK_PROJECT_FIELDS).lean<IProject | null>();
  if (!project) return undefined;
  const role = columnFor(project, task.status)?.role;
  if (task.sentBack?.length && (role === "approved" || role === "active")) {
    const open = openSendBack(await stopsSinceDelivery(db, projectId, String(task._id)));
    const sent = open && task.sentBack.find(({ _id }) => String(_id) === open.id);
    return sent ? { canSend: false, ...onPage(task, sent), sent: await toApiSent(db, user, project, task, sent, now) } : undefined;
  }
  if (whyNotNow(project, task)) return undefined;
  const pullRequest = await pullRequestOf(db, project, task);
  if (!pullRequest) return undefined;
  const { url, number, title, link } = pullRequest;
  const canSend = await maySend(db, user, projectId, String(task._id));
  return {
    pullRequest: { url, number, title, ...(link?.headBranch ? { branch: link.headBranch } : {}) },
    canSend,
    ...(canSend && project.githubToken ? { canPick: true as const } : {}),
  };
}

function onPage(task: ITask, { pullRequest: url }: ITaskSentBack): Pick<ApiSendBack, "pullRequest"> {
  const link = task.linkedPRs?.find((each) => each.url === url);
  return { pullRequest: { url, number: numberOf(url), title: link?.title ?? "", ...(link?.headBranch ? { branch: link.headBranch } : {}) } };
}

async function toApiSent(db: ScopedDb, user: IUser, project: IProject, task: ITask, sent: ITaskSentBack, now: Date): Promise<NonNullable<ApiSendBack["sent"]>> {
  const by = await db.User.findById(sent.by).select("username fullName").lean();
  return {
    remarks: sent.remarks,
    ...(sent.comments?.length ? { comments: sent.comments } : {}),
    ...(sent.round ? { round: { number: sent.round.number, of: MAX_ROUNDS, failed: sent.round.failed.map(({ name, url }) => ({ name, url })) } } : {}),
    by: by ? { _id: String(by._id), username: by.username, fullName: by.fullName } : null,
    at: new Date(sent.at).toISOString(),
    ...(task.execution?.runId
      ? {}
      : {
          handover: await handoverVerdict(db, String(project._id), task),
          ...((await onlyOlderWorkers(db, user, project, task, sent, now)) ? { machineNeedsUpdate: true as const } : {}),
        }),
  };
}

/** Said to the assignee alone, of their own machines: whose machine runs what is not a member's business. */
async function onlyOlderWorkers(db: ScopedDb, user: IUser, project: IProject, task: ITask, sent: ITaskSentBack, now: Date): Promise<boolean> {
  const assignee = (task.assignee as { _id?: unknown } | null)?._id ?? task.assignee;
  if (!assignee || String(assignee) !== String(user._id)) return false;
  const [machines, claiming] = await Promise.all([
    db.Worker.find({ owner: user._id }).select(JUDGED_MACHINE_FIELDS).lean(),
    claimingMachineIds(db),
  ]);
  const live = liveMachinesFor(machines as never[], project as never, now, claiming) as { capabilities?: string[] }[];
  return live.length > 0 && !live.some(({ capabilities }) => canCorrect(sent, capabilities ?? []));
}

export const canCorrect = ({ round }: Pick<ITaskSentBack, "round">, capabilities: readonly string[]): boolean =>
  capabilities.includes(CONTINUE_PULL_REQUEST) && (!round || capabilities.includes(CORRECT_CI));

async function maySend(db: ScopedDb, user: IUser, projectId: string, taskId: string): Promise<boolean> {
  if (!answersAsAPerson(user)) return false;
  const verdicts = await Promise.all((["edit", "move"] as const).map((action) => taskVerdict(db, user, projectId, taskId, action)));
  return verdicts.every(({ kind }) => kind === "allowed");
}

type Refused = { ok: false; error: string; status: number; holdConflict?: ApiTaskHold; changed?: string[]; read?: ApiPullRequestComments };
const refuse = (error: string, status = 409): Refused => ({ ok: false, error, status });

/** GitHub's own answer where the board can ask; where it cannot, the worker asks before it starts. */
async function settledMeanwhile(db: ScopedDb, project: IProject, link: ILinkedPR | undefined): Promise<"merged" | "closed" | null> {
  if (!link) return null;
  const now = await rereadPullRequest(db, project as never, link).catch((error) => {
    console.error(`Could not ask GitHub about ${link.url} before sending its work back`, error);
    return null;
  });
  if (!now || now.state === "open") return null;
  await raiseBoardVersion(db, project._id);
  return now.state;
}

export interface Picked {
  id: string;
  version: string;
}

/** What is written on the pull request this task would be corrected on, for the person who would send it back. */
export async function commentsToPick(db: ScopedDb, user: IUser, projectId: string, taskId: string): Promise<({ ok: true } & ApiPullRequestComments) | Refused> {
  await connectDB();
  const [project, task] = await Promise.all([
    db.Project.findById(projectId, SEND_BACK_PROJECT_FIELDS).lean<IProject | null>(),
    db.Task.findOne({ _id: taskId, project: projectId }).select("+question").lean<ITask | null>(),
  ]);
  if (!task || !project) return refuse("Task not found", 404);
  const why = whyNotNow(project, task);
  if (why) return refuse(why);
  const pullRequest = await pullRequestOf(db, project, task);
  if (!pullRequest) return refuse(NO_PULL_REQUEST);
  const read = await readPullRequestComments(db, project, pullRequest.url, String(user._id));
  return read.ok ? read : refuse(COMMENTS_UNREAD[read.why]);
}

const asStored = ({ author, bot, place, resolved, outdated, text, at, url }: ApiPullRequestComment): PickedComment => ({ author, bot, place, resolved, outdated, text, at, url });

/** The picked comments as GitHub has them now, where each still says what the person saw. */
async function stillAsPicked(db: ScopedDb, project: IProject, pullRequest: string, picked: Picked[], actorId: string): Promise<{ ok: true; comments: PickedComment[] } | Refused> {
  if (picked.length === 0) return { ok: true, comments: [] };
  const { ok: answered, ...read } = await readPullRequestComments(db, project, pullRequest, actorId);
  if (!answered || !("comments" in read)) return refuse(COMMENTS_UNREAD["why" in read ? read.why : "answer"]);
  const asSeen = new Set(read.comments.filter(({ tooLong }) => !tooLong).map(({ id, version }) => `${id} ${version}`));
  const changed = picked.filter(({ id, version }) => !asSeen.has(`${id} ${version}`)).map(({ id }) => id);
  const onGitHub = new Set(read.comments.map(({ id }) => id));
  if (read.partial && changed.some((id) => !onGitHub.has(id))) return refuse(COMMENTS_UNREAD.answer);
  if (changed.length > 0) return { ...refuse(COMMENTS_CHANGED), changed, read };
  const ids = new Set(picked.map(({ id }) => id));
  const comments = read.comments.filter(({ id }) => ids.has(id)).map(asStored);
  if (comments.reduce((sum, { text }) => sum + text.length, 0) > MAX_PICKED_CHARS) return refuse(`Picked comments can be at most ${MAX_PICKED_CHARS} characters together`, 400);
  return { ok: true, comments };
}

const inHistory = (remarks: string, picked: number): string => {
  const comments = `${picked} ${picked === 1 ? "comment" : "comments"} from the pull request`;
  if (picked === 0) return remarks;
  return remarks ? `${remarks} (and ${comments})` : comments;
};

/**
 * Remarks on an open pull request and the task's way back to an agent, as one write. The next run
 * corrects that pull request; which one, and that it is open, the worker asks GitHub again.
 */
export async function sendBack(
  db: ScopedDb,
  { projectId, taskId, actorId }: { projectId: string; taskId: string; actorId: string },
  { pullRequest: url, remarks, picked = [] }: { pullRequest: string; remarks: string; picked?: Picked[] },
  { whileAssignedTo = null, holdActor = UNATTENDED }: { whileAssignedTo?: string | null; holdActor?: HoldActor } = {}
): Promise<{ ok: true; task: ITask } | Refused> {
  await connectDB();
  const read = () => db.Task.findOne({ _id: taskId, project: projectId }).select(`+question ${WITH_HOLD}`).lean<ITask | null>();
  const [project, task] = await Promise.all([db.Project.findById(projectId, SEND_BACK_PROJECT_FIELDS).lean<IProject | null>(), read()]);
  if (!task || !project) return refuse("Task not found", 404);
  const why = whyNotNow(project, task);
  if (why) return refuse(why);

  const named = task.linkedPRs?.find((link) => link.url === url);
  if (named && named.state !== "open") return refuse(wasSettled(named.state));
  const pullRequest = await pullRequestOf(db, project, task);
  if (!pullRequest) return refuse(NO_PULL_REQUEST);
  if (pullRequest.url !== url) return refuse(ANOTHER_PULL_REQUEST);
  const settled = await settledMeanwhile(db, project, pullRequest.link);
  if (settled) return refuse(wasSettled(settled));

  const picks = await stillAsPicked(db, project, url, picked, actorId);
  if (!picks.ok) return picks;


  const moved = await putBack(db, project, task, { reason: "remarks", remarks, pullRequest: url, ...(picks.comments.length > 0 ? { comments: picks.comments } : {}) }, { actorId, whileAssignedTo, holdActor });
  if (moved.ok || moved.error) return moved;
  const now = await read();
  if (!now) return refuse("Task not found", 404);
  if (whileAssignedTo && String(now.assignee) !== whileAssignedTo) return refuse(HANDED_ON, 403);
  return refuse(whyNotNow(project, now) || CHANGED_MEANWHILE);
}

/**
 * The entry and the task's way back to the approved column, as one write that holds only while the task is as it
 * was read. An `error` that is empty says it is not.
 */
export async function putBack(
  db: ScopedDb,
  project: IProject,
  task: ITask,
  entry: Pick<ITaskSentBack, "reason" | "remarks" | "pullRequest" | "comments" | "round">,
  { actorId, whileAssignedTo = null, holdActor = UNATTENDED }: { actorId: string; whileAssignedTo?: string | null; holdActor?: HoldActor }
): Promise<{ ok: true; task: ITask } | Refused> {
  const [projectId, taskId] = [String(project._id), String(task._id)];
  const sendsTo = columnIdsWithRole(project, "approved")[0];
  if (!sendsTo) return refuse(NO_WAY_BACK);
  const key = taskKeyOf(project.key, task.taskNumber);
  const hold = judgeHold(task, { status: sendsTo }, holdActor, project);
  if (hold.conflict) return refuseHold(db, hold.conflict, key, holdActor, "moved");
  const assignment = await stillAssignable(db, projectId, hold.assignment);

  const sent: ITaskSentBack = {
    _id: new Types.ObjectId(),
    ...entry,
    by: new Types.ObjectId(actorId),
    at: new Date(),
    afterRun: task.execution?.lastRunId ?? "",
  };
  const moved = await db.Task.findOneAndUpdate(
    {
      _id: taskId,
      project: projectId,
      ...hold.filter,
      status: task.status,
      archivedAt: null,
      agent: task.agent,
      "question._id": task.question?._id ?? null,
      "question.state": task.question?.state ?? null,
      "decision.state": { $ne: "accepted" },
      ...NO_RUN,
      "execution.lastRunId": task.execution?.lastRunId ?? null,
      ...(whileAssignedTo ? { assignee: whileAssignedTo } : {}),
    },
    {
      $set: { status: sendsTo, ...assignment, "execution.attempts": 0 },
      $push: { sentBack: { $each: [sent], $slice: -SENT_BACK_KEPT } },
      ...(hold.ends ? { $unset: { hold: "" } } : {}),
    },
    { returnDocument: "after" }
  ).populate(taskPopulateFields);
  if (!moved) return refuse("");
  await raiseBoardVersion(db, projectId);

  const row = { projectId, taskId, userId: actorId };
  await logActivities(db, [
    {
      ...row,
      action: "sent_back",
      ...(entry.round
        ? { field: entry.reason, oldValue: `${entry.round.number} of ${MAX_ROUNDS}`, newValue: namesOf(entry.round.failed) }
        : { newValue: inHistory(entry.remarks, entry.comments?.length ?? 0) }),
    },
    { ...row, action: "status_changed", field: "status", oldValue: task.status, newValue: sendsTo },
  ]);
  await announceStatusChange(db, { projectId, taskId, oldTask: task, task: moved, actorId, project });
  return { ok: true, task: moved as ITask };
}

const MAX_NAMED = 5;

function namesOf(failed: { name: string }[]): string {
  const more = failed.length - MAX_NAMED;
  return `${failed.slice(0, MAX_NAMED).map(({ name }) => name).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** True as well where it cannot be read. */
export const everSentBack = (db: ScopedDb, taskId: string): Promise<boolean> =>
  db.Task.exists({ _id: taskId, "sentBack.0": { $exists: true } }).then(Boolean, () => true);

/** The tasks a machine may not be offered: its worker would start from base and replace the pull request's commits, or not know what to correct. */
export async function tasksToContinue(db: ScopedDb, projectId: string, capabilities: readonly string[]): Promise<Types.ObjectId[]> {
  if (capabilities.includes(CONTINUE_PULL_REQUEST) && capabilities.includes(CORRECT_CI)) return [];
  const project = await db.Project.findById(projectId, "columns").lean();
  const waiting = await db.Task.find(
    { project: projectId, status: { $in: columnIdsWithRole(project, "approved") }, archivedAt: null, "sentBack.0": { $exists: true } },
    "_id"
  ).lean();
  const open = await Promise.all(waiting.map(async ({ _id }) => openSendBack(await stopsSinceDelivery(db, projectId, String(_id)))));
  return waiting.filter((_, index) => open[index] && !canCorrect(open[index]!, capabilities)).map(({ _id }) => _id);
}
