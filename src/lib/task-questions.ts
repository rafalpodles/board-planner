import { Types } from "mongoose";
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { logActivities, logActivity } from "@/lib/activity";
import { raiseBoardVersion } from "@/lib/board-version";
import { columnIdsWithRole, getProjectColumns } from "@/lib/columns";
import { escalationColumnId } from "@/lib/escalation";
import { assigneeIdOf, collectRecipients, createNotifications } from "@/lib/in-app-notifications";
import { pillToneForRole } from "@/lib/email-template";
import { judgeHold, liveHold, refuseHold, UNATTENDED, WITH_HOLD, type HoldActor } from "@/lib/task-hold";
import { taskKeyOf } from "@/lib/task-key";
import {
  announceStatusChange,
  CHANGED_MEANWHILE,
  FREE_QUESTIONS,
  HANDED_ON,
  logAssigneeMove,
  NO_RUN,
  stillAssignable,
  taskPopulateFields,
  UNSET_RUN,
} from "@/lib/task-service";
import {
  AGENT_DOES_NOT_PLAN,
  EDITED_SINCE_SHOWN,
  excerptOf,
  MOVED_SINCE,
  NO_AGENT_TO_CARRY_IT_OUT,
  NO_WAY_BACK,
  planExcerpt,
  refusalFor,
  shelved,
  whyUnanswerable,
} from "@/lib/task-question-record";
import { agentPlans, planBasis } from "@/lib/task-plan";
import type { ApiTaskHold, IProject, ITask, ITaskQuestion, PlanVerdict, TaskQuestionKind } from "@/types";

/** Answered questions kept on a task once newer ones take their place. */
export const EARLIER_QUESTIONS_KEPT = 20;

export const NOT_HELD_BY_THE_RUN = "That run no longer holds the task.";
export const NO_COLUMN_TO_ASK_IN = "The board has no review column to leave a question in.";
export const PLAN_NEEDS_A_VERDICT = "This is a plan: approve it or reject it.";
export const QUESTION_TAKES_NO_VERDICT = "This is a question: answer it, there is nothing to approve.";

export interface AskedQuestion {
  kind: TaskQuestionKind;
  text: string;
  reason: string;
  options: string[];
  recommended: string;
  step: string;
  stepName: string;
  stepIndex: number | null;
  workKept: boolean;
  /** A plan's: the fingerprint of the task text its run was handed */
  basis?: string;
}

export interface GivenAnswer {
  option: string;
  text: string;
  /** A plan's: `basis` is the task text the person had in front of them */
  verdict?: PlanVerdict;
  basis?: string;
}

type Refused = { ok: false; error: string; status: number; holdConflict?: ApiTaskHold };

/**
 * A run ends with a question: the record, the move to review and the end of the run in one write, pinned
 * to the run that asks. Asked again by the same run it answers the same, because the worker's outbox
 * repeats what it never saw acknowledged.
 */
export async function askQuestion(
  db: ScopedDb,
  { taskId, runId, workerId, actorId }: { taskId: string; runId: string; workerId: string; actorId: string },
  { step, stepName, stepIndex, workKept, ...asked }: AskedQuestion
): Promise<{ ok: true } | Refused> {
  await connectDB();
  const task = await db.Task.findOne({
    _id: taskId,
    $or: [
      { "execution.workerId": workerId, "execution.lastRunId": runId },
      // Kept already, and answered and claimed again before the worker heard so
      { "question.askedBy.workerId": workerId, "question.askedBy.runId": runId },
      { earlierQuestions: { $elemMatch: { "askedBy.workerId": workerId, "askedBy.runId": runId } } },
    ],
  })
    .select(`+question +earlierQuestions ${WITH_HOLD}`)
    .lean<ITask | null>();
  if (!task) return { ok: false, error: NOT_HELD_BY_THE_RUN, status: 412 };
  const kept = [task.question, ...(task.earlierQuestions ?? [])];
  if (kept.some((question) => question?.askedBy.runId === runId)) return { ok: true };
  if (task.execution.runId !== runId) return { ok: false, error: NOT_HELD_BY_THE_RUN, status: 412 };

  const projectId = String(task.project);
  const project = await db.Project.findById(projectId, "columns key name").lean();
  const askedIn = escalationColumnId(getProjectColumns(project));
  if (!askedIn) return { ok: false, error: NO_COLUMN_TO_ASK_IN, status: 422 };
  const hold = judgeHold(task, { status: askedIn }, UNATTENDED, project);
  if (hold.conflict) return refuseHold(db, hold.conflict, taskKeyOf(project?.key, task.taskNumber), UNATTENDED, "moved");

  const question: ITaskQuestion = {
    _id: new Types.ObjectId(),
    ...asked,
    askedBy: { kind: "worker", workerId, runId, step, stepName, stepIndex, workKept },
    state: "open",
    askedIn,
    returnTo: task.execution.statusBefore ?? "",
    askedAt: new Date(),
  };
  const free = (task.execution.questions ?? 0) < FREE_QUESTIONS && task.execution.attempts > 0;
  const moved = await db.Task.findOneAndUpdate(
    { _id: taskId, project: projectId, ...hold.filter, status: task.status, "execution.workerId": workerId, "execution.runId": runId },
    {
      $set: { status: askedIn, question },
      $unset: { ...UNSET_RUN, ...(hold.ends ? { hold: "" } : {}) },
      $inc: { "execution.questions": 1, ...(free ? { "execution.attempts": -1 } : {}) },
      ...(task.question && (task.question.state === "answered" || task.question.askedBy.kind === "session")
        ? { $push: { earlierQuestions: { $each: [shelved(task.question)], $slice: -EARLIER_QUESTIONS_KEPT } } }
        : {}),
    },
    { returnDocument: "after" }
  );
  // 409, which a worker asks again after: the run may still hold the task, in a column it was moved to
  if (!moved) return { ok: false, error: "The task changed while its run was asking.", status: 409 };

  await logActivity(db, projectId, taskId, actorId, "status_changed", "status", task.status, askedIn);
  await raiseBoardVersion(db, projectId);
  await announceStatusChange(db, { projectId, taskId, oldTask: task, task: moved, actorId, project, tellFollowers: false, forAPerson: question.kind === "plan" });
  announceQuestion(db, { task: moved as ITask, question, actorId, project });
  return { ok: true };
}

