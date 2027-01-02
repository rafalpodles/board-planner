import { Types } from "mongoose";
import type { ApiPlanStanding, ITask, ITaskQuestion } from "@/types";
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import { HOLD_PATHS, isHolder, liveHold, refuseHold, refuseTakenBack, takenBackFrom, WITH_HOLD, type Connection, type HoldActor, type HoldRefusal } from "@/lib/task-hold";
import { samePin } from "@/lib/task-hold-service";
import { taskKeyOf } from "@/lib/task-key";
import { newestPlan, planStanding } from "@/lib/task-plan";
import { shelved, standingState } from "@/lib/task-question-record";
import { announceQuestion, EARLIER_QUESTIONS_KEPT } from "@/lib/task-questions";
import { CHANGED_MEANWHILE, NO_RUN } from "@/lib/task-service";

type Refused = { ok: false; error: string; status: number } | HoldRefusal;

const refuse = (error: string, status = 409): Refused => ({ ok: false, error, status });

const UNDONE = "asked about";

/**
 * The session that holds a task asks a person, and goes on holding it in the column it is in. The hold
 * names the question, so it does not run out while the question is open and the question ends with it.
 */
export async function askPerson(
  db: ScopedDb,
  { projectId, taskId }: { projectId: string; taskId: string },
  actor: Connection,
  asked: Pick<ITaskQuestion, "text" | "reason" | "options" | "recommended">
): Promise<{ ok: true; question: ITaskQuestion } | Refused> {
  await connectDB();
  const task = await db.Task.findOne({ _id: taskId, project: projectId }).select(`+question ${WITH_HOLD}`).lean<ITask | null>();
  if (!task) return refuse("Task not found", 404);
  const project = await db.Project.findById(projectId, "columns key name").lean();
  const key = taskKeyOf(project?.key, task.taskNumber);

  const hold = liveHold(task);
  if (!hold) {
    const back = takenBackFrom(task, actor);
    if (back) return refuseTakenBack(db, taskId, back, actor, key, UNDONE);
    return refuse(`This session does not hold ${key}, so nothing was asked. If you work on it, call take_task and ask again; if not, leave it.`);
  }
  if (!isHolder(hold, actor)) return refuseHold(db, hold, key, actor, UNDONE);
  if (hold.question) {
    return refuse(
      `${key} has an open question already, ${String(hold.question)}, and a task has one at a time, so nothing was asked. Read its answer with get_answer before you ask another.`
    );
  }

  const question: ITaskQuestion = {
    _id: new Types.ObjectId(),
    kind: "question",
    ...asked,
    askedBy: { kind: "session", workerId: "", runId: "", step: "", stepName: "", stepIndex: null },
    state: "open",
    askedIn: task.status,
    returnTo: task.status,
    askedAt: new Date(),
  };
  const before = task.question;
  const kept = await db.Task.findOneAndUpdate(
    { _id: taskId, project: projectId, status: task.status, ...NOT_ARCHIVED, ...NO_RUN, ...samePin(hold) },
    {
      $set: { question, "hold.question": question._id, "hold.renewedAt": question.askedAt },
      ...(before ? { $push: { earlierQuestions: { $each: [shelved(before)], $slice: -EARLIER_QUESTIONS_KEPT } } } : {}),
    },
    { returnDocument: "after" }
  );
  if (!kept) return refuse(CHANGED_MEANWHILE);

  // No actor: the agent asks under its person's account, and an actor is not told of their own act
  announceQuestion(db, { task: kept as ITask, question, project });
  return { ok: true, question };
}

/** One question of a task as it stands now, the newest unless one is named, and whether who reads it holds the task. */
export async function questionOf(
  db: ScopedDb,
  { projectId, taskId, questionId }: { projectId: string; taskId: string; questionId?: string },
  actor: HoldActor
): Promise<{ question: ITaskQuestion; plan?: ApiPlanStanding; holding: boolean } | null> {
  await connectDB();
  const task = await db.Task.findOne({ _id: taskId, project: projectId })
    .select(`question earlierQuestions status project title description checklist agent execution.runId execution.lastRunId ${HOLD_PATHS}`)
    .populate("question.answer.by earlierQuestions.answer.by", "username fullName")
    .lean<ITask | null>();
  if (!task) return null;
  const hold = liveHold(task);
  const holding = !!hold && isHolder(hold, actor);
  const { question } = task;
  const asked =
    question && (!questionId || String(question._id) === questionId)
      ? { ...question, state: standingState(task, question) }
      : task.earlierQuestions?.find(({ _id }) => String(_id) === questionId);
  if (!asked) return null;
  const plan = String(newestPlan(task)?._id) === String(asked._id) ? await planStanding(db, task, asked) : undefined;
  return { question: asked, plan, holding };
}
