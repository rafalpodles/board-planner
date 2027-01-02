import { Types } from "mongoose";
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { logActivities, logActivity } from "@/lib/activity";
import { columnIdsWithRole, getProjectColumns } from "@/lib/columns";
import { escalationColumnId } from "@/lib/escalation";
import { announceStatusChange, FREE_QUESTIONS, HANDED_ON, taskPopulateFields, UNSET_RUN } from "@/lib/task-service";
import { ALREADY_ANSWERED, whyUnanswerable } from "@/lib/task-question-record";
import type { ITask, ITaskQuestion, TaskQuestionKind } from "@/types";

/** Answered questions kept on a task once newer ones take their place. */
export const EARLIER_QUESTIONS_KEPT = 20;

export const NOT_HELD_BY_THE_RUN = "That run no longer holds the task.";
export const NO_COLUMN_TO_ASK_IN = "The board has no review column to leave a question in.";

export interface AskedQuestion {
  kind: TaskQuestionKind;
  text: string;
  reason: string;
  options: string[];
  recommended: string;
  step: string;
  stepName: string;
  stepIndex: number | null;
}

type Refused = { ok: false; error: string; status: number };

const noLiveRun = { "execution.runId": { $in: ["", null] } };

/**
 * A run ends with a question: the record, the move to review and the end of the run in one write, pinned
 * to the run that asks. Asked again by the same run it answers the same, because the worker's outbox
 * repeats what it never saw acknowledged.
 */
export async function askQuestion(
  db: ScopedDb,
  { taskId, runId, workerId, actorId }: { taskId: string; runId: string; workerId: string; actorId: string },
  { step, stepName, stepIndex, ...asked }: AskedQuestion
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
    .select("+question +earlierQuestions")
    .lean<ITask | null>();
  if (!task) return { ok: false, error: NOT_HELD_BY_THE_RUN, status: 412 };
  const kept = [task.question, ...(task.earlierQuestions ?? [])];
  if (kept.some((question) => question?.askedBy.runId === runId)) return { ok: true };
  if (task.execution.runId !== runId) return { ok: false, error: NOT_HELD_BY_THE_RUN, status: 412 };

  const projectId = String(task.project);
  const project = await db.Project.findById(projectId, "columns key").lean();
  const askedIn = escalationColumnId(getProjectColumns(project));
  if (!askedIn) return { ok: false, error: NO_COLUMN_TO_ASK_IN, status: 422 };

  const question: ITaskQuestion = {
    _id: new Types.ObjectId(),
    ...asked,
    askedBy: { kind: "worker", workerId, runId, step, stepName, stepIndex },
    state: "open",
    askedIn,
    returnTo: task.execution.statusBefore ?? "",
    askedAt: new Date(),
  };
  const free = (task.execution.questions ?? 0) < FREE_QUESTIONS && task.execution.attempts > 0;
  const moved = await db.Task.findOneAndUpdate(
    { _id: taskId, project: projectId, status: task.status, "execution.workerId": workerId, "execution.runId": runId },
    {
      $set: { status: askedIn, question },
      $unset: UNSET_RUN,
      $inc: { "execution.questions": 1, ...(free ? { "execution.attempts": -1 } : {}) },
      ...(task.question?.state === "answered"
        ? { $push: { earlierQuestions: { $each: [task.question], $slice: -EARLIER_QUESTIONS_KEPT } } }
        : {}),
    },
    { returnDocument: "after" }
  );
  // 409, which a worker asks again after: the run may still hold the task, in a column it was moved to
  if (!moved) return { ok: false, error: "The task changed while its run was asking.", status: 409 };

  await logActivity(db, projectId, taskId, actorId, "status_changed", "status", task.status, askedIn);
  await announceStatusChange(db, { projectId, taskId, oldTask: task, task: moved, actorId, project });
  return { ok: true };
}

/**
 * A person's answer and the task's way back to work, as one write: the filter repeats everything
 * `whyUnanswerable` judged, so of two answers, or an answer and a claim, one wins.
 */
export async function answerQuestion(
  db: ScopedDb,
  { projectId, taskId, questionId, actorId }: { projectId: string; taskId: string; questionId: string; actorId: string },
  answer: { option: string; text: string },
  { whileAssignedTo = null }: { whileAssignedTo?: string | null } = {}
): Promise<{ ok: true; task: ITask; question: ITaskQuestion } | Refused> {
  await connectDB();
  const read = () => db.Task.findOne({ _id: taskId, project: projectId }).select("+question").lean<ITask | null>();
  const task = await read();
  if (!task) return { ok: false, error: "Task not found", status: 404 };
  const why = whyUnanswerable(task, questionId);
  const question = task.question;
  if (why || !question) return { ok: false, error: why, status: 409 };
  if (answer.option && !question.options.includes(answer.option)) {
    return { ok: false, error: "That is not one of the question's options.", status: 400 };
  }

  const project = await db.Project.findById(projectId, "columns key").lean();
  const approved = columnIdsWithRole(project, "approved");
  const returnTo = approved.includes(question.returnTo) ? question.returnTo : approved[0];
  if (!returnTo) return { ok: false, error: "The board has no approved column to send the task back to.", status: 409 };

  const given = { ...answer, by: new Types.ObjectId(actorId), at: new Date() };
  const answered = await db.Task.findOneAndUpdate(
    {
      _id: taskId,
      project: projectId,
      status: question.askedIn,
      archivedAt: null,
      "question._id": question._id,
      "question.state": "open",
      ...noLiveRun,
      ...(question.askedBy.kind === "worker" ? { "execution.lastRunId": question.askedBy.runId } : {}),
      ...(whileAssignedTo ? { assignee: whileAssignedTo } : {}),
    },
    { $set: { status: returnTo, "question.state": "answered", "question.answer": given, "execution.attempts": 0 } },
    { returnDocument: "after" }
  ).populate(taskPopulateFields);

  if (!answered) {
    const now = await read();
    if (!now) return { ok: false, error: "Task not found", status: 404 };
    const since = whyUnanswerable(now, questionId);
    if (!since && whileAssignedTo) return { ok: false, error: HANDED_ON, status: 403 };
    return { ok: false, error: since || ALREADY_ANSWERED, status: 409 };
  }

  const row = { projectId, taskId, userId: actorId };
  await logActivities(db, [
    { ...row, action: "question_answered" },
    { ...row, action: "status_changed", field: "status", oldValue: task.status, newValue: returnTo },
  ]);
  await announceStatusChange(db, { projectId, taskId, oldTask: task, task: answered, actorId, project });
  return { ok: true, task: answered as ITask, question: { ...question, state: "answered", answer: given } };
}