/** An agent session that took the task moved it, and who has it says more than that it moved */
async function refuseAnswer(db: ScopedDb, task: ITask, why: string, taskKey: string, holdActor: HoldActor): Promise<Refused> {
  const hold = why === MOVED_SINCE ? liveHold(task) : null;
  return hold
    ? refuseHold(db, hold, taskKey, holdActor, "answered")
    : { ok: false, error: refusalFor(task.question, why), status: 409 };
}

export function announceQuestion(
  db: ScopedDb,
  { task, question, actorId, project }: { task: ITask; question: ITaskQuestion; actorId?: string; project: IProject | null }
) {
  const taskKey = taskKeyOf(project?.key, task.taskNumber);
  const column = getProjectColumns(project).find((c) => c.id === question.askedIn);
  const plan = question.kind === "plan";
  const excerpt = plan ? planExcerpt(question.text) : excerptOf(question.text);
  createNotifications(db, {
    type: "agent_asks",
    taskId: String(task._id),
    projectId: String(task.project),
    actorId,
    title: plan ? `Plan to approve on ${taskKey}` : `An agent needs an answer on ${taskKey}`,
    digestTitle: plan ? "Plan to approve" : "An agent needs an answer",
    body: excerpt,
    recipientIds: collectRecipients(task),
    email: {
      kicker: plan ? "Plan to approve" : "An agent asks",
      taskKey,
      taskTitle: task.title,
      taskPills: [{ label: column?.label ?? question.askedIn, tone: pillToneForRole(column?.role) }],
      taskMeta: [project?.name, !plan && question.askedBy.stepName && `asked during ${question.askedBy.stepName}`].filter(Boolean).join(" · "),
      quote: { who: "The agent", text: excerpt },
      projectRef: project?.key,
      taskNumber: task.taskNumber,
      assigneeId: assigneeIdOf(task),
    },
  });
}

/** Nothing else tells the people on the task: a rejected plan leaves it where it was */
async function announceRejection(
  db: ScopedDb,
  { task, reason, actorId, project }: { task: ITask; reason: string; actorId: string; project: Pick<IProject, "key" | "name" | "columns"> | null }
) {
  const taskKey = taskKeyOf(project?.key, task.taskNumber);
  const column = getProjectColumns(project).find((c) => c.id === task.status);
  const person = await db.User.findById(actorId).select("username fullName").lean();
  const who = person?.fullName?.trim() || person?.username || "Somebody";
  const body = excerptOf(reason);
  await createNotifications(db, {
    type: "agent_asks",
    taskId: String(task._id),
    projectId: String(task.project),
    actorId,
    title: `${who} rejected the plan for ${taskKey}`,
    digestTitle: `${who} rejected an agent's plan`,
    body,
    recipientIds: collectRecipients(task),
    email: {
      kicker: "Plan rejected",
      taskKey,
      taskTitle: task.title,
      taskPills: [{ label: column?.label ?? String(task.status), tone: pillToneForRole(column?.role) }],
      taskMeta: project?.name ?? "",
      ...(body ? { quote: { who, text: body } } : {}),
      projectRef: project?.key,
      taskNumber: task.taskNumber,
      assigneeId: assigneeIdOf(task),
    },
  });
}

/**
 * A person's answer and the task's way back to work, as one write: the filter repeats everything
 * `whyUnanswerable` judged, so of two answers, or an answer and a claim, one wins. A rejected plan
 * leaves the task where it waits: back in the approved column it would be claimed and planned again.
 */
