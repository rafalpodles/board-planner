import type { ApiBoardLinkedPR, ApiBoardTask } from "@/types";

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

const LINK_COPIED = [
  "provider",
  "number",
  "title",
  "state",
  "url",
  "mergedAt",
  "ci",
  "ciLabel",
] as const satisfies readonly (keyof ApiBoardLinkedPR)[];

type StoredRelation = { type: string; task?: { _id: unknown } | null };

const pick = (from: Record<string, unknown>, fields: readonly string[]) =>
  Object.fromEntries(fields.map((field) => [field, from[field]]));

export function toBoardTask(task: Record<string, unknown>): Record<string, unknown> {
  const relations = (task.relations ?? []) as StoredRelation[];
  const checklist = (task.checklist ?? []) as { done?: boolean }[];
  const links = (task.linkedPRs ?? []) as Record<string, unknown>[];
  return {
    ...pick(task, COPIED),
    // Not the row whole: one stored without its own _id or updatedAt is given new ones at every read,
    // and the list would never read as unchanged
    linkedPRs: links.map((link) => pick(link, LINK_COPIED)),
    checklist: checklist.map(({ done }) => ({ done: !!done })),
    relations: relations.map(({ type, task: linked }) => ({ type, task: linked ? { _id: linked._id } : null })),
  };
}
