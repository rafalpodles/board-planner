"use client";

import { useState, useEffect, type CSSProperties, type ReactNode } from "react";
import { useApi } from "@/hooks/use-api";
import { ApiProjectCategory, ApiTask, ApiTaskLink, ApiUserSummary, DependencyType, RunConflict } from "@/types";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { taskPath } from "@/lib/urls";
import { useOpenTask } from "@/hooks/use-open-task";
import { EpicProgress } from "@/components/tasks/EpicProgress";
import { TaskType } from "@/components/tasks/TaskType";
import { Avatar } from "@/components/tasks/detail/atoms";
import { assigneeOptions } from "@/components/tasks/detail/assignee-display";
import { Combobox } from "@/components/ui/Combobox";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { emitBoardRefresh } from "@/lib/board-refresh";

type PickerType = DependencyType | "child_of";

const DEPENDENCY_LABELS: { value: PickerType; label: string }[] = [
  { value: "blocked_by", label: "Blocked by" },
  { value: "relates", label: "Relates to" },
  { value: "duplicates", label: "Duplicates" },
  { value: "parent_of", label: "Parent of" },
  { value: "child_of", label: "Child of" },
];

interface Column {
  id: string;
  label: string;
  color: string;
}

interface TaskLinksProps {
  projectId: string;
  projectKey: string;
  task: ApiTask;
  onChanged: () => void;
  /** The project's columns, so a linked task's status reads as its board label */
  columns?: Column[];
  categories?: ApiProjectCategory[];
  /** Rendered beside "Add dependency" */
  actions?: ReactNode;
  readOnly?: boolean;
  /** Whether the reader may edit another task, which a link stored on that task, or a parent given to it, changes */
  mayEditTask?: (other: { createdBy?: unknown; assignee?: unknown; status: string }) => boolean;
  mayMoveTask?: (other: { createdBy?: unknown; assignee?: unknown; status: string }) => boolean;
  users?: ApiUserSummary[];
}

type Candidate = ApiTaskLink;

const ANY_TASK = () => true;

