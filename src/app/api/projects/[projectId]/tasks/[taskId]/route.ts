import { parentsOf } from "@/lib/task-parents";
import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { approvalsOn } from "@/lib/approvals";
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { withProjectPermission, withTaskPermission } from "@/lib/middleware";
import { taskVerdict } from "@/lib/task-permission";
import { holdOnPage } from "@/lib/task-hold-service";
import { heldAgainst, heldBeside, holdActorOf, notHeldAgainst, refusalBody, refuseHold, HOLD_PATHS, WITH_HOLD } from "@/lib/task-hold";
import { taskKeyOf } from "@/lib/task-key";
import { machineMayNotForce, MACHINE_FORCE_REFUSAL } from "@/lib/force-guard";
import { overrideAsked } from "@/lib/rule-override";
import {
  toApiExecution,
  updateTask,
  taskPopulateFields,
  LINKED_TASK_ASSIGNEE,
  heldRunRefusal,
  MAX_EXECUTION_ATTEMPTS,
} from "@/lib/task-service";
import { severLinksToDeletedTask } from "@/lib/task-links";
import { epicProgressFor } from "@/lib/epics";
import { taskProofs } from "@/lib/task-proof";
import { releaseUploads, TASK_TEXTS, textsOfTask, uploadIdsIn } from "@/lib/upload-cleanup";
import { ApiPlanStanding, ITask, ITaskExecution, ITaskQuestion, IUser } from "@/types";
import { newestPlan, planStanding } from "@/lib/task-plan";
import { withApiExecution } from "@/lib/task-execution-view";
import { check } from "@/lib/grants";
import { handoverVerdict } from "@/lib/handover-verdict";
import { columnIdsWithRole } from "@/lib/columns";
import { lastRunJournal } from "@/lib/run-journal";
import { runStopView } from "@/lib/run-stop";
import {
  mayDecide,
  toApiDecision,
  prUrlNamesProjectRepo,
  DECISION_FIELDS_A_READER_NEEDS,
} from "@/lib/task-decisions";
import { asksPerson, QUESTION_FIELDS_A_READER_NEEDS, standingState, stillApproved, toApiQuestion } from "@/lib/task-question-record";
import { SENT_BACK_FIELDS, sendBackView } from "@/lib/task-send-back";


export const GET = withProjectPermission("project.read", async (_request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) {
    return NextResponse.json({ error: "Invalid task id" }, { status: 400 });
  }
  await connectDB();

  const task = await db.Task.findOne({ _id: taskId, project: projectId })
    // What the panel reads and the schema withholds. Named once, in `task-decisions.ts`, because
    // this route and `recordVerdict` were the two that had to be kept in step and were not.
    .select(`${DECISION_FIELDS_A_READER_NEEDS} ${QUESTION_FIELDS_A_READER_NEEDS} ${SENT_BACK_FIELDS} +hold +hold.sessionHash`)
    .populate(taskPopulateFields)
    // Without this `decidedBy` is an ObjectId, `toApiDecision` answers null for it, and the panel
    // never says who accepted the change — the one fact the audit row exists to preserve.
    .populate("decision.decidedBy question.answer.by earlierQuestions.answer.by", "username fullName");

  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  // Reverse lookups: who points at this task
  const [blocking, incoming] = await Promise.all([
    db.Task.find({ blockedBy: taskId, project: projectId }, "taskNumber title status category archivedAt assignee createdBy").populate(
      LINKED_TASK_ASSIGNEE
    ),
    db.Task.find(
      { "relations.task": taskId, project: projectId },
      "taskNumber title status category archivedAt assignee createdBy relations"
    ).populate(LINKED_TASK_ASSIGNEE),
  ]);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const taskObj: any = task.toObject();
  taskObj.blocking = blocking;
  taskObj.relatedFrom = incoming.flatMap((t) =>
    (t.relations || [])
      .filter((r) => String(r.task) === String(taskId))
      .map((r) => ({
        type: r.type,
        task: {
          _id: t._id,
          taskNumber: t.taskNumber,
          title: t.title,
          status: t.status,
          category: t.category,
          archivedAt: t.archivedAt,
          assignee: t.assignee,
          createdBy: t.createdBy,
        },
      }))
  );

  const progress = (await epicProgressFor(db, projectId, [taskId])).get(String(task._id));
  if (progress) taskObj.progress = progress;
  taskObj.parent = (await parentsOf(db, projectId, [String(task._id)])).get(String(task._id)) ?? null;

  const proof = (await taskProofs(db, projectId, [task])).get(String(task._id));
  if (proof) taskObj.proof = proof;

  taskObj.attemptsExhausted = (task.execution?.attempts ?? 0) >= MAX_EXECUTION_ATTEMPTS;
  taskObj.execution = toApiExecution(task.execution, await workerNamesFor(db, [task.execution]));
  taskObj.hold = await holdOnPage(db, projectId, task);
  taskObj.approvals = await approvalsOn(db, projectId, task.linkedPRs);
  if (taskObj.execution) {
    taskObj.execution.stop = await runStopView(db, task, {
      userId: String(user._id),
      managesWorkers: await check(db, user, projectId, "worker.manage"),
      viaMachineCredential: user.viaMachineCredential,
    });
  }
  if (task.execution?.startedAt && !task.execution.runId) {
    const journal = await lastRunJournal(db, task);
    taskObj.lastRunJournal = journal?.startedAt.toISOString();
    if (journal && !journal.reported && proof) taskObj.proof = { ...proof, lastRunWithoutPullRequest: null };
  }
  // Serialised rather than published raw: the stored record carries `patchSha256` and the
  // settlement attempt count, and the panel renders the liveness of the machine that holds the
  // work — which is a second document.
  const decider = await deciderOf(db, task.decision?.workerId);
  taskObj.decision = toApiDecision(
    task.decision,
    decider,
    task.decision ? await mayDecide(db, task.decision.workerId, user, decider) : false,
    await prUrlNamesProjectRepo(db, task.decision?.prUrl, projectId)
  );
  const plan = newestPlan(task);
  const standing = plan ? await planStanding(db, task, plan) : undefined;
  const standingOf = (question: ITaskQuestion) => (String(question._id) === String(plan?._id) ? standing : undefined);
  const { question } = task;
  taskObj.question = question && {
    ...toApiQuestion(question, await mayAnswer(db, user, projectId, task), standingOf(question)),
    state: standingState(task, question),
  };
  taskObj.earlierQuestions = task.earlierQuestions?.map((question) => toApiQuestion(question, false, standingOf(question)));
  if (await waitsForTheRunThatReadsTheAnswer(db, projectId, task, standingOf)) {
    taskObj.handover = await handoverVerdict(db, projectId, task);
  }

  delete taskObj.sentBack;
  taskObj.sendBack = await sendBackView(db, user, projectId, task);

  return NextResponse.json(taskObj);
});