export async function answerQuestion(
  db: ScopedDb,
  { projectId, taskId, questionId, actorId }: { projectId: string; taskId: string; questionId: string; actorId: string },
  answer: GivenAnswer,
  { whileAssignedTo = null, holdActor = UNATTENDED }: { whileAssignedTo?: string | null; holdActor?: HoldActor } = {}
): Promise<{ ok: true; task: ITask; question: ITaskQuestion } | Refused> {
  await connectDB();
  const read = () => db.Task.findOne({ _id: taskId, project: projectId }).select(`+question ${WITH_HOLD}`).lean<ITask | null>();
  const task = await read();
  if (!task) return { ok: false, error: "Task not found", status: 404 };
  const project = await db.Project.findById(projectId, "columns key name").lean();
  const key = taskKeyOf(project?.key, task.taskNumber);
  const why = whyUnanswerable(task, questionId);
  const question = task.question;
  if (why || !question) return refuseAnswer(db, task, why, key, holdActor);
  if (answer.option && !question.options.includes(answer.option)) {
    return { ok: false, error: "That is not one of the question's options.", status: 400 };
  }

  const bySession = question.askedBy.kind === "session";
  const plan = question.kind === "plan";
  if (plan && !answer.verdict) return { ok: false, error: PLAN_NEEDS_A_VERDICT, status: 400 };
  if (!plan && answer.verdict) return { ok: false, error: QUESTION_TAKES_NO_VERDICT, status: 400 };
  const basis = plan ? planBasis(task) : undefined;
  const rejects = answer.verdict === "rejected";
  if (plan && !rejects) {
    if (answer.basis !== basis) return { ok: false, error: EDITED_SINCE_SHOWN, status: 409 };
    if (!(await agentPlans(db, task.agent))) {
      return { ok: false, error: task.agent ? AGENT_DOES_NOT_PLAN : NO_AGENT_TO_CARRY_IT_OUT, status: 409 };
    }
  }

  const approved = columnIdsWithRole(project, "approved");
  const sendsBackTo = approved.includes(question.returnTo) ? question.returnTo : approved[0];
  const returnTo = rejects ? question.askedIn : bySession ? task.status : sendsBackTo;
  if (!returnTo) return { ok: false, error: NO_WAY_BACK, status: 409 };

  const hold = judgeHold(task, { status: returnTo }, holdActor, project);
  if (hold.conflict) return refuseHold(db, hold.conflict, key, holdActor, "answered");
  const assignment = await stillAssignable(db, projectId, hold.assignment);

  const given = {
    option: answer.option,
    text: answer.text,
    by: new Types.ObjectId(actorId),
    at: new Date(),
    ...(answer.verdict ? { verdict: answer.verdict, basis } : {}),
  };
  const answered = await db.Task.findOneAndUpdate(
    {
      _id: taskId,
      project: projectId,
      ...hold.filter,
      status: task.status,
      archivedAt: null,
      "question._id": question._id,
      "question.state": "open",
      ...NO_RUN,
      ...(bySession ? { "hold.question": question._id } : { "execution.lastRunId": question.askedBy.runId }),
      ...(whileAssignedTo ? { assignee: whileAssignedTo } : {}),
      ...(plan && !rejects ? { agent: task.agent } : {}),
    },
    {
      $set: {
        status: returnTo,
        ...assignment,
        "question.state": "answered",
        "question.answer": given,
        ...(bySession ? { "hold.renewedAt": given.at } : { "execution.attempts": 0 }),
      },
      ...(bySession ? { $unset: { "hold.question": "" } } : hold.ends ? { $unset: { hold: "" } } : {}),
    },
    { returnDocument: "after" }
  ).populate(taskPopulateFields);

  if (!answered) {
    const now = await read();
    if (!now) return { ok: false, error: "Task not found", status: 404 };
    const since = whyUnanswerable(now, questionId);
    if (since) return refuseAnswer(db, now, since, key, holdActor);
    if (whileAssignedTo && String(now.assignee) !== whileAssignedTo) return { ok: false, error: HANDED_ON, status: 403 };
    return { ok: false, error: CHANGED_MEANWHILE, status: 409 };
  }

  const row = { projectId, taskId, userId: actorId };
  await logActivities(db, [
    { ...row, action: rejects ? "plan_rejected" : plan ? "plan_approved" : "question_answered" },
    ...(rejects || bySession ? [] : [{ ...row, action: "status_changed" as const, field: "status", oldValue: task.status, newValue: returnTo }]),
  ]);
  if (assignment) await logAssigneeMove(db, projectId, taskId, actorId, task.assignee, assignment.assignee);
  if (rejects) void announceRejection(db, { task: answered as ITask, reason: answer.text, actorId, project }).catch((error) => console.error("Failed to tell of a rejected plan:", error));
  else if (!bySession) await announceStatusChange(db, { projectId, taskId, oldTask: task, task: answered, actorId, project });
  return { ok: true, task: answered as ITask, question: { ...question, state: "answered", answer: given } };
}
