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

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export interface StatusMap {
  /** The column a status lands in, null when the board has none that fits */
  columnFor(status: TrackerStatus): string | null;
  /** Whether a task in `columnId` already says what `status` says */
  agrees(status: TrackerStatus, columnId: string): boolean;
  /** The statuses that say what a column says, by the same map read backwards */
  statusesFor(columnId: string): string[];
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

  return {
    columnFor,
    agrees(status, columnId) {
      if (columnFor(status) === columnId) return true;
      const column = byId.get(columnId);
      if (!column || claimed.has(columnId) || specific(status)) return false;
      return GROUP_OF_ROLE[column.role] === status.group;
    },
    statusesFor(columnId) {
      const column = byId.get(columnId);
      if (!column) return [];
      const exact = statuses.filter((status) => columnFor(status) === columnId);
      const fitting = exact.length > 0 ? exact : statuses.filter((status) => status.group === GROUP_OF_ROLE[column.role]);
      return fitting.map(({ id }) => id);
    },
  };
}
