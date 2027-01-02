"use client";

import { holds, mayOnTask } from "@/lib/permissions";
import { taskStanding } from "@/lib/task-standing";
import { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { ProjectBoard } from "@/hooks/use-project-board";
import { ApiSavedView, ApiBoardTask, BOARD_SORT_FIELDS, LIST_SORT_FIELDS, SortKey, SortDir } from "@/types";
import { effectiveColumns } from "@/lib/columns";
import { GroupBy, flattenGroups, groupTasks, laneGroupBy, sanitizeGroupBy } from "@/lib/task-grouping";
import { ListColumnId } from "@/lib/list-columns";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Board } from "@/components/kanban/Board";
import { BoardFilters, FilterMeta } from "@/components/kanban/BoardFilters";
import { BulkMoveRefused, MoveQuestionDialog } from "@/components/tasks/RefusedMove";
import { TaskContextMenu } from "@/components/kanban/TaskContextMenu";
import { ListView } from "@/components/kanban/ListView";
import { Button } from "@/components/ui/Button";
import { nowView } from "@/lib/now-view";
import { useToast } from "@/components/ui/Toast";
import { ShortcutHelp } from "@/components/ui/ShortcutHelp";
import { openLayerCount } from "@/lib/focus-trap";
import { isTypingTarget, ownsItsKeys } from "@/lib/keyboard-scope";
import { taskPath } from "@/lib/urls";
import { NewTaskModal } from "@/components/tasks/NewTaskModal";
import { Loading } from "@/components/ui/Spinner";
import { ClipboardList } from "lucide-react";

interface ProjectBoardViewProps {
  board: ProjectBoard;
  readOnly?: boolean;
  // Omit for the project's own default; pass null to render nothing instead
  emptyState?: ReactNode;
  // Overrides board.viewMode for this render and disables the "v" toggle. For a host
  // page that renders no view switcher of its own, so a stored "list" preference from
  // elsewhere can't strand it with no way back.
  pinViewMode?: "board" | "list";
  // How a saved view's sprint scope is applied: the address owns it, so the page does
  onScopeChange?: (scope: string) => void;
}

const inListBody = (el: EventTarget | null) => !!(el as HTMLElement | null)?.closest?.("tbody");

