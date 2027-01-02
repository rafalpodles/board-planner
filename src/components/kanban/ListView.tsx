"use client";

import { assigneeOptions } from "@/components/tasks/detail/assignee-display";
import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import {
  ApiProjectCategory,
  ApiProjectColumn,
  ApiSprint,
  ApiBoardTask,
  ApiCustomField,
  ApiUserSummary,
  PRIORITY_LABELS,
  SortDir,
  SortField,
  SortKey,
  defaultSortDir,
} from "@/types";
import { BUILT_IN_COLUMNS, ListColumnId, isColumnVisible, listColumns as projectListColumns } from "@/lib/list-columns";
import { fieldCellText, orderedOptions } from "@/lib/custom-fields";
import { avatarStyle } from "@/lib/avatar-color";
import { effectiveColumns } from "@/lib/columns";
import { CopyTaskLink } from "@/components/tasks/CopyTaskLink";
import {
  DndContext,
  DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { reorderedIds } from "@/lib/reorder";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { Combobox, ComboboxOption } from "@/components/ui/Combobox";
import { categoryColor, categoryTint } from "@/lib/category-colors";
import { timeAgo } from "@/lib/time";
import { daysUntil, dueDateClass, formatDateOnly } from "@/lib/date-only";
import { RunDot } from "@/components/kanban/RunDot";
import { ActivityLine } from "@/components/kanban/ActivityLine";
import { activityReader } from "@/lib/task-activity";
import { HoldLabel } from "@/components/tasks/HoldLabel";
import { PullRequestBadge } from "@/components/tasks/PullRequestBadge";
import { TaskGroup } from "@/lib/task-grouping";
import { ArrowDown, ArrowUp, ChevronRight, GripVertical, Square, SquareCheck } from "lucide-react";

interface ListViewProps {
  tasks: ApiBoardTask[];
  projectKey: string;
  projectId?: string;
  sprints?: ApiSprint[];
  categories?: ApiProjectCategory[];
  columns?: ApiProjectColumn[];
  focusedIndex?: number;
  selectedTasks?: Set<string>;
  selectionMode?: boolean;
  /** Owned by the board page, so this and the filter bar cannot disagree */
  sortField?: SortKey;
  sortDir?: SortDir;
  onSortChange?: (field: SortKey, dir: SortDir) => void;
  hiddenColumns?: ListColumnId[];
  customFields?: ApiCustomField[];
  /** Empty for anyone whose user list failed to load; the cell stays read-only */
  assignableUsers?: ApiUserSummary[];
  onTaskClick: (taskId: string) => void;
  onStatusChange?: (taskId: string, status: string) => void;
  onAssigneeChange?: (taskId: string, username: string) => void | Promise<void>;
  onTaskSelect?: (taskId: string) => void;
  onTaskContextMenu?: (taskId: string, x: number, y: number) => void;
  /** Whether a row offers the menu at all, when the reader may act on some tasks only */
  menuOnTask?: (task: ApiBoardTask) => boolean;
  /** Receives every visible row's id in its new order; only reachable under manual sort */
  onReorder?: (orderedIds: string[]) => void;
  /** Each turns its column into a picker; omit one and that cell stays read-only */
  onPriorityChange?: (taskId: string, priority: string) => void;
  onCategoryChange?: (taskId: string, category: string) => void;
  onSprintChange?: (taskId: string, sprintId: string | null) => void;
  onFieldChange?: (taskId: string, fieldId: string, value: string | string[]) => void;
  /** While grouped, `tasks` holds the rows that are drawn: collapsed groups are left out */
  groups?: TaskGroup[];
  collapsedGroups?: ReadonlySet<string>;
  onToggleGroup?: (key: string) => void;
  /** Says under each title who or what has the task, or what it waits for, and since when */
  showActivity?: boolean;
}

function initials(fullName: string): string {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "";
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}

function AssigneeAvatar({ fullName, username }: { fullName: string; username?: string }) {
  const label = initials(fullName);
  return (
    <span
      aria-hidden
      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-caption font-semibold ${
        label
          ? "text-text"
          : "border border-dashed border-border text-text-muted"
      }`}
      style={label ? avatarStyle(username || fullName) : undefined}
    >
      {label || "–"}
    </span>
  );
}

interface SortableRowState {
  setNodeRef: (el: HTMLElement | null) => void;
  setHandleRef: (el: HTMLElement | null) => void;
  handleProps: Record<string, unknown>;
  style: React.CSSProperties;
  isDragging: boolean;
}

/**
 * Carries useSortable for one row. A render prop rather than a component per row:
 * the row body needs a dozen values from the list, and threading them through props
 * would be a bigger change than the drag itself.
 */
function SortableRow({
  id,
  disabled,
  children,
}: {
  id: string;
  disabled: boolean;
  children: (state: SortableRowState) => React.ReactNode;
}) {
  const { setNodeRef, setActivatorNodeRef, attributes, listeners, transform, transition, isDragging } =
    useSortable({ id, disabled });

  return children({
    setNodeRef,
    setHandleRef: setActivatorNodeRef,
    handleProps: { ...attributes, ...listeners },
    style: {
      transform: CSS.Transform.toString(transform),
      transition,
      ...(isDragging ? { position: "relative", zIndex: 1, opacity: 0.85 } : {}),
    },
    isDragging,
  });
}

const PRIORITY_OPTIONS: ComboboxOption[] = Object.entries(PRIORITY_LABELS).map(
  ([value, label]) => ({ value, label })
);

/**
 * A cell whose value comes from a fixed set. Without a handler it renders exactly
 * what it did before, so a column the caller cannot write stays read-only rather
 * than offering a picker that would fail.
 */
function EnumCell({
  value,
  options,
  label,
  onChange,
  children,
}: {
  value: string;
  options: ComboboxOption[];
  label: string;
  onChange?: (next: string) => void;
  children: React.ReactNode;
}) {
  if (!onChange || options.length === 0) return <>{children}</>;
  return (
    <Combobox
      value={value}
      options={options}
      onChange={onChange}
      label={label}
      triggerClassName="w-full rounded"
    >
      {() => children}
    </Combobox>
  );
}

function MultiEnumCell({
  value,
  options,
  label,
  onChange,
  children,
}: {
  value: string[];
  options: ComboboxOption[];
  label: string;
  onChange?: (next: string[]) => void;
  children: React.ReactNode;
}) {
  if (!onChange || options.length === 0) return <>{children}</>;
  return (
    <Combobox
      multiple
      value={value}
      options={options}
      onChange={onChange}
      label={label}
      emptyOption="Clear All"
      triggerClassName="w-full rounded text-left"
    >
      {() => children}
    </Combobox>
  );
}

function sprintTiming(sprint: ApiSprint): "active" | "past" | "upcoming" {
  if (daysUntil(sprint.endDate) < 0) return "past";
  if (daysUntil(sprint.startDate) > 0) return "upcoming";
  return "active";
}

export function ListView({
  tasks,
  projectKey,
  projectId,
  sprints = [],
  categories = [],
  columns,
  focusedIndex = -1,
  selectedTasks,
  selectionMode,
  sortField = "manual",
  sortDir = "asc",
  onSortChange,
  hiddenColumns = [],
  assignableUsers = [],
  onTaskClick,
  onStatusChange,
  onAssigneeChange,
  onTaskSelect,
  onTaskContextMenu,
  menuOnTask,
  onReorder,
  onPriorityChange,
  onCategoryChange,
  onSprintChange,
  onFieldChange,
  customFields = [],
  groups,
  collapsedGroups,
  onToggleGroup,
  showActivity = false,
}: ListViewProps) {
  const selectionActive = selectionMode || (selectedTasks?.size ?? 0) > 0;
  const show = (id: ListColumnId) => isColumnVisible(id, hiddenColumns);
  const fieldColumns = useMemo(
    () => projectListColumns(customFields).filter((c) => c.field && show(c.id)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [customFields, hiddenColumns]
  );
  const rowRefs = useRef<(HTMLTableRowElement | null)[]>([]);
  const sprintById = useMemo(
    () => new Map(sprints.map((s) => [s._id, s])),
    [sprints],
  );
  const listColumns = useMemo(() => effectiveColumns(columns), [columns]);
  const activityOf = useMemo(() => (showActivity ? activityReader(columns) : null), [showActivity, columns]);
  const columnById = useMemo(
    () => new Map(listColumns.map((c) => [c.id, c])),
    [listColumns],
  );

  useEffect(() => {
    if (focusedIndex >= 0 && rowRefs.current[focusedIndex]) {
      rowRefs.current[focusedIndex]?.scrollIntoView({ block: "nearest" });
    }
  }, [focusedIndex]);

  function handleSort(field: SortKey) {
    if (!onSortChange) return;
    onSortChange(
      field,
      sortField === field
        ? sortDir === "asc"
          ? "desc"
          : "asc"
        : defaultSortDir(field),
    );
  }

  // No local sort: the rows arrive in the order the board page decided
  const sorted = tasks;

  // Any other sort would recompute the order on the next render and throw the drop
  // away, so the handle only appears once the list is showing manual order. The
  // direction matters too: descending manual reverses the rows, which would make a
  // drop reindex them backwards — reachable only from a sort saved before the
  // direction toggle was disabled for manual.
  const grouped = !!groups && groups.length > 0;
  const canReorder =
    !!onReorder && !grouped && sortField === "manual" && sortDir === "asc" && sorted.length > 1;

  const rows = useMemo(() => {
    const indexById = new Map(sorted.map((t, i) => [t._id, i]));
    if (!grouped) return sorted.map((task, index) => ({ kind: "task" as const, task, index }));
    return groups!.flatMap((group) => [
      { kind: "header" as const, group },
      ...(collapsedGroups?.has(group.key)
        ? []
        : group.empty
          ? [{ kind: "empty" as const, group }]
          : group.tasks.map((task) => ({ kind: "task" as const, task, index: indexById.get(task._id) ?? -1 }))),
    ]);
  }, [sorted, grouped, groups, collapsedGroups]);

  const sensors = useSensors(
    // A few pixels of travel before a drag starts, so clicking the grip stays a click
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  function handleDragEnd({ active, over }: DragEndEvent) {
    if (!over) return;
    const next = reorderedIds(
      sorted.map((t) => t._id),
      String(active.id),
      String(over.id),
    );
    if (next) onReorder?.(next);
  }

  function SortHeader({
    label,
    column,
    className,
  }: {
    label: string;
    column: SortKey;
    className?: string;
  }) {
    const active = sortField === column;
    return (
      <th
        // A clickable th is invisible to a keyboard and announces nothing; the
        // button carries the interaction and aria-sort carries the state
        aria-sort={
          active ? (sortDir === "asc" ? "ascending" : "descending") : "none"
        }
        className={`text-left px-2 py-3.5 font-medium sm:py-2 ${className || ""}`}
      >
        <Button
          type="button"
          variant="linkMuted"
          size="sm"
          onClick={() => handleSort(column)}
          aria-label={`Sort by ${label}`}
          className="select-none gap-0.5"
        >
          {label}
          {active &&
            (sortDir === "asc" ? (
              <ArrowUp aria-hidden className="h-3 w-3" />
            ) : (
              <ArrowDown aria-hidden className="h-3 w-3" />
            ))}
        </Button>
      </th>
    );
  }

  if (tasks.length === 0 && !grouped) {
    return null;
  }

  const columnCount =
    2 +
    (canReorder ? 1 : 0) +
    (selectionActive ? 1 : 0) +
    BUILT_IN_COLUMNS.filter((c) => !c.fixed && show(c.id)).length +
    fieldColumns.length;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      // The rows only ever move up and down, and never out of the table
      modifiers={[restrictToVerticalAxis, restrictToParentElement]}
      onDragEnd={handleDragEnd}
    >
    <SortableContext
      items={sorted.map((t) => t._id)}
      strategy={verticalListSortingStrategy}
    >
    <div className="my-4 border border-border rounded-lg overflow-hidden">
      {/* A live horizontal scroller for the first time: until the breakpoint hiding went, a
          display:none cell took no width and there was nothing past the edge. The two guards the
          board's scroller carries come with it — without overscroll-x-contain, panning to the end
          of a row chains into the browser's back gesture */}
      <div className="overflow-x-auto overscroll-x-contain" style={{ WebkitOverflowScrolling: "touch" }}>
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-bg-input text-text-muted text-xs border-b border-border">
              {canReorder && <th className="w-6 px-1 py-2" />}
              {selectionActive && <th className="w-8 px-2 py-2" />}
              <SortHeader label="Key" column="key" />
              <SortHeader label="Title" column="title" />
              {show("status") && (
                <SortHeader
                  label="Status"
                  column="status"
                  className="min-w-28"
                />
              )}
              {show("pr") && (
                <th scope="col" className="px-2 py-2 text-left font-medium">
                  PR
                </th>
              )}
              {show("assignee") && (
                <SortHeader
                  label="Assignee"
                  column="assignee"
                />
              )}
              {show("priority") && (
                <SortHeader
                  label="Priority"
                  column="priority"
                />
              )}
              {show("sprint") && (
                <SortHeader
                  label="Sprint"
                  column="sprint"
                />
              )}
              {show("category") && (
                <SortHeader
                  label="Category"
                  column="category"
                />
              )}
              {show("dueDate") && (
                <SortHeader
                  label="Due"
                  column="dueDate"
                />
              )}
              {show("updatedAt") && (
                <SortHeader
                  label="Updated"
                  column="updatedAt"
                />
              )}
              {fieldColumns.map((column) => (
                <SortHeader
                  key={column.id}
                  label={column.label}
                  column={column.id}
                />
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((entry) => {
              if (entry.kind === "header") {
                const { group } = entry;
                const collapsed = collapsedGroups?.has(group.key) ?? false;
                return (
                  <tr
                    key={`group:${group.key}`}
                    data-testid="list-group-header"
                    data-group-key={group.key}
                    className="border-b border-border bg-bg-input/60"
                  >
                    <td colSpan={columnCount} className="p-0">
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        onClick={() => onToggleGroup?.(group.key)}
                        className="focus-ring-inset sticky left-0 flex min-h-11 items-center gap-2 px-2 py-1.5 text-left text-xs text-text sm:min-h-9"
                      >
                        <ChevronRight
                          aria-hidden
                          className={`h-3 w-3 shrink-0 text-text-muted transition-transform ${collapsed ? "" : "rotate-90"}`}
                        />
                        {group.color && (
                          <span
                            aria-hidden
                            className="h-2.5 w-2.5 shrink-0 rounded-full"
                            style={{ backgroundColor: group.color }}
                          />
                        )}
                        <span className="max-w-[min(24rem,60vw)] truncate font-semibold" title={group.label}>
                          {group.label}
                        </span>
                        <span data-testid="list-group-count" className="text-text-muted">
                          {group.tasks.length}
                        </span>
                      </button>
                    </td>
                  </tr>
                );
              }
              if (entry.kind === "empty") {
                return (
                  <tr key={`empty:${entry.group.key}`} data-testid="list-group-empty" className="border-b border-border last:border-b-0">
                    <td colSpan={columnCount} className="px-7 py-2.5 text-xs text-text-muted">
                      {entry.group.empty}
                    </td>
                  </tr>
                );
              }
              const { task, index } = entry;
              const activity = activityOf?.(task) ?? null;
              const holderTold = !!activity && activity.group !== "waiting";
              const dueDateInfo = task.dueDate
                ? {
                    formatted: formatDateOnly(task.dueDate, { month: "short", day: "numeric" }),
                    color: dueDateClass(task.dueDate),
                  }
                : null;

              const selected = selectedTasks?.has(task._id) ?? false;
              const catColor = categoryColor(categories, task.category);
              const tinted = !selected && index !== focusedIndex && !!catColor;
              const taskKey = `${projectKey}-${task.taskNumber}`;
              const statusLabel =
                columnById.get(task.status)?.label ?? task.status;
              const assigneeName =
                task.assignee && typeof task.assignee === "object"
                  ? task.assignee.fullName
                  : "-";
              const assigneeUsername =
                task.assignee && typeof task.assignee === "object"
                  ? task.assignee.username
                  : undefined;

              return (
                <SortableRow key={task._id} id={task._id} disabled={!canReorder}>
                  {({ setNodeRef, setHandleRef, handleProps, style }) => (
                <tr
                  style={{ ...(tinted ? categoryTint(catColor) : {}), ...style }}
                  ref={(el) => {
                    rowRefs.current[index] = el;
                    setNodeRef(el);
                  }}
                  onClick={(e) => {
                    if (selectionActive || e.ctrlKey || e.metaKey) {
                      e.preventDefault();
                      onTaskSelect?.(task._id);
                    } else {
                      onTaskClick(task._id);
                    }
                  }}
                  onContextMenu={(e) => {
                    if (!onTaskContextMenu || (menuOnTask && !menuOnTask(task))) return;
                    e.preventDefault();
                    onTaskContextMenu(task._id, e.clientX, e.clientY);
                  }}
                  className={`group/row border-b border-border last:border-b-0 transition-colors ${
                    tinted ? "cat-row" : "hover:bg-bg-input/50"
                  } ${task.archivedAt ? "border-dashed saturate-50" : ""} ${selected ? "bg-primary/10" : ""} ${
                    index === focusedIndex
                      ? "ring-2 ring-primary ring-inset bg-primary/5"
                      : ""
                  }`}
                >
                  {canReorder && (
                    <td className="px-1 py-2 align-middle">
                      {/* The handle is the drag source, not the row: the row opens the
                          task on click and carries inline selects that a draggable
                          ancestor would make awkward to operate */}
                      <button
                        type="button"
                        ref={setHandleRef}
                        aria-label={`Reorder ${taskKey}`}
                        title="Drag to reorder"
                        onClick={(e) => e.stopPropagation()}
                        {...handleProps}
                        className="focus-ring flex w-4 cursor-grab touch-none select-none justify-center text-text-muted opacity-0 transition-opacity hover:text-text focus-visible:opacity-100 group-hover/row:opacity-100 active:cursor-grabbing"
                      >
                        <GripVertical aria-hidden className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  )}
                  {selectionActive && (
                    // Clipped to the row: the button's touch area is taller, and would take a tap meant for the next row
                    <td className="overflow-hidden px-2 py-2">
                      <IconButton
                        size="xs"
                        touchTarget="overlay"
                        aria-label={`Select ${taskKey}`}
                        aria-pressed={selected}
                        onClick={(e) => {
                          e.stopPropagation();
                          onTaskSelect?.(task._id);
                        }}
                        className="-my-0.5 align-middle"
                      >
                        {selected ? (
                          <SquareCheck aria-hidden className="h-4 w-4 text-primary" />
                        ) : (
                          <Square aria-hidden className="h-4 w-4" />
                        )}
                      </IconButton>
                    </td>
                  )}
                  <td
                    className="overflow-hidden px-2 py-2 font-mono text-xs text-text-muted max-w-24"
                    title={taskKey}
                  >
                    <span className="flex items-center gap-1.5">
                      <span className="truncate">{taskKey}</span>
                      <CopyTaskLink
                        projectRef={projectKey}
                        taskNumber={task.taskNumber}
                        taskKey={taskKey}
                        className="-m-0.5"
                      />
                      {!holderTold && <RunDot execution={task.execution} />}
                    </span>
                  </td>
                  <td
                    // overflow-hidden on the cell too: the column can be squeezed
                    // narrower than the title's min width, and the div alone would
                    // then paint its overflow across the next cell
                    // The pointer lives on the title alone: the row opens the task,
                    // but a hand over the selects and the drag grip reads as wrong
                    className="px-2 py-2 font-medium w-full min-w-44 lg:min-w-0 max-w-0 overflow-hidden cursor-pointer"
                    title={task.title}
                  >
                    {/* Dropped from lg up, where 6ae1505 chose a squeezed title over a row that
                        scrolls sideways. Below it the choice goes the other way, because the
                        squeeze is worse there: measured with the six default columns, 768 gives a
                        53px title without the floor and a 176px one with it, at the cost of a
                        597px row in a 474px scrollport. From about 900 the floor stops binding —
                        the title is over 176px on its own — so this only decides small screens */}
                    <div className="flex w-full items-center gap-2">
                      {task.archivedAt && (
                        <span
                          data-testid="row-archived"
                          className="shrink-0 rounded bg-bg-input px-1.5 py-0.5 text-caption font-medium text-text-muted"
                        >
                          Archived
                        </span>
                      )}
                      <span data-testid="row-title" className={`truncate ${task.archivedAt ? "text-text-muted" : ""}`}>{task.title}</span>
                    </div>
                    {activity && <ActivityLine task={task} activity={activity} columns={columns} />}
                    {task.hold && !task.execution && !holderTold && <HoldLabel hold={task.hold} where="row" />}
                  </td>
                  {show("status") && (
                    <td className="px-2 py-2">
                      {onStatusChange ? (
                        <Combobox
                          value={task.status}
                          options={listColumns.map((c) => ({
                            value: c.id,
                            label: c.label,
                            color: c.color,
                          }))}
                          onChange={(next) => onStatusChange(task._id, next)}
                          label={`Status for ${taskKey}: ${task.title}`}
                          triggerClassName="w-full rounded"
                        >
                          {(selected) => (
                            <Badge
                              variant="status"
                              value={task.status}
                              color={columnById.get(task.status)?.color}
                              className="w-full"
                            >
                              <span className="truncate" title={statusLabel}>
                                {selected?.label ?? statusLabel}
                              </span>
                            </Badge>
                          )}
                        </Combobox>
                      ) : (
                        <Badge
                          variant="status"
                          value={task.status}
                          color={columnById.get(task.status)?.color}
                          className="w-full"
                        >
                          <span className="truncate" title={statusLabel}>
                            {statusLabel}
                          </span>
                        </Badge>
                      )}
                    </td>
                  )}
                  {show("pr") && (
                    // Capped like every other data cell. Under auto table layout an uncapped one
                    // lets a single task with three pull requests widen the column for the whole
                    // table, and on lg+ the title cell (max-w-0) is what gives up the room.
                    <td className="px-2 py-2 max-w-32">
                      <span className="flex flex-wrap items-center gap-1">
                        {(task.linkedPRs ?? []).map((pr) => (
                          <PullRequestBadge
                            key={`${pr.provider ?? "github"}-${pr.number}`}
                            pr={pr}
                          />
                        ))}
                        {(task.linkedPRs ?? []).length === 0 && (
                          <span className="text-text-muted">-</span>
                        )}
                      </span>
                    </td>
                  )}
                  {show("assignee") && (
                    <td
                      className="px-2 py-2 text-text-muted"
                      title={assigneeName}
                    >
                      {onAssigneeChange && assignableUsers.length > 0 ? (
                        <AssigneeCell
                          task={task}
                          taskKey={taskKey}
                          users={assignableUsers}
                          onChange={onAssigneeChange}
                        />
                      ) : (
                        <AssigneeAvatar
                          fullName={assigneeName === "-" ? "" : assigneeName}
                          username={assigneeUsername}
                        />
                      )}
                    </td>
                  )}
                  {show("priority") && (
                    <td className="px-2 py-2">
                      <EnumCell
                        value={task.priority}
                        options={PRIORITY_OPTIONS}
                        label={`Priority for ${taskKey}: ${task.title}`}
                        onChange={
                          onPriorityChange && ((next) => onPriorityChange(task._id, next))
                        }
                      >
                        <Badge variant="priority" value={task.priority} className="w-full">
                          <span className="truncate">
                            {PRIORITY_LABELS[task.priority] ?? task.priority}
                          </span>
                        </Badge>
                      </EnumCell>
                    </td>
                  )}
                  {show("sprint") && (
                    <td className="px-2 py-2 text-xs max-w-32">
                      <EnumCell
                        value={task.sprint ?? ""}
                        options={[
                          { value: "", label: "No Sprint" },
                          ...sprints.map((s) => ({ value: s._id, label: s.name })),
                        ]}
                        label={`Sprint for ${taskKey}: ${task.title}`}
                        onChange={
                          onSprintChange &&
                          ((next) => onSprintChange(task._id, next || null))
                        }
                      >
                      {(() => {
                        const sprint = task.sprint
                          ? sprintById.get(task.sprint)
                          : undefined;
                        if (!sprint)
                          return <span className="text-text-muted">-</span>;
                        const timing = sprintTiming(sprint);
                        const inner = (
                          <span
                            className={`flex items-center gap-1.5 ${
                              timing === "active"
                                ? "font-medium"
                                : "text-text-muted"
                            }`}
                          >
                            {timing === "active" && (
                              <span className="w-1.5 h-1.5 rounded-full bg-success shrink-0" />
                            )}
                            <span className="truncate" title={sprint.name}>
                              {sprint.name}
                            </span>
                          </span>
                        );
                        // The picker replaces the link to the sprints page: one cell
                        // cannot be both, and changing the sprint is the commoner act
                        if (onSprintChange) return inner;
                        return projectId ? (
                          <Link
                            href={`/projects/${projectId}/sprints`}
                            onClick={(e) => e.stopPropagation()}
                            className="block hover:underline"
                          >
                            {inner}
                          </Link>
                        ) : (
                          inner
                        );
                      })()}
                      </EnumCell>
                    </td>
                  )}
                  {show("category") && (
                    <td className="px-2 py-2 max-w-32">
                      <EnumCell
                        value={task.category}
                        options={categories.map((c) => ({
                          value: c.name,
                          label: c.name,
                          color: c.color,
                        }))}
                        label={`Category for ${taskKey}: ${task.title}`}
                        onChange={
                          onCategoryChange && ((next) => onCategoryChange(task._id, next))
                        }
                      >
                        <Badge
                          variant="category"
                          value={task.category}
                          color={catColor}
                          className="w-full"
                        >
                          <span className="truncate" title={task.category}>
                            {task.category}
                          </span>
                        </Badge>
                      </EnumCell>
                    </td>
                  )}
                  {show("dueDate") && (
                    <td
                      data-testid="list-due"
                      className={`px-2 py-2 text-xs max-w-24 ${dueDateInfo?.color || "text-text-muted"}`}
                    >
                      <div className="truncate">
                        {dueDateInfo?.formatted || "-"}
                      </div>
                    </td>
                  )}
                  {show("updatedAt") && (
                    <td className="px-2 py-2 text-text-muted text-xs whitespace-nowrap">
                      {timeAgo(task.updatedAt)}
                    </td>
                  )}
                  {fieldColumns.map((column) => {
                    const field = column.field!;
                    const text = fieldCellText(task.customFieldValues, field);
                    // orderedOptions, not field.options: it sorts them and gives the
                    // legacy string form the same {id, value, color} shape
                    const options = orderedOptions(field);
                    const raw = task.customFieldValues?.[field._id];
                    // The stored value is the option's id, never its label — the label
                    // is what validateCustomFieldValues rejects
                    const chosen = Array.isArray(raw)
                      ? raw.map(String)
                      : raw === undefined || raw === null || raw === ""
                        ? []
                        : [String(raw)];
                    const choices =
                      field.fieldType === "dropdown"
                        ? [
                            { value: "", label: "-" },
                            ...options.map((o) => ({
                              value: o.id,
                              label: o.value,
                              color: o.color,
                            })),
                          ]
                        : [];
                    const multiChoices =
                      field.fieldType === "multiselect"
                        ? options.map((o) => ({ value: o.id, label: o.value, color: o.color }))
                        : [];
                    const picked = chosen
                      .map((id) => options.find((o) => o.id === id))
                      .filter((o): o is (typeof options)[number] => !!o);
                    return (
                      <td
                        key={column.id}
                        className="px-2 py-2 text-text-muted max-w-32"
                        title={text || undefined}
                      >
                        <MultiEnumCell
                          value={picked.map((o) => o.id)}
                          options={multiChoices}
                          label={`${field.name} for ${taskKey}: ${task.title}`}
                          onChange={
                            onFieldChange &&
                            ((next) => onFieldChange(task._id, field._id, next))
                          }
                        >
                        <EnumCell
                          value={chosen[0] ?? ""}
                          options={choices}
                          label={`${field.name} for ${taskKey}: ${task.title}`}
                          onChange={
                            onFieldChange &&
                            ((next) => onFieldChange(task._id, field._id, next))
                          }
                        >
                          {picked.length > 0 ? (
                            <span className="flex flex-wrap items-center gap-1">
                              {picked.map((option) => (
                                <Badge
                                  key={option.id}
                                  color={option.color}
                                  className="max-w-full"
                                >
                                  <span className="truncate">{option.value}</span>
                                </Badge>
                              ))}
                            </span>
                          ) : (
                            <div className="truncate">{text || "-"}</div>
                          )}
                        </EnumCell>
                        </MultiEnumCell>
                      </td>
                    );
                  })}
                </tr>
                  )}
                </SortableRow>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
    </SortableContext>
    </DndContext>
  );
}

function AssigneeCell({
  task,
  taskKey,
  users,
  onChange,
}: {
  task: ApiBoardTask;
  taskKey: string;
  users: ApiUserSummary[];
  onChange: (taskId: string, username: string) => void | Promise<void>;
}) {
  const [saving, setSaving] = useState(false);
  const cell = useRef<HTMLSpanElement>(null);
  const wasSaving = useRef(false);
  // A browser takes the focus off a button that is disabled, so it goes back unless the reader has moved on
  useEffect(() => {
    if (wasSaving.current && !saving && document.activeElement === document.body) cell.current?.querySelector("button")?.focus();
    wasSaving.current = saving;
  }, [saving]);
  const current =
    task.assignee && typeof task.assignee === "object" ? task.assignee.username : "";

  // Someone assigned before they lost access is still this task's assignee, and a
  // select whose value is absent from its options silently shows the wrong person
  const pickable = assigneeOptions(users, current);
  const options =
    !current || pickable.some((u) => u.username === current)
      ? pickable
      : [...pickable, { _id: current, username: current, fullName: current }];

  const fullName =
    task.assignee && typeof task.assignee === "object" ? task.assignee.fullName : "";

  return (
    <span ref={cell} className="contents">
      <Combobox
        value={current}
        options={[
          { value: "", label: "Unassigned" },
          ...options.map((u) => ({ value: u.username, label: u.fullName })),
        ]}
        onChange={async (next) => {
          setSaving(true);
          try {
            await onChange(task._id, next);
          } finally {
            setSaving(false);
          }
        }}
        label={`Assignee for ${taskKey}: ${task.title}`}
        disabled={saving}
        // The avatar is small and otherwise reads as a static badge; the ring is what
        // says it opens something
        triggerClassName={`rounded-full transition hover:ring-2 hover:ring-primary/40 ${
          saving ? "opacity-50" : ""
        }`}
      >
        {() => <AssigneeAvatar fullName={fullName} username={current} />}
      </Combobox>
    </span>
  );
}
