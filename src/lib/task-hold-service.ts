import { Types } from "mongoose";
import type { ApiTaskHold, IProject, ITask, ITaskHold, ITaskHoldTakenBack } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";
import { connectDB } from "@/lib/db";
import { logActivity } from "@/lib/activity";
import { defaultStatusFor, getProjectColumns, roleOf } from "@/lib/columns";
import { canBeAssigned } from "@/lib/grants";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import {
  givenBack,
  isHolder,
  liveHold,
  newHold,
  notHeldAgainst,
  OR_ANOTHER,
  refuseHold,
  refuseOtherHold,
  refuseReopening,
  refuseTakenBack,
  shownHold,
  takenBackFrom,
  takenFromThis,
  UNATTENDED,
  WITH_HOLD,
  type Connection,
  type HoldActor,
} from "@/lib/task-hold";
import { taskKeyOf } from "@/lib/task-key";
import {
  announceStatusChange,
  CHANGED_MEANWHILE,
  logAssigneeMove,
  logTake,
  NO_RUN,
  stillAssignable,
  taskPopulateFields,
  UNSET_RUN,
  usernameOf,
  type TaskServiceResult,
} from "@/lib/task-service";

const ATTEMPTS = 3;

type Refusal = Extract<TaskServiceResult, { ok: false }>;
export type HoldResult = { ok: true; data: ITask; hold: ApiTaskHold | null; alreadyHeld?: true } | Refusal;

export const samePin = (hold: ITaskHold) => ({ "hold.sessionHash": hold.sessionHash ?? null, "hold.credentialHash": hold.credentialHash, "hold.takenAt": hold.takenAt, "hold.question": hold.question ?? null });

const takenBackNow = (hold: ITaskHold, by: string): ITaskHoldTakenBack => ({
  by: new Types.ObjectId(by),
  user: hold.user,
  at: new Date(),
  sessionHash: hold.sessionHash ?? null,
  credentialHash: hold.credentialHash,
  told: false,
  toldAnother: false,
});

function refuse(taskKey: string, by: string, error: string, status = 409): Refusal {
  console.warn(`${taskKey} not taken by ${by}: ${error}`);
  return { ok: false, error, status };
}

/**
 * One conditional write sets the hold, the column and the assignee, so of any number of sessions, a
 * worker's claim among them, exactly one matches.
 */
export async function takeTask(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  actor: Connection,
  { resume = false }: { resume?: boolean } = {}
): Promise<HoldResult> {
  await connectDB();
  const project = await db.Project.findById(projectId, "key columns").lean();
  const by = `${actor.client} of user ${actor.user}`;
  let firstSeen: ITaskHold | null | undefined;

  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const now = new Date();
    const task = await db.Task.findOne({ _id: taskId, project: projectId }, WITH_HOLD).lean();
    if (!task) return { ok: false, error: "Task not found", status: 404 };
    const key = taskKeyOf(project?.key, task.taskNumber);

    if (task.archivedAt) return refuse(key, by, `${key} is archived, so it was not taken. ${OR_ANOTHER} If you were asked to bring it back, restore it with unarchive_task first.`);
    if (task.execution?.runId) {
      return refuse(key, by, `${key} is being worked on by a worker machine, so it was not taken. Leave it. ${OR_ANOTHER}`);
    }
    const live = liveHold(task, now);
    if (firstSeen === undefined) firstSeen = live;
    const mine = !!live && isHolder(live, actor);
    if (live && mine && (actor.session || resume)) {
      const renewed = await db.Task.findOneAndUpdate(
        { _id: taskId, project: projectId, ...samePin(live) },
        { $set: { "hold.renewedAt": now } },
        { returnDocument: "after", timestamps: false }
      ).populate(taskPopulateFields);
      if (!renewed) continue;
      // Subagents of one session send its id too, so this may be another agent asking: it has to be told, not refused
      return { ok: true, data: renewed as ITask, hold: (await shownHold(db, { ...live, renewedAt: now })) ?? null, alreadyHeld: true };
    }
    // Only the session seen first may be resumed: of two that ask at once, the second must not take it from the first
    const resumes =
      !!live &&
      resume &&
      live.credentialHash === actor.credential &&
      firstSeen?.sessionHash === live.sessionHash &&
      firstSeen?.takenAt.getTime() === live.takenAt.getTime();
    if (live && !resumes) return refuseHold(db, live, key, actor, "taken");
    const back = takenBackFrom(task, actor, now);
    if (back && !(back.told && takenFromThis(back, actor))) return refuseTakenBack(db, taskId, back, actor, key, "taken");

    // After the hold: a task that came to name an agent while this connection had it is still its to carry on or give back
    if (task.agent && !resumes) {
      return refuse(key, by, `${key} names an agent, so it is a worker machine's to run and was not taken. ${OR_ANOTHER} A person can take the agent off it in the app.`);
    }
    if (roleOf(project, task.status) === "done") {
      if (back) return refuse(key, by, await refuseReopening(db, back, key));
      return refuse(key, by, `${key} is in a done column, so it was not taken. ${OR_ANOTHER} If you were asked to work on it again, move it to an approved column with change_task_status first.`);
    }
    if (!(await canBeAssigned(db, actor.user, projectId))) {
      return refuse(key, by, `Your role on this board does not take assignments, so ${key} was not taken.`, 403);
    }
    const column =
      roleOf(project, task.status) === "active"
        ? task.status
        : getProjectColumns(project).find((c) => c.role === "active")?.id;
    if (!column) return refuse(key, by, `This board has no active column to move ${key} to, so it was not taken.`);

    const hold = { ...newHold(task, actor, now), ...(resumes && live.question ? { question: live.question } : {}) };
    const moves = column !== task.status;
    // `back` is cleared only by the session that knows by now: taken by anybody else, it would never be told
    const taken = await db.Task.findOneAndUpdate(
      {
        _id: taskId,
        project: projectId,
        status: task.status,
        assignee: task.assignee ?? null,
        agent: task.agent ?? null,
        ...NOT_ARCHIVED,
        ...NO_RUN,
        ...(live ? samePin(live) : notHeldAgainst(UNATTENDED, now)),
      },
      {
        $set: { hold, status: column, assignee: actor.user, assignedBy: actor.user, pmAssignedFor: null },
        $addToSet: { watchers: actor.user },
        $unset: { ...(moves ? UNSET_RUN : {}), ...(back ? { holdTakenBack: "" } : {}) },
      },
      { returnDocument: "after" }
    ).populate(taskPopulateFields);
    if (!taken) continue;

    await logTake(db, projectId, taskId, actor.user, task.hold, hold, resumes);
    await logAssigneeMove(db, projectId, taskId, actor.user, task.assignee, actor.user);
    if (moves) {
      await logActivity(db, projectId, taskId, actor.user, "status_changed", "status", task.status, column);
      await announceStatusChange(db, { projectId, taskId, oldTask: task, task: taken, actorId: actor.user, project });
    }
    return { ok: true, data: taken as ITask, hold: (await shownHold(db, hold)) ?? null };
  }
  return { ok: false, error: CHANGED_MEANWHILE, status: 409 };
}