export function ProjectBoardView({
  board,
  readOnly: readOnlyHere = false,
  emptyState,
  pinViewMode,
  onScopeChange,
}: ProjectBoardViewProps) {
  const { projectId } = useParams<{ projectId: string }>();
  const router = useRouter();
  const api = useApi();
  const { user } = useAuth();
  const { toast } = useToast();

  const {
    project,
    tasks,
    sprints,
    assignableUsers,
    scope,
    loadedScope,
    viewMode: boardViewMode,
    setViewMode,
    showNewTask,
    setShowNewTask,
    selectedTasks,
    setSelectedTasks,
    selectionMode,
    setSelectionMode,
    confirmBulkDelete,
    setConfirmBulkDelete,
    bulkDeleting,
    confirmContextDelete,
    setConfirmContextDelete,
    deleting,
    moveQuestions,
    bulkMoveResult,
    setBulkMoveResult,
    heldDelete,
    setHeldDelete,
    forceHeldDelete,
    showArchived,
    setShowArchived,
    heldArchive,
    setHeldArchive,
    forceHeldArchive,
    handleContextArchive,
    handleContextRestore,
    handleBulkArchive,
    forcing,
    reload,
    applySprintChange,
    patchTask,
    handleStatusChange,
    handleTaskDrop,
    handleReorder,
    handleBulkMove,
    handleBulkSprint,
    handleBulkDelete,
    handleAssigneeChange,
    handleFieldValueChange,
    handleRowSprintChange,
    handleContextDuplicate,
    handleContextDelete,
  } = board;
  const readOnly = readOnlyHere || !holds(project, "task.edit") || !holds(project, "task.move");
  const mayCreate = !readOnlyHere && holds(project, "task.create");
  const held = project?.permissions ?? [];
  const mayOn = (task: ApiBoardTask) => {
    const standing = taskStanding(project, task, user?._id);
    return {
      edit: mayOnTask(held, "edit", standing),
      move: mayOnTask(held, "move", standing),
      archive: mayOnTask(held, "archive", standing),
      delete: mayOnTask(held, "delete", standing),
    };
  };
  const actsOnTheirOwn =
    !readOnlyHere &&
    (holds(project, "task.edit.own") || holds(project, "task.edit.assigned") || holds(project, "task.delete.own"));
  const menuOnTask = (task: ApiBoardTask) => Object.values(mayOn(task)).some(Boolean);
  const menuAllowed = !readOnly || actsOnTheirOwn;
  const contextDeleteTask = confirmContextDelete ? tasks.find((t) => t._id === confirmContextDelete) : undefined;
  const openMenu = (taskId: string, x: number, y: number) => {
    const task = tasks.find((t) => t._id === taskId);
    if (task && menuOnTask(task)) setContextMenu({ taskId, x, y });
  };

  const viewMode = pinViewMode ?? boardViewMode;

  const [filteredTasks, setFilteredTasks] = useState<ApiBoardTask[]>([]);
  const [filterMeta, setFilterMeta] = useState<FilterMeta | null>(null);
  const [contextMenu, setContextMenu] = useState<{ taskId: string; x: number; y: number } | null>(null);
  // One owner for both views: the filter bar's dropdown and the list's column
  // headers set the same value, and it survives switching between them
  const [sortField, setSortField] = useState<SortKey>("manual");
  const [sortDir, setSortDir] = useState<SortDir>("asc");
  const [hiddenColumns, setHiddenColumns] = useState<ListColumnId[]>([]);
  const [pendingView, setPendingView] = useState<ApiSavedView | null>(null);
  const viewParamHandled = useRef(false);
  const [groupBy, setGroupBy] = useState<GroupBy>("");
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(new Set());
  const [showShortcutHelp, setShowShortcutHelp] = useState(false);
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  const focusedPlace = useRef(-1);

  const openTask = useCallback(
    (id: string) => {
      const task = tasks.find((t) => t._id === id);
      if (task) router.push(taskPath(projectId, task.taskNumber));
    },
    [tasks, router, projectId]
  );

  const sortContext = useMemo(
    () => ({
      statusOrder: new Map(effectiveColumns(project?.columns).map((c, i) => [c.id, i])),
      sprintById: new Map(sprints.map((sp) => [sp._id, sp])),
      fieldById: new Map((project?.customFields || []).map((f) => [f._id, f])),
    }),
    [project?.columns, project?.customFields, sprints]
  );

  // A link to ?new=1 from the setup guide arrives as a soft navigation on this very page, so the
  // address is watched, not read once on mount
  const wantsNewTask = useSearchParams()?.get("new") === "1";
  useEffect(() => {
    if (!wantsNewTask || !mayCreate) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("new");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    setShowNewTask(true);
  }, [wantsNewTask, mayCreate, setShowNewTask]);

  useEffect(() => {
    if (pinViewMode || viewParamHandled.current) return;
    const url = new URL(window.location.href);
    const wanted = url.searchParams.get("view");
    // Now hides the board's own fields by name, so it waits for them
    if (!wanted || (wanted === "now" && !project)) return;
    viewParamHandled.current = true;
    // Native, not router.replace: this page sits under an @modal parallel route
    url.searchParams.delete("view");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    if (wanted === "now") {
      setPendingView(nowView(project?.customFields));
      return;
    }
    api
      .get(`/api/projects/${projectId}/views`)
      .then((all) => {
        const hit = (all as ApiSavedView[]).find((v) => v._id === wanted);
        if (hit) setPendingView(hit);
        else toast("That view is gone, or is not shared with you", "error");
      })
      .catch(() => toast("That view could not be opened", "error"));
  }, [api, project, projectId, pinViewMode, toast]);

  function viewApplied(view: ApiSavedView) {
    if (!pinViewMode) setViewMode(view.viewMode);
    const known =
      view.sprintScope === "all" ||
      view.sprintScope === "backlog" ||
      sprints.some((s) => s._id === view.sprintScope);
    const next = known ? view.sprintScope : "all";
    if (next !== scope) onScopeChange?.(next);
  }

  const customFieldList = project?.customFields;
  useEffect(() => {
    setGroupBy((current) => sanitizeGroupBy(current, customFieldList ?? []));
  }, [customFieldList]);

  // The board draws rows for the three choices it can lay out, and not on a page that pins its view
  const rowsBy = viewMode === "board" && !pinViewMode ? laneGroupBy(groupBy) : "";
  const activityFilter = filterMeta?.activity ?? "";
  const filtered = !!filterMeta?.narrowed;
  const narrowed = filtered || (scope ?? "all") !== "all";
  const groups = useMemo(
    () =>
      viewMode === "list" || rowsBy
        ? groupTasks(filteredTasks, viewMode === "list" ? groupBy : rowsBy, {
            activity: activityFilter,
            narrowed,
            columns: project?.columns,
            categories: project?.categories,
            customFields: project?.customFields,
          })
        : [],
    [viewMode, rowsBy, filteredTasks, groupBy, activityFilter, narrowed, project?.columns, project?.categories, project?.customFields]
  );
  // Nothing but the activity filter at work: its empty groups say more than "no tasks match" does
  const onlyActivity = groupBy === "activity" && !!activityFilter && !filtered;
  const listTasks = useMemo(
    () => (groups.length > 0 ? flattenGroups(groups, collapsedGroups) : filteredTasks),
    [groups, collapsedGroups, filteredTasks]
  );

  const focusedTaskIndex = focusedTaskId === null ? -1 : listTasks.findIndex((t) => t._id === focusedTaskId);
  useEffect(() => {
    if (focusedTaskId === null || focusedTaskIndex >= 0) focusedPlace.current = focusedTaskIndex;
  }, [focusedTaskId, focusedTaskIndex]);

  function changeGroupBy(next: GroupBy) {
    setGroupBy(next);
    setCollapsedGroups(new Set());
    setFocusedTaskId(null);
  }

  function toggleGroup(key: string) {
    const group = groups.find((g) => g.key === key);
    if (group && !collapsedGroups.has(key)) {
      const hidden = new Set(group.tasks.map((t) => t._id));
      setSelectedTasks((prev) =>
        [...prev].some((id) => hidden.has(id)) ? new Set([...prev].filter((id) => !hidden.has(id))) : prev
      );
    }
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    setFocusedTaskId(null);
  }

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (isTypingTarget(e.target)) return;
      // BP-654: a non-modal panel — the PM chat — is on screen without being a layer, so the check
      // below does not see it. Its own keys are its own; the board's keys, pressed outside it,
      // still belong to the board, which is the point of the panel not being a layer. Above the
      // layer rule on purpose, so its `?` exemption does not apply either: the help dialog is the
      // board's, and a key pressed inside the panel is not.
      if (ownsItsKeys(e.target)) return;
      // BP-522/BP-543: an open layer owns every key but "?", Escape included — clearing the
      // selection under the bulk-delete confirm used to relabel it "delete 0 tasks" and report
      // success having deleted nothing
      if (openLayerCount() > 0 && e.key !== "?") return;

      const noMod = !e.metaKey && !e.ctrlKey && !e.altKey;

      if (e.key === "n" && noMod && mayCreate) {
        e.preventDefault();
        setShowNewTask(true);
        return;
      }
      if (e.key === "Escape") {
        setSelectedTasks(new Set());
        setSelectionMode(false);
        setFocusedTaskId(null);
        return;
      }
      if (e.key === "?" && noMod) {
        e.preventDefault();
        setShowShortcutHelp((v) => !v);
        return;
      }
      if (e.key === "v" && noMod && !pinViewMode) {
        e.preventDefault();
        setViewMode(viewMode === "board" ? "list" : "board");
        return;
      }
      if (e.key === "r" && noMod) {
        e.preventDefault();
        reload();
        return;
      }
      // J/K navigation in list view — the board draws no indicator for focusedTaskIndex (BP-544)
      const isListView = viewMode === "list";
      if ((e.key === "j" || e.key === "k") && noMod && isListView && inListBody(document.activeElement)) {
        (document.activeElement as HTMLElement).blur();
      }
      if (e.key === "j" && noMod && isListView) {
        e.preventDefault();
        // A focused task that left the list is opened by nothing, and J goes to the one in its place
        const next = focusedTaskId !== null && focusedTaskIndex < 0 ? focusedPlace.current : focusedTaskIndex + 1;
        setFocusedTaskId(listTasks[Math.min(next, listTasks.length - 1)]?._id ?? null);
        return;
      }
      if (e.key === "k" && noMod && isListView) {
        e.preventDefault();
        const from = focusedTaskId !== null && focusedTaskIndex < 0 ? focusedPlace.current : focusedTaskIndex;
        setFocusedTaskId(listTasks[Math.min(Math.max(from - 1, 0), listTasks.length - 1)]?._id ?? null);
        return;
      }
      if (e.key === "Enter" && noMod && isListView && !inListBody(e.target) && focusedTaskIndex >= 0) {
        e.preventDefault();
        const task = listTasks[focusedTaskIndex];
        router.push(taskPath(projectId, task.taskNumber));
        return;
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [
    listTasks,
    focusedTaskId,
    focusedTaskIndex,
    projectId,
    router,
    reload,
    viewMode,
    setViewMode,
    setShowNewTask,
    setSelectedTasks,
    setSelectionMode,
    readOnly,
    mayCreate,
    pinViewMode,
  ]);

  function handleTaskSelect(taskId: string) {
    setSelectedTasks((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) {
        next.delete(taskId);
      } else {
        next.add(taskId);
      }
      return next;
    });
  }

  if (!project) return null;

  const hasContent = tasks.length > 0 || (viewMode === "board" && (board.doneWindow?.hidden ?? 0) > 0);

  return (
    <>
      <BoardFilters
        tasks={tasks}
        customFields={project.customFields || []}
        projectKey={project.key}
        categories={(project.categories || []).map((c) => c.name)}
        projectCategories={project.categories || []}
        projectId={projectId}
        currentUsername={user?.username}
        showArchived={showArchived}
        onShowArchivedChange={setShowArchived}
        sortField={sortField}
        sortDir={sortDir}
        onSortChange={(field, dir) => {
          setSortField(field);
          setSortDir(dir);
        }}
        sortFields={viewMode === "list" ? LIST_SORT_FIELDS : BOARD_SORT_FIELDS}
        sortContext={sortContext}
        columns={project.columns}
        hiddenColumns={hiddenColumns}
        onHiddenColumnsChange={setHiddenColumns}
        groupBy={groupBy}
        onGroupByChange={changeGroupBy}
        showGroupBy={!pinViewMode || viewMode === "list"}
        groupByRows={viewMode === "board"}
        views={
          pinViewMode
            ? undefined
            : {
                projectRef: project.key,
                canShare: holds(project, "view.share"),
                canSave: holds(project, "view.edit"),
                viewMode,
                sprintScope: scope ?? "all",
                onApplied: viewApplied,
              }
        }
        knownAssignees={assignableUsers.map((u) => u.username)}
        pendingView={pendingView}
        onPendingViewApplied={() => setPendingView(null)}
        showColumnPicker={viewMode === "list"}
        selection={
          readOnly
            ? undefined
            : {
                active: selectionMode,
                count: selectedTasks.size,
                onToggle: () => {
                  setSelectionMode((on) => !on);
                  setSelectedTasks(new Set());
                },
              }
        }
        onFilter={(filtered, meta) => {
          setFilteredTasks(filtered);
          setFilterMeta(meta);
        }}
      />

      {/* board.tasks still holds the previous scope's list until its own request lands —
          swapping the task area in for a beat rather than showing those stale cards.
          The header and filter bar above stay put; only this region blanks. */}
      {loadedScope !== scope ? (
        <Loading label="Loading tasks" />
      ) : (
        <>
          {!hasContent &&
            (emptyState !== undefined ? (
              emptyState
            ) : (
              <div className="flex flex-col items-center justify-center py-16 text-center">
                <ClipboardList aria-hidden strokeWidth={1.5} className="w-16 h-16 text-text-muted/30 mb-4" />
                <h2 className="text-title-md text-text-muted mb-2">No tasks yet</h2>
                <p className="text-sm text-text-muted mb-4">
                  {mayCreate ? "Create your first task to get started" : "Tasks will appear here once someone adds them"}
                </p>
                {mayCreate && (
                  <Button size="sm" onClick={() => setShowNewTask(true)}>
                    Create Task
                  </Button>
                )}
              </div>
            ))}

          {/* Without this the empty state sits above a strip of zero-count columns.
              ListView already returns null when it has no tasks; Board did not. */}
          {hasContent && (
          <div className={`lg:flex-1 lg:min-h-0 ${viewMode === "board" ? "md:-mx-10 lg:overflow-hidden" : "lg:overflow-y-auto"}`}>
          {viewMode === "board" ? (
            <Board
              tasks={filteredTasks}
              projectKey={project.key}
              customFields={project.customFields || []}
              projectCategories={project.categories || []}
              columns={project.columns || []}
              selectedTasks={readOnly ? undefined : selectedTasks}
              selectionMode={readOnly ? undefined : selectionMode}
              collapseEmptyColumns={user?.collapseEmptyColumns ?? true}
              lanes={rowsBy ? groups : undefined}
              laneGroupBy={rowsBy}
              collapsedLanes={collapsedGroups}
              onToggleLane={toggleGroup}
              doneWindow={board.doneWindow}
              onToggleDoneWindow={board.toggleOlderDone}
              onStatusChange={readOnly ? undefined : handleStatusChange}
              onTaskDrop={readOnly ? undefined : handleTaskDrop}
              onTaskClick={openTask}
              onTaskSelect={readOnly ? undefined : handleTaskSelect}
              onTaskContextMenu={menuAllowed ? openMenu : undefined}
              menuOnTask={menuAllowed ? menuOnTask : undefined}
              readOnly={readOnly}
            />
          ) : filterMeta &&
            (filterMeta.activeCount > 0 || filterMeta.searching) &&
            filteredTasks.length === 0 &&
            !onlyActivity ? (
            // Gated on a set filter: filteredTasks lags the tasks prop by a frame
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <h2 className="mb-2 text-title-md text-text-muted">
                {filterMeta.activeCount > 0 ? "No tasks match the filters" : "No tasks match the search"}
              </h2>
              <Button size="sm" variant="secondary" onClick={filterMeta.clearAll}>
                {filterMeta.activeCount > 0 ? "Clear Filters" : "Clear Search"}
              </Button>
            </div>
          ) : (
            <ListView
              tasks={listTasks}
              groups={groups}
              collapsedGroups={collapsedGroups}
              onToggleGroup={toggleGroup}
              showActivity={groupBy === "activity" || !!activityFilter}
              projectKey={project.key}
              projectId={projectId}
              customFields={project.customFields || []}
              sprints={sprints}
              categories={project.categories || []}
              columns={project.columns || []}
              focusedIndex={focusedTaskIndex}
              selectedTasks={readOnly ? undefined : selectedTasks}
              selectionMode={readOnly ? undefined : selectionMode}
              sortField={sortField}
              sortDir={sortDir}
              onSortChange={(field, dir) => {
                setSortField(field);
                setSortDir(dir);
              }}
              hiddenColumns={hiddenColumns}
              assignableUsers={assignableUsers}
              onTaskClick={openTask}
              onStatusChange={readOnly ? undefined : handleStatusChange}
              onAssigneeChange={readOnly ? undefined : handleAssigneeChange}
              onTaskSelect={readOnly ? undefined : handleTaskSelect}
              onTaskContextMenu={menuAllowed ? openMenu : undefined}
              menuOnTask={menuAllowed ? menuOnTask : undefined}
              onReorder={readOnly ? undefined : handleReorder}
              onPriorityChange={
                readOnly
                  ? undefined
                  : (taskId, priority) => patchTask(taskId, { priority }, "priority")
              }
              onCategoryChange={
                readOnly
                  ? undefined
                  : (taskId, category) => patchTask(taskId, { category }, "category")
              }
              onSprintChange={readOnly ? undefined : handleRowSprintChange}
              onFieldChange={readOnly ? undefined : handleFieldValueChange}
            />
          )}
          </div>
          )}
        </>
      )}

      {/* readOnly can flip true while this menu is already open; contextMenu state does
          not reset itself, so withholding the menu here — not just the handler that opens
          it — is what actually closes the window. The two dialogs below need it too. */}
      {menuAllowed && contextMenu && (() => {
        const task = tasks.find((t) => t._id === contextMenu.taskId);
        if (!task) return null;
        const may = mayOn(task);
        // Right-clicking inside the selection acts on all of it; outside it acts on that task alone
        const bulk = selectedTasks.has(contextMenu.taskId) ? selectedTasks.size : 1;
        return (
          <TaskContextMenu
            x={contextMenu.x}
            y={contextMenu.y}
            currentStatus={task.status}
            sprints={sprints.filter((s) => s.status !== "completed")}
            columns={project.columns || []}
            currentSprint={task.sprint}
            selectedCount={bulk}
            archived={!!task.archivedAt}
            canMove={bulk > 1 || may.move}
            canArchive={bulk > 1 ? holds(project, "task.archive") : may.archive}
            canDuplicate={mayCreate}
            canDelete={bulk > 1 ? holds(project, "task.delete") : may.delete}
            onArchive={() => {
              if (bulk > 1) handleBulkArchive();
              else if (task.archivedAt) handleContextRestore(contextMenu.taskId);
              else handleContextArchive(contextMenu.taskId);
              setContextMenu(null);
            }}
            onStatusChange={(status) =>
              bulk > 1 ? handleBulkMove(status) : handleStatusChange(contextMenu.taskId, status)
            }
            onSprintChange={bulk === 1 && !may.edit ? undefined : async (sprintId) => {
              if (bulk > 1) {
                handleBulkSprint(sprintId);
                return;
              }
              // The same writer the list rows use, rather than a second copy of it: this one
              // applied the change before the server agreed, so on a scoped board the card
              // vanished and came back a round trip later (BP-557)
              await handleRowSprintChange(contextMenu.taskId, sprintId);
            }}
            onDuplicate={() => handleContextDuplicate(contextMenu.taskId)}
            onDelete={() => {
              if (bulk > 1) setConfirmBulkDelete(true);
              else setConfirmContextDelete(contextMenu.taskId);
              setContextMenu(null);
            }}
            onClose={() => setContextMenu(null)}
          />
        );
      })()}

      <ConfirmDialog
        open={menuAllowed && !!confirmContextDelete}
        onClose={() => setConfirmContextDelete(null)}
        onConfirm={() => confirmContextDelete && handleContextDelete(confirmContextDelete)}
        title={contextDeleteTask ? `Delete ${project.key}-${contextDeleteTask.taskNumber}?` : "Delete Task?"}
        message={`${contextDeleteTask ? `"${contextDeleteTask.title}"` : "The task"}, its comments and its history are removed. This can't be undone.`}
        confirmLabel="Delete"
        loading={deleting}
      />

      {/* The delete was refused for the same reason, and asks separately because the cost is not
          the same one: a forced move takes the task off the worker, a forced delete takes the
          task. */}
      <ConfirmDialog
        open={!!heldDelete}
        onClose={() => {
          setHeldDelete(null);
          reload();
        }}
        onConfirm={forceHeldDelete}
        loading={forcing}
        title="This Task Is Being Executed"
        message={
          heldDelete
            ? `${heldDelete.taskKey} is being executed by ${heldDelete.conflict.workerName || heldDelete.conflict.workerId || "a worker"} (phase ${heldDelete.conflict.phase}). Deleting it takes the task off that worker, and the task and its comments are gone for good.`
            : ""
        }
        confirmLabel="Delete Anyway"
      />

      <ConfirmDialog
        open={!!heldArchive}
        onClose={() => {
          setHeldArchive(null);
          reload();
        }}
        onConfirm={forceHeldArchive}
        loading={forcing}
        title="This Task Is Being Executed"
        message={
          heldArchive
            ? `${heldArchive.taskKey} is being executed by ${heldArchive.conflict.workerName || heldArchive.conflict.workerId || "a worker"} (phase ${heldArchive.conflict.phase}). Archiving it takes the task off that worker and its work is lost.`
            : ""
        }
        confirmLabel="Archive Anyway"
        loadingLabel="Archiving…"
      />

      {/* A refused move needs a deliberate click rather than a link in a toast that disappears */}
      <MoveQuestionDialog questions={moveQuestions} mayOverride={holds(project, "column.override")} onCancel={reload} />
      {bulkMoveResult && <BulkMoveRefused result={bulkMoveResult} onClose={() => setBulkMoveResult(null)} />}

      {mayCreate && (
        <NewTaskModal
          projectId={projectId}
          project={project}
          sprints={sprints}
          scope={scope}
          open={showNewTask}
          onClose={() => setShowNewTask(false)}
          onSaved={() => {
            setShowNewTask(false);
            reload();
          }}
        />
      )}


      <ShortcutHelp
        open={showShortcutHelp}
        onClose={() => setShowShortcutHelp(false)}
        readOnly={readOnly}
        pinViewMode={pinViewMode}
      />

      <ConfirmDialog
        open={!readOnly && confirmBulkDelete}
        onClose={() => setConfirmBulkDelete(false)}
        onConfirm={handleBulkDelete}
        title={`Delete ${selectedTasks.size} ${selectedTasks.size === 1 ? "Task" : "Tasks"}?`}
        message={`${selectedTasks.size === 1 ? "It is removed with its comments and history" : "They are removed with their comments and history"}. This can't be undone.`}
        confirmLabel={`Delete ${selectedTasks.size} ${selectedTasks.size === 1 ? "Task" : "Tasks"}`}
        loading={bulkDeleting}
      />
    </>
  );
}
