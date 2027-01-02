import type { Types } from "mongoose";
import type { IProject, ITask, IWorker } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";
import { permissionsInEach } from "@/lib/grants";
import { stripControlCharacters, TASK_TITLE_MAX_LENGTH } from "@/lib/identifiers";
import { mayOnTask } from "@/lib/permissions";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import { taskKeyOf } from "@/lib/task-key";
import { asksPerson } from "@/lib/task-question-record";
import { taskStanding } from "@/lib/task-standing";

export const MAX_WAITING = 20;

export interface WaitingQuestion {
  key: string;
  title: string;
}

type Asking = Pick<ITask, "taskNumber" | "title" | "status" | "assignee" | "createdBy" | "archivedAt" | "execution" | "question"> & {
  project: Types.ObjectId;
};

// Without the question's own text: a coding agent can read what the machine is told here
const PATHS =
  "project taskNumber title status assignee createdBy archivedAt execution.runId execution.lastRunId " +
  "question._id question.state question.askedIn question.askedAt question.askedBy";

/** What runs of this machine asked and its owner may answer, longest waiting first. */
export async function waitingForOwner(db: ScopedDb, worker: Pick<IWorker, "_id" | "owner">): Promise<WaitingQuestion[]> {
  if (!worker.owner) return [];
  const tasks = await db.Task.find({
    ...NOT_ARCHIVED,
    "question.state": "open",
    "question.askedBy.workerId": String(worker._id),
    // A task moved by hand keeps its question open, for the day it is moved back
    $expr: { $eq: ["$status", "$question.askedIn"] },
  })
    .select(PATHS)
    .sort({ "question.askedAt": 1 })
    .lean<Asking[]>();
  if (tasks.length === 0) return [];

  const ids = [...new Set(tasks.map((task) => String(task.project)))];
  const owner = await db.User.findById(worker.owner);
  if (!owner) return [];
  const [permissions, projects] = await Promise.all([
    permissionsInEach(db, owner, ids),
    db.Project.find({ _id: { $in: ids } }).select("key columns").lean<(Pick<IProject, "key" | "columns"> & { _id: Types.ObjectId })[]>(),
  ]);
  const boards = new Map(projects.map((project) => [String(project._id), project]));

  return tasks
    .filter((task) => {
      const board = boards.get(String(task.project));
      if (!board || !asksPerson(owner, task)) return false;
      const standing = taskStanding(board, task, String(owner._id));
      return (["edit", "move"] as const).every((action) => mayOnTask(permissions.get(String(task.project)) ?? [], action, standing));
    })
    .slice(0, MAX_WAITING)
    .map((task) => ({
      key: taskKeyOf(boards.get(String(task.project))!.key, task.taskNumber),
      title: stripControlCharacters(task.title).slice(0, TASK_TITLE_MAX_LENGTH),
    }));
}
