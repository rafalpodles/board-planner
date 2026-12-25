import type { ApiBoardTask } from "@/types";

export const BOARD_TASK_SELECT = "-description -checklist.text";

export const boardTaskPopulateFields = [
  { path: "assignee", select: "username fullName" },
  { path: "createdBy", select: "username fullName" },
  { path: "blockedBy", select: "_id" },
  { path: "relations.task", select: "_id" },
];

const COPIED = [
  "_id",
  "project",
  "taskNumber",
  "title",
  "status",
  "priority",
  "category",
  "assignee",
  "createdBy",
  "dueDate",
  "linkedPRs",
  "blockedBy",
  "parent",
  "progress",
  "sprint",
  "customFieldValues",
  "recurrence",
  "order",
  "execution",
  "archivedAt",
  "createdAt",
  "updatedAt",
] as const satisfies readonly (keyof ApiBoardTask)[];

type StoredRelation = { type: string; task?: { _id: unknown } | null };

export function toBoardTask(task: Record<string, unknown>): Record<string, unknown> {
  const relations = (task.relations ?? []) as StoredRelation[];
  const checklist = (task.checklist ?? []) as { done?: boolean }[];
  return {
    ...Object.fromEntries(COPIED.map((field) => [field, task[field]])),
    checklist: checklist.map(({ done }) => ({ done: !!done })),
    relations: relations.map(({ type, task: linked }) => ({ type, task: linked ? { _id: linked._id } : null })),
  };
}