/** The machine a refused change is waiting on, for its name and for whether it is still there. */
async function deciderOf(db: ScopedDb, workerId: string | undefined) {
  if (!workerId || !isValidObjectId(workerId)) return null;
  // `owner` with the two the panel renders, so `mayDecide` can be handed the document rather than
  // reading it again. Passing one WITHOUT `owner` would silently deny the real owner, which is why
  // the field and the call have to move together.
  return db.Worker.findById(workerId)
    .select("name lastSeenAt owner")
    .lean<{ name?: string; lastSeenAt?: Date | null; owner?: unknown } | null>();
}

async function waitsForTheRunThatReadsTheAnswer(
  db: ScopedDb,
  projectId: string,
  task: ITask,
  standingOf: (question: ITaskQuestion) => ApiPlanStanding | undefined
): Promise<boolean> {
  const { question, execution } = task;
  if (task.archivedAt || execution?.runId) return false;
  // An answer is read by one run, or by the session that asked, and an approved plan by every run until the task is edited or finished
  const plan = newestPlan(task);
  const everyRunReadsIt = plan?.answer?.verdict === "approved" && stillApproved(standingOf(plan));
  const nextRunReadsIt = question?.state === "answered" && question.askedBy.kind === "worker" && execution?.lastRunId === question.askedBy.runId;
  if (!everyRunReadsIt && !nextRunReadsIt) return false;
  const project = await db.Project.findById(projectId, "columns").lean();
  return columnIdsWithRole(project, "approved").includes(String(task.status));
}

async function mayAnswer(db: ScopedDb, user: IUser, projectId: string, task: ITask): Promise<boolean> {
  if (!asksPerson(user, task)) return false;
  const verdicts = await Promise.all(
    (["edit", "move"] as const).map((action) => taskVerdict(db, user, projectId, String(task._id), action))
  );
  return verdicts.every((verdict) => verdict.kind === "allowed");
}

// Only runs still holding a task carry a workerId, so this reads a handful of documents at most —
// and skips the query entirely when nothing is running.
async function workerNamesFor(db: ScopedDb, executions: (ITaskExecution | undefined)[]): Promise<Map<string, string>> {
  const ids = [...new Set(executions.filter((e) => e?.runId && e.workerId).map((e) => e!.workerId))];
  if (ids.length === 0) return new Map();
  const workers = await db.Worker.find({ _id: { $in: ids } }).select("name").lean();
  return new Map(workers.map((w) => [String(w._id), w.name as string]));
}

async function movesTheTask(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  updates: Record<string, unknown>
): Promise<boolean> {
  if (updates.order !== undefined) return true;
  if (updates.status === undefined) return false;
  const current = await db.Task.findOne({ _id: taskId, project: projectId }).select("status").lean();
  return !current || String(current.status) !== String(updates.status);
}

