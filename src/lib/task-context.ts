import { isValidObjectId, Types } from "mongoose";
import { getProjectColumns } from "@/lib/columns";
import { activeFields, asValueRecord, displayedValue, normalizeFields, sortedFields } from "@/lib/custom-fields";
import type { ScopedDb } from "@/lib/db-scope";
import { check, projectIdsPermitting } from "@/lib/grants";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import { taskKeyOf } from "@/lib/task-key";
import { INVERSE_LINK } from "@/lib/task-links";
import type { LinkDirection, RelationType } from "@/types";

export interface LinkedTask {
  key: string;
  /** Read from the task itself: "blocks" is a task waiting for this one */
  kind: LinkDirection;
  /** Absent, like the status, for a task of another board */
  title?: string;
  status?: string;
}

export interface TaskContext {
  fields: { name: string; value: string }[];
  /** `descriptionCut`: only the start of the description is here */
  epic: { key: string; title: string; status: string; description: string; descriptionCut: boolean } | null;
  links: LinkedTask[];
}

const NEAREST_FIRST: LinkDirection[] = ["blocked_by", "blocks", "duplicates", "duplicated_by", "parent_of", "child_of", "relates"];

// Well over what the worker quotes, so what it drops around the cut is not missed (MAX_CONTEXT_CHARS in worker/src/task-context.ts)
export const MAX_EPIC_DESCRIPTION_CHARS = 50_000;

const LINKED = "taskNumber title status";

interface Linked {
  _id: Types.ObjectId;
  taskNumber: number;
  title: string;
  status: string;
}

interface Linking extends Linked {
  blockedBy?: unknown[];
  relations?: { task: unknown; type: RelationType }[];
}

/**
 * What the board holds around a task, for a reader judged now: null when they may not read the board.
 * A task of another board is its key alone, and only where they may read that board too. Archived and
 * deleted tasks are left out.
 */
export async function taskContextOf(
  db: ScopedDb,
  { projectId, taskId, readerId }: { projectId: string; taskId: string; readerId: string | null }
): Promise<TaskContext | null> {
  const reader = readerId
    ? await db.User.findOne({ _id: readerId, deactivatedAt: null }).select("role organisation").lean()
    : null;
  if (!reader || !(await check(db, reader, projectId, "project.read"))) return null;

  const [task, project, found] = await Promise.all([
    db.Task.findOne({ _id: taskId, project: projectId }, "blockedBy relations customFieldValues").lean(),
    db.Project.findById(projectId, "key columns customFields").lean(),
    db.Task.find(
      { project: projectId, $or: [{ blockedBy: taskId }, { "relations.task": taskId }], ...NOT_ARCHIVED },
      `${LINKED} blockedBy relations`
    ).lean<Linking[]>(),
  ]);
  if (!task || !project) return null;
  const pointingHere = found.sort((a, b) => a.taskNumber - b.taskNumber);

  const outgoing = [
    ...(task.blockedBy ?? []).map((id) => ({ id: String(id), kind: "blocked_by" as LinkDirection })),
    ...(task.relations ?? []).map(({ task: id, type }) => ({ id: String(id), kind: type as LinkDirection })),
  ].filter(({ id }) => isValidObjectId(id));
  const named = [...new Set(outgoing.map(({ id }) => id))];

  // The lowest number of several, as the board picks it (task-parents.ts)
  const epic = pointingHere.find((other) => isParentOf(other, taskId));
  const [onThisBoard, epicText] = await Promise.all([
    named.length === 0
      ? []
      : db.Task.find({ _id: { $in: named }, project: projectId, ...NOT_ARCHIVED }, LINKED).lean<Linked[]>(),
    epic ? db.Task.findOne({ _id: epic._id, project: projectId }, "description").lean() : null,
  ]);
  const foundHere = new Set(onThisBoard.map((other) => String(other._id)));
  const onOtherBoards = await keysOnOtherBoards(
    db,
    reader,
    projectId,
    named.filter((id) => !foundHere.has(id))
  );

  const columns = new Map(getProjectColumns(project).map((column) => [column.id, column.label]));
  const shown = ({ taskNumber, title, status }: Linked) => ({
    key: taskKeyOf(project.key, taskNumber),
    title,
    status: columns.get(status) ?? status,
  });
  const here = new Map(onThisBoard.map((other) => [String(other._id), shown(other)]));

  const links: LinkedTask[] = [
    ...outgoing.flatMap(({ id, kind }) => {
      const other = here.get(id) ?? onOtherBoards.get(id);
      return other ? [{ ...other, kind }] : [];
    }),
    ...pointingHere.flatMap((other) =>
      kindsFrom(other, taskId)
        .filter((kind) => !(other === epic && kind === "child_of"))
        .map((kind) => ({ ...shown(other), kind }))
    ),
  ];

  const description = epicText?.description ?? "";
  const values = asValueRecord(task.customFieldValues);
  return {
    fields: sortedFields(activeFields(normalizeFields(project.customFields))).flatMap((field) => {
      const fieldId = String(field._id);
      const value = fieldId in values ? displayedValue(values, { ...field, _id: fieldId }) : "";
      return value ? [{ name: field.name, value }] : [];
    }),
    epic: epic
      ? {
          ...shown(epic),
          description: description.slice(0, MAX_EPIC_DESCRIPTION_CHARS),
          descriptionCut: description.length > MAX_EPIC_DESCRIPTION_CHARS,
        }
      : null,
    links: NEAREST_FIRST.flatMap((kind) => [
      // Two tasks that relate to each other may each hold the link
      ...new Map(links.filter((link) => link.kind === kind).map((link) => [link.key, link])).values(),
    ]),
  };
}

const isParentOf = (other: Linking, taskId: string) => kindsFrom(other, taskId).includes("child_of");

function kindsFrom(other: Linking, taskId: string): LinkDirection[] {
  const relations = (other.relations ?? []).filter(({ task }) => String(task) === taskId).map(({ type }) => INVERSE_LINK[type]);
  return (other.blockedBy ?? []).some((id) => String(id) === taskId) ? ["blocks", ...relations] : relations;
}

async function keysOnOtherBoards(
  db: ScopedDb,
  reader: Parameters<typeof projectIdsPermitting>[1],
  projectId: string,
  taskIds: string[]
): Promise<Map<string, { key: string }>> {
  if (taskIds.length === 0) return new Map();
  const tasks = await db.Task.find({ _id: { $in: taskIds }, project: { $ne: projectId }, ...NOT_ARCHIVED }, "project taskNumber").lean();
  const readable = await projectIdsPermitting(db, reader, [...new Set(tasks.map((task) => String(task.project)))], "project.read");
  if (readable.size === 0) return new Map();
  const boards = await db.Project.find({ _id: { $in: [...readable] } }, "key").lean();
  const keyOf = new Map(boards.map((board) => [String(board._id), board.key]));
  return new Map(
    tasks.flatMap((task) => {
      const board = keyOf.get(String(task.project));
      return board ? [[String(task._id), { key: taskKeyOf(board, task.taskNumber) }] as const] : [];
    })
  );
}