/** Where a task goes when its hold is given back or taken back. Never to work, and never to done, which would repeat it */
async function whereItGoes(db: ScopedDb, projectId: string, project: Pick<IProject, "columns"> | null, task: ITask) {
  const columns = getProjectColumns(project);
  const before = columns.find((c) => c.id === task.hold?.from.status);
  const column =
    before && before.role !== "active" && before.role !== "done"
      ? before.id
      : (columns.find((c) => c.role === "approved")?.id ?? defaultStatusFor(project));
  // As an unattended writer whoever asks: a task that came to name an agent does not start the holder's machine
  return { column, assignment: await stillAssignable(db, projectId, givenBack(task, UNATTENDED)) };
}

/** What the task's page says of its hold: who has it, and what taking it back would do */
export async function holdOnPage(db: ScopedDb, projectId: string, task: ITask): Promise<ApiTaskHold | undefined> {
  const shown = await shownHold(db, task.hold);
  if (!shown) return undefined;
  const project = await db.Project.findById(projectId, "columns").lean();
  const { column, assignment } = await whereItGoes(db, projectId, project, task);
  const next = assignment ? assignment.assignee : task.assignee;
  const assignee = next ? await db.User.findById(next, "username fullName").lean() : null;
  return {
    ...shown,
    back: {
      column: getProjectColumns(project).find((c) => c.id === column)?.label ?? column,
      assignee: assignee ? { username: assignee.username, fullName: assignee.fullName ?? "" } : null,
    },
  };
}

/** The holder gives its task back, or a person in the app takes it from whichever session has it */
export async function releaseHold(
  db: ScopedDb,
  projectId: string,
  taskId: string,
  actorId: string,
  actor: HoldActor,
  /** When the hold the person saw was taken: one somebody took since is not theirs to end unseen */
  seen?: Date
): Promise<HoldResult> {
  await connectDB();
  const project = await db.Project.findById(projectId, "key columns").lean();

  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const task = await db.Task.findOne({ _id: taskId, project: projectId }, WITH_HOLD).lean();
    if (!task) return { ok: false, error: "Task not found", status: 404 };
    const key = taskKeyOf(project?.key, task.taskNumber);
    const hold = task.hold;
    const back = takenBackFrom(task, actor);
    if (!hold && back) return refuseTakenBack(db, taskId, back, actor, key, "given back");
    if (!hold) {
      const error = actor.kind === "person" ? `No agent session holds ${key} any more.` : `No agent session holds ${key}, so there is nothing to give back.`;
      return { ok: false, error, status: 409 };
    }
    if (task.execution?.runId) {
      return { ok: false, error: `A worker machine is running ${key}, so the hold on it was not ended.${actor.kind === "person" ? " Take the task off the machine first." : ""}`, status: 409 };
    }
    if (seen && hold.takenAt.getTime() !== seen.getTime()) return refuseOtherHold(db, hold, key);
    const own = isHolder(hold, actor);
    if (!own && actor.kind !== "person") return refuseHold(db, hold, key, actor, "given back");

    const { column, assignment } = await whereItGoes(db, projectId, project, task);

    const released = await db.Task.findOneAndUpdate(
      { _id: taskId, project: projectId, status: task.status, assignee: task.assignee ?? null, agent: task.agent ?? null, ...NO_RUN, ...samePin(hold) },
      { $set: { status: column, ...assignment, ...(own ? {} : { holdTakenBack: takenBackNow(hold, actorId) }) }, $unset: { ...UNSET_RUN, hold: "" } },
      { returnDocument: "after" }
    ).populate(taskPopulateFields);
    if (!released) continue;

    await logActivity(db, projectId, taskId, actorId, own ? "hold_released" : "hold_taken_back", "hold", own ? "" : await usernameOf(db, hold.user), "");
    if (assignment) await logAssigneeMove(db, projectId, taskId, actorId, task.assignee, assignment.assignee);
    if (column !== task.status) {
      await logActivity(db, projectId, taskId, actorId, "status_changed", "status", task.status, column);
      await announceStatusChange(db, { projectId, taskId, oldTask: task, task: released, actorId, project });
    }
    return { ok: true, data: released as ITask, hold: null };
  }
  return { ok: false, error: CHANGED_MEANWHILE, status: 409 };
}