export const PUT = withTaskPermission("edit", async (request, { params, user, db, heldAsAssignee }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) {
    return NextResponse.json({ error: "Invalid task id" }, { status: 400 });
  }
  await connectDB();

  // Also where a client that hung up mid-body lands, which is not this server's error
  const body = await request.json().catch(() => undefined);
  if (body === undefined) {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  // Kept out of the update itself: both are instructions about the write, not fields on the task
  const { force, overrideReason, ...updates } = body ?? {};

  // The status route refuses this; this route reaches the identical code path and did not (BP-320)
  if (machineMayNotForce(user, force)) {
    return NextResponse.json({ error: MACHINE_FORCE_REFUSAL }, { status: 403 });
  }

  const asked = await overrideAsked(db, user, projectId, overrideReason);
  if ("refusal" in asked) return asked.refusal;

  let asAssignee = heldAsAssignee === true;
  if (await movesTheTask(db, projectId, taskId, updates)) {
    const move = await taskVerdict(db, user, projectId, taskId, "move");
    if (move.kind === "refused") return NextResponse.json({ error: move.message }, { status: 403 });
    if (move.kind === "allowed") asAssignee ||= move.asAssignee;
  }

  const result = await updateTask(db, projectId, taskId, updates, String(user._id), force === true, null, {
    whileAssignedTo: asAssignee ? String(user._id) : null,
    holdActor: holdActorOf(user, request),
    ...(asked.override ? { rules: { override: asked.override } } : {}),
  });
  if (!result.ok) return NextResponse.json(refusalBody(result), { status: result.status });

  const answer = { ...(await withApiExecution(db, result.data)), ...heldBeside(result) } as Record<string, unknown>;
  // Only where this write could have made or unmade a hand-over: it costs a read of the board
  if ("agent" in updates || "assignee" in updates) {
    answer.handover = await handoverVerdict(db, projectId, result.data);
  }
  return NextResponse.json(answer);
});

export const DELETE = withTaskPermission("delete", async (request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) {
    return NextResponse.json({ error: "Invalid task id" }, { status: 400 });
  }
  await connectDB();

  // A delete carries no body unless the caller means to force, and `request.json()` throws on an
  // empty one — so an absent body is "do not force" rather than a 500.
  const body = (await request.json().catch(() => ({}))) as { force?: unknown };
  const force = body?.force;

  // Same rule as the PUT above and the status route: taking a task off a running machine needs a
  // person, and every MCP connection and API token is a machine credential (BP-320).
  if (machineMayNotForce(user, force)) {
    return NextResponse.json({ error: MACHINE_FORCE_REFUSAL }, { status: 403 });
  }

  // Read before deleting rather than deleting and asking: the run-hold check has to be able to
  // refuse, and findOneAndDelete has already done the thing by the time it can answer. This is the
  // fourth writer that takes a task out of a worker's hands and the only one that asked nothing —
  // and it reaches a strictly stronger outcome than the three that do, since the task is not moved
  // but gone, with the comments the run was writing into it (BP-337).
  const task = await db.Task.findOne({ _id: taskId, project: projectId })
    .select(`execution taskNumber title status ${TASK_TEXTS} ${HOLD_PATHS}`)
    .lean();

  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  const project = await db.Project.findById(projectId, "key").lean();
  if (force !== true) {
    const refusal = await heldRunRefusal(db, task, project?.key as string | undefined, "delete");
    if (refusal) return NextResponse.json(refusalBody(refusal), { status: refusal.status });
  }

  const holdActor = holdActorOf(user, request);
  const refuseFor = async (held: typeof task) => {
    const hold = heldAgainst(held, holdActor);
    if (!hold) return null;
    const refusal = await refuseHold(db, hold, taskKeyOf(project?.key, task.taskNumber), holdActor, "deleted");
    return NextResponse.json(refusalBody(refusal), { status: refusal.status });
  };
  const heldByASession = await refuseFor(task);
  if (heldByASession) return heldByASession;

  const quoted = uploadIdsIn(
    ...textsOfTask(task),
    ...(await db.Comment.find({ task: taskId }).select("body").lean()).map((comment: { body: string }) => comment.body)
  );

  const gone = await db.Task.deleteOne({ _id: taskId, project: projectId, ...notHeldAgainst(holdActor) });
  if (gone?.deletedCount === 0) {
    const now = await db.Task.findOne({ _id: taskId, project: projectId }, WITH_HOLD).lean();
    const taken = now && (await refuseFor(now));
    return taken || NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  await Promise.all([
    db.Comment.deleteMany({ task: taskId }),
    db.ActivityLog.deleteMany({ task: taskId }),
    db.Notification.deleteMany({ task: taskId }),
    db.RunJournal.deleteMany({ task: taskId }),
    severLinksToDeletedTask(
      db,
      projectId,
      taskId,
      { taskNumber: task.taskNumber, title: task.title, status: task.status },
      String(user._id)
    ),
  ]);

  await releaseUploads(db, projectId, quoted);

  return NextResponse.json({ message: "Task deleted" });
});