export function TaskLinks({
  projectId,
  projectKey,
  task,
  onChanged,
  columns = [],
  categories = [],
  actions,
  readOnly = false,
  mayEditTask = ANY_TASK,
  mayMoveTask = ANY_TASK,
  users = [],
}: TaskLinksProps) {
  const api = useApi();
  const openTask = useOpenTask();
  const { toast } = useToast();
  const [allTasks, setAllTasks] = useState<Candidate[]>([]);
  const [showPicker, setShowPicker] = useState(false);
  const [search, setSearch] = useState("");
  const [pickerType, setPickerType] = useState<PickerType>("blocked_by");
  const [heldMove, setHeldMove] = useState<{
    taskKey: string;
    conflict: RunConflict;
    retry: () => Promise<unknown>;
  } | null>(null);
  const [forcingMove, setForcingMove] = useState(false);
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());

  async function whileSaving(id: string, write: () => Promise<void>) {
    setSaving((s) => new Set(s).add(id));
    try {
      await write();
    } finally {
      setSaving((s) => {
        const next = new Set(s);
        next.delete(id);
        return next;
      });
    }
  }

  useEffect(() => {
    if (!showPicker) return;
    api
      .get(`/api/projects/${projectId}/tasks`)
      .then((tasks: ApiTask[]) => {
        setAllTasks(
          tasks
            .filter((t) => t._id !== task._id)
            .map((t) => ({
              _id: t._id,
              taskNumber: t.taskNumber,
              title: t.title,
              status: t.status,
              createdBy: t.createdBy,
            }))
        );
      })
      .catch(() => toast("Failed to load tasks", "error"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showPicker]);

  async function addLink(targetTaskId: string) {
    try {
      if (pickerType === "child_of") {
        await api.post(`/api/projects/${projectId}/tasks/${targetTaskId}/links`, {
          taskId: task._id,
          type: "parent_of",
        });
      } else {
        await api.post(`/api/projects/${projectId}/tasks/${task._id}/links`, {
          taskId: targetTaskId,
          type: pickerType,
        });
      }
      toast("Dependency added", "success");
      setShowPicker(false);
      setSearch("");
      onChanged();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Failed to add dependency", "error");
    }
  }

  // A relation is stored on one end only, so removing it has to ask that end — not always this
  // task. An incoming "Relates to" row lives on the OTHER task's document, and asking this task's
  // own endpoint to drop it was a no-op that still reported success (BP-657). A pair can also hold
  // "relates" from BOTH ends at once — collapsed to one row below — so a removal may have to
  // address both documents, or the row reappears from its surviving direction after the refetch.
  async function removeLink(links: { holderId: string; targetId: string }[], type: DependencyType) {
    try {
      await Promise.all(
        links.map((link) =>
          api.del(`/api/projects/${projectId}/tasks/${link.holderId}/links`, {
            taskId: link.targetId,
            type,
          })
        )
      );
      toast("Dependency removed", "success");
      onChanged();
    } catch {
      toast("Failed to remove dependency", "error");
    }
  }

  async function updateLinked(linked: ApiTaskLink, change: { assignee?: string | null; category?: string }) {
    await whileSaving(linked._id, async () => {
      try {
        await api.put(`/api/projects/${projectId}/tasks/${linked._id}`, change);
        emitBoardRefresh(projectId);
      } catch (err) {
        toast(err instanceof Error ? err.message : "Failed to update task", "error");
      }
      onChanged();
    });
  }

  async function moveLinked(linked: ApiTaskLink, status: string) {
    const patch = (force?: boolean) =>
      api.patch(`/api/projects/${projectId}/tasks/${linked._id}/status`, {
        status,
        ...(force ? { force: true } : {}),
      });
    await whileSaving(linked._id, async () => {
      try {
        await patch();
        emitBoardRefresh(projectId);
      } catch (err) {
        const failure = err as { status?: number; body?: { runConflict?: RunConflict } };
        if (failure?.status === 409 && failure.body?.runConflict) {
          setHeldMove({
            taskKey: `${projectKey}-${linked.taskNumber}`,
            conflict: failure.body.runConflict,
            retry: () => patch(true),
          });
          return;
        }
        toast(err instanceof Error ? err.message : "Failed to update status", "error");
      }
      onChanged();
    });
  }

  async function forceHeldMove() {
    if (!heldMove) return;
    const pending = heldMove;
    setForcingMove(true);
    try {
      await pending.retry();
      emitBoardRefresh(projectId);
      toast(`${pending.taskKey} taken from the worker`, "success");
    } catch {
      toast("Failed to update status", "error");
    } finally {
      setForcingMove(false);
      setHeldMove(null);
    }
    onChanged();
  }

  function rowControls(linked: ApiTaskLink) {
    const editable = !linked.archivedAt && mayEditTask(linked);
    const movable = !linked.archivedAt && mayMoveTask(linked);
    const key = `${projectKey}-${linked.taskNumber}`;
    const busy = saving.has(linked._id);
    return {
      archived: !!linked.archivedAt,
      category: linked.category ? (
        editable && categories.length > 0 ? (
          <TypePicker
            taskKey={key}
            category={linked.category}
            categories={categories}
            disabled={busy}
            onChange={(category) => updateLinked(linked, { category })}
          />
        ) : (
          <TaskType
            category={linked.category}
            categories={categories}
            className="text-[11px] text-text-muted sm:max-w-[8rem] sm:shrink-0"
            data-testid="link-type"
          />
        )
      ) : null,
      status: movable && columns.length > 0 ? (
        <StatusPicker
          taskKey={key}
          status={linked.status}
          columns={columns}
          disabled={busy}
          onChange={(status) => moveLinked(linked, status)}
        />
      ) : (
        statusChip(linked.status)
      ),
      assignee: editable ? (
        <AssigneePicker
          taskKey={key}
          assignee={linked.assignee}
          users={users}
          disabled={busy}
          onChange={(assignee) => updateLinked(linked, { assignee })}
        />
      ) : (
        <LinkAssignee user={linked.assignee} />
      ),
    };
  }

  function navigateToTask(taskNumber: number) {
    openTask(taskPath(projectId, taskNumber));
  }

  const blockedBy = task.blockedBy || [];
  const blocking = task.blocking || [];
  const relations = task.relations || [];
  const relatedFrom = task.relatedFrom || [];
  // "relates" is symmetric, so an incoming link belongs in the same list — but a pair can hold it
  // from BOTH directions at once (pre-existing data, or written through MCP, which documents that
  // both sides may coexist), and rendering both was two rows for one relationship sharing one React
  // key (BP-657). Collapsed by task id into one row that carries EVERY backing link, not just one:
  // removing a row addresses every document behind it, or the row would reappear from whichever
  // direction survived the first click, reporting a removal that only half happened.
  const relatesToById = new Map<
    string,
    { task: ApiTaskLink; type: "relates"; links: { holderId: string; targetId: string }[] }
  >();
  for (const r of relatedFrom.filter((r) => r.type === "relates")) {
    const link = { holderId: r.task._id, targetId: task._id };
    const existing = relatesToById.get(r.task._id);
    if (existing) existing.links.push(link);
    else relatesToById.set(r.task._id, { task: r.task, type: "relates", links: [link] });
  }
  for (const r of relations.filter((r) => r.type === "relates")) {
    const link = { holderId: task._id, targetId: r.task._id };
    const existing = relatesToById.get(r.task._id);
    if (existing) existing.links.push(link);
    else relatesToById.set(r.task._id, { task: r.task, type: "relates", links: [link] });
  }
  const relatesTo = [...relatesToById.values()];
  const duplicates = relations
    .filter((r) => r.type === "duplicates")
    .map((r) => ({ ...r, links: [{ holderId: task._id, targetId: r.task._id }] }));
  const duplicatedBy = relatedFrom
    .filter((r) => r.type === "duplicates")
    .map((r) => ({ ...r, links: [{ holderId: r.task._id, targetId: task._id }] }));
  const children = relations
    .filter((r) => r.type === "parent_of")
    .map((r) => ({ ...r, links: [{ holderId: task._id, targetId: r.task._id }] }));
  const parents = relatedFrom
    .filter((r) => r.type === "parent_of")
    .map((r) => ({ ...r, links: [{ holderId: r.task._id, targetId: task._id }] }));
  const linkedIds = new Set([
    ...blockedBy.map((t) => t._id),
    ...relations.map((r) => r.task._id),
    // Also excludes what the OTHER end already relates to this task — "duplicates" is deliberately
    // not folded in here: A-duplicates-B and B-duplicates-A are different claims about which side
    // is the original, so both existing independently is not the bug this guards against (BP-691).
    ...relatedFrom.filter((r) => r.type === "relates").map((r) => r.task._id),
  ]);
  const parentIds = new Set(parents.map((r) => r.task._id));
  const mayRemove = (links: { holderId: string }[], other: ApiTaskLink) =>
    !readOnly && links.every((link) => link.holderId === task._id || mayEditTask(other));

  const filteredTasks = allTasks.filter((t) => {
    if (linkedIds.has(t._id)) return false;
    if ((pickerType === "child_of" || pickerType === "parent_of") && parentIds.has(t._id)) return false;
    if ((pickerType === "child_of" || pickerType === "parent_of") && !mayEditTask(t)) return false;
    if (!search) return true;
    const q = search.toLowerCase();
    return (
      t.title.toLowerCase().includes(q) ||
      `${projectKey}-${t.taskNumber}`.toLowerCase().includes(q)
    );
  });

  const isEmpty =
    blockedBy.length === 0 &&
    blocking.length === 0 &&
    relatesTo.length === 0 &&
    duplicates.length === 0 &&
    duplicatedBy.length === 0 &&
    children.length === 0 &&
    parents.length === 0;

  function statusChip(status: string) {
    const column = columns.find((c) => c.id === status);
    return (
      <span
        className="chip chip-custom shrink-0 rounded px-2 py-0.5 text-[11px] font-medium"
        style={{ "--chip": column?.color || "var(--color-text-muted)" } as CSSProperties}
      >
        {column?.label || status}
      </span>
    );
  }

  if (isEmpty && readOnly) return null;

  if (isEmpty && !showPicker) {
    return (
      <div className="flex flex-wrap items-center gap-4">
        <AddDependencyButton onClick={() => setShowPicker(true)} />
        {actions}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {blockedBy.length > 0 && (
        <div>
          <h4 className="text-xs font-medium text-text-muted mb-1">
            Blocked by
          </h4>
          <div className="space-y-1.5">
            {blockedBy.map((t) => (
              <LinkRow
                key={t._id}
                taskKey={`${projectKey}-${t.taskNumber}`}
                title={t.title}
                {...rowControls(t)}
                onOpen={() => navigateToTask(t.taskNumber)}
                onRemove={
                  readOnly
                    ? undefined
                    : () => removeLink([{ holderId: task._id, targetId: t._id }], "blocked_by")
                }
              />
            ))}
          </div>
        </div>
      )}

      {blocking.length > 0 && (
        <div>
          <h4 className="text-xs font-medium text-text-muted mb-1">
            Is blocking
          </h4>
          <div className="space-y-1.5">
            {blocking.map((t) => (
              <LinkRow
                key={t._id}
                taskKey={`${projectKey}-${t.taskNumber}`}
                title={t.title}
                {...rowControls(t)}
                onOpen={() => navigateToTask(t.taskNumber)}
              />
            ))}
          </div>
        </div>
      )}

      {([
        { heading: "Relates to", items: relatesTo, removable: true, type: "relates" as DependencyType },
        { heading: "Duplicates", items: duplicates, removable: true, type: "duplicates" as DependencyType },
        { heading: "Duplicated by", items: duplicatedBy, removable: false, type: "duplicates" as DependencyType },
        { heading: "Children", items: children, removable: true, type: "parent_of" as DependencyType },
        { heading: "Parent", items: parents, removable: true, type: "parent_of" as DependencyType },
      ] as const).map((section) =>
        section.items.length === 0 ? null : (
          <div key={section.heading}>
            <h4 className="text-xs font-medium text-text-muted mb-1">{section.heading}</h4>
            {section.heading === "Children" && task.progress && task.progress.total > 0 && (
              <EpicProgress progress={task.progress} className="mb-2" />
            )}
            <div className="space-y-1.5">
              {section.items.map((r) => (
                <LinkRow
                  key={`${section.heading}-${r.task._id}`}
                  taskKey={`${projectKey}-${r.task.taskNumber}`}
                  title={r.task.title}
                  {...rowControls(r.task)}
                  onOpen={() => navigateToTask(r.task.taskNumber)}
                  onRemove={
                    section.removable && mayRemove(r.links, r.task) ? () => removeLink(r.links, section.type) : undefined
                  }
                />
              ))}
            </div>
          </div>
        )
      )}

      {readOnly ? null : showPicker ? (
        <div className="border border-border rounded-lg p-2 space-y-2">
          <select
            aria-label="Link type"
            value={pickerType}
            onChange={(e) => setPickerType(e.target.value as PickerType)}
            className="focus-ring w-full bg-bg-input border border-border rounded px-2 py-1 text-sm cursor-pointer"
          >
            {DEPENDENCY_LABELS.map((d) => (
              <option key={d.value} value={d.value}>
                {d.label}
              </option>
            ))}
          </select>
          <input
            type="text"
            // A placeholder is not a name, and it is gone the moment somebody types.
            // "to link" rather than the placeholder's bare "Search tasks": the shell's own search
            // is called "Search tasks and projects", and two boxes whose names are prefixes of
            // each other are ambiguous by voice and to any substring locator.
            aria-label="Search tasks to link"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search tasks..."
            className="focus-ring w-full bg-bg-input border border-border rounded px-2 py-1 text-sm"
            autoFocus
          />
          <div className="max-h-40 overflow-y-auto space-y-1">
            {filteredTasks.map((t) => (
              <button
                key={t._id}
                onClick={() => addLink(t._id)}
                className="w-full text-left flex items-center gap-2 text-sm px-2 py-1 rounded hover:bg-bg-input transition-colors"
              >
                <span className="font-mono text-xs text-text-muted">
                  {projectKey}-{t.taskNumber}
                </span>
                <span className="truncate">{t.title}</span>
              </button>
            ))}
            {filteredTasks.length === 0 && (
              <p className="text-xs text-text-muted px-2 py-1">
                No tasks found
              </p>
            )}
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setShowPicker(false);
              setSearch("");
            }}
          >
            Cancel
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-4">
          <AddDependencyButton onClick={() => setShowPicker(true)} />
          {actions}
        </div>
      )}

      <ConfirmDialog
        open={!!heldMove}
        onClose={() => setHeldMove(null)}
        onConfirm={forceHeldMove}
        loading={forcingMove}
        loadingLabel="Moving..."
        title="This task is being executed"
        message={
          heldMove
            ? `${heldMove.taskKey} is being executed by ${heldMove.conflict.workerName || heldMove.conflict.workerId || "a worker"} (phase ${heldMove.conflict.phase}). Moving it takes the task off that worker and its work is lost.`
            : ""
        }
        confirmLabel="Move anyway"
      />
    </div>
  );
}

function AddDependencyButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="focus-ring rounded text-sm text-text-muted transition-colors hover:text-text"
    >
      + Add dependency
    </button>
  );
}

interface LinkRowProps {
  taskKey: string;
  title: string;
  archived?: boolean;
  category?: ReactNode;
  assignee?: ReactNode;
  status: ReactNode;
  onOpen: () => void;
  onRemove?: () => void;
}

function LinkAssignee({ user }: { user: ApiTaskLink["assignee"] }) {
  const name = user ? user.fullName || user.username : "Unassigned";
  return (
    <span data-testid="link-assignee" title={name} className="flex shrink-0 items-center">
      <Avatar name={user?.fullName || user?.username} username={user?.username} size={20} />
      <span className="sr-only">{name}</span>
    </span>
  );
}

function AssigneePicker({
  taskKey,
  assignee,
  users,
  disabled,
  onChange,
}: {
  taskKey: string;
  assignee: ApiTaskLink["assignee"];
  users: ApiUserSummary[];
  disabled?: boolean;
  onChange: (username: string | null) => void;
}) {
  const current = assignee?.username ?? "";
  const pickable = assigneeOptions(users, current);
  const offered =
    assignee && !pickable.some((u) => u.username === assignee.username)
      ? [...pickable, { _id: assignee._id, username: assignee.username, fullName: assignee.fullName }]
      : pickable;
  const name = assignee ? assignee.fullName || assignee.username : "Unassigned";
  return (
    <span data-testid="link-assignee" title={name} className="flex shrink-0">
      <Combobox
        label={`Assignee of ${taskKey}: ${name}`}
        value={current}
        disabled={disabled}
        emptyOption="Unassigned"
        options={offered.map((user) => ({
          value: user.username,
          label: user.fullName || user.username,
          adornment: <Avatar name={user.fullName || user.username} username={user.username} size={20} />,
        }))}
        onChange={(username) => {
          if (username !== current) onChange(username || null);
        }}
        triggerClassName="flex items-center rounded-full"
      >
        {() => (
          <Avatar
            name={assignee?.fullName || assignee?.username}
            username={assignee?.username}
            size={20}
            className={assignee ? "" : "transition-colors hover:border-text-muted"}
          />
        )}
      </Combobox>
    </span>
  );
}

