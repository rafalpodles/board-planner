// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import type { ColumnRole } from "@/types";
import type { AnyColumn } from "@/lib/columns";
import type { StatusGroup, TrackerStatus } from "./tracker";

const GROUP_OF_ROLE: Record<ColumnRole, StatusGroup> = {
  backlog: "todo",
  approved: "todo",
  active: "active",
  review: "active",
  blocked: "active",
  done: "done",
};

// Never `approved`: machines take work from there, so only a board owner may point a status at it
const LANDING_ROLES: Record<StatusGroup, ColumnRole[]> = {
  todo: ["backlog"],
  active: ["active", "review"],
  done: ["done"],
};

// Jira's own first, in the languages the import reads: a status such as Cancelled or Blocked says more than the column does
const USUAL_NAMES: Record<StatusGroup, string[]> = {
  todo: ["to do", "open", "backlog", "do zrobienia"],
  active: ["in progress", "w toku"],
  done: ["done", "closed", "resolved", "gotowe", "zamknięte"],
};

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export interface StatusMap {
  /** The column a status lands in, null when the board has none that fits */
  columnFor(status: TrackerStatus): string | null;
  /** Whether a task in `columnId` already says what `status` says */
  agrees(status: TrackerStatus, columnId: string): boolean;
  /** The statuses that say what a column says, by the same map read backwards */
  statusesFor(columnId: string): string[];
  /** The ones of those to move to: of its name, else chosen for it, else the usual ones, and any of them only when there is none */
  targetsFor(columnId: string): string[];
}

export function statusMap(columns: AnyColumn[], statuses: TrackerStatus[], chosen: Record<string, string> = {}): StatusMap {
  const byId = new Map(columns.map((column) => [column.id, column]));

  const specific = (status: TrackerStatus): string | null => {
    const picked = chosen[status.id];
    if (picked && byId.has(picked)) return picked;
    return columns.find((column) => column.role !== "approved" && sameName(column.label, status.name))?.id ?? null;
  };

  const claimed = new Set(statuses.map(specific).filter((id): id is string => id !== null));

  const columnFor = (status: TrackerStatus): string | null =>
    specific(status) ??
    LANDING_ROLES[status.group].map((role) => columns.find((column) => column.role === role)?.id).find(Boolean) ??
    null;

  const fitting = (column: AnyColumn | undefined): TrackerStatus[] => {
    if (!column) return [];
    const exact = statuses.filter((status) => columnFor(status) === column.id);
    return exact.length > 0 ? exact : statuses.filter((status) => status.group === GROUP_OF_ROLE[column.role]);
  };

  return {
    columnFor,
    agrees(status, columnId) {
      if (columnFor(status) === columnId) return true;
      const column = byId.get(columnId);
      if (!column || claimed.has(columnId) || specific(status)) return false;
      return GROUP_OF_ROLE[column.role] === status.group;
    },
    statusesFor: (columnId) => fitting(byId.get(columnId)).map(({ id }) => id),
    targetsFor(columnId) {
      const column = byId.get(columnId);
      const all = fitting(column);
      const best = [
        all.filter((status) => sameName(status.name, column!.label)),
        all.filter((status) => chosen[status.id] === columnId),
        all.filter((status) => USUAL_NAMES[status.group].includes(status.name.trim().toLowerCase())),
        all,
      ].find((some) => some.length > 0);
      return (best ?? []).map(({ id }) => id);
    },
  };
}