function StatusPicker({
  taskKey,
  status,
  columns,
  disabled,
  onChange,
}: {
  taskKey: string;
  status: string;
  columns: Column[];
  disabled?: boolean;
  onChange: (status: string) => void;
}) {
  const column = columns.find((c) => c.id === status);
  return (
    <Combobox
      label={`Status of ${taskKey}: ${column?.label || status}`}
      value={status}
      disabled={disabled}
      options={columns.map((c) => ({ value: c.id, label: c.label, color: c.color }))}
      onChange={(next) => {
        if (next !== status) onChange(next);
      }}
      triggerClassName="shrink-0 rounded"
    >
      {() => (
        <span
          className="chip chip-custom flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium"
          style={{ "--chip": column?.color || "var(--color-text-muted)" } as CSSProperties}
        >
          {column?.label || status}
          <span aria-hidden className="text-[9px] opacity-60">
            ▾
          </span>
        </span>
      )}
    </Combobox>
  );
}

function TypePicker({
  taskKey,
  category,
  categories,
  disabled,
  onChange,
}: {
  taskKey: string;
  category: string;
  categories: ApiProjectCategory[];
  disabled?: boolean;
  onChange: (category: string) => void;
}) {
  const offered: { name: string; color?: string }[] = categories.some((c) => c.name === category)
    ? categories
    : [...categories, { name: category }];
  return (
    <span className="flex min-w-0 sm:max-w-[8rem] sm:shrink-0">
      <Combobox
        label={`Type of ${taskKey}: ${category}`}
        value={category}
        disabled={disabled}
        options={offered.map((c) => ({ value: c.name, label: c.name, color: c.color }))}
        onChange={(next) => {
          if (next !== category) onChange(next);
        }}
        triggerClassName="min-w-0 rounded text-left"
      >
        {() => (
          <TaskType
            category={category}
            categories={categories}
            className="text-[11px] text-text-muted hover:text-text"
            data-testid="link-type"
          />
        )}
      </Combobox>
    </span>
  );
}

function LinkRow({
  taskKey,
  title,
  archived,
  category,
  status,
  assignee,
  onOpen,
  onRemove,
}: LinkRowProps) {
  return (
    <div className="@container group flex items-center gap-3 rounded-lg border border-border bg-bg-input/40 px-3 py-2.5 text-sm">
      <button
        type="button"
        onClick={onOpen}
        className="focus-ring shrink-0 rounded font-mono text-xs text-primary hover:underline"
      >
        {taskKey}
      </button>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-3">
        <span className={`min-w-0 truncate sm:flex-1 ${archived ? "text-text-muted" : ""}`}>{title}</span>
        {category}
      </span>
      {archived && (
        <span
          data-testid="link-archived"
          className="shrink-0 rounded bg-bg-input px-1.5 py-0.5 text-[11px] font-medium text-text-muted"
        >
          Archived
        </span>
      )}
      {assignee}
      {status}
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Unlink ${taskKey}`}
          className="focus-ring shrink-0 rounded px-1 text-text-muted transition-opacity hover:text-danger focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:hover)]:opacity-0"
        >
          &times;
        </button>
      )}
    </div>
  );
}
