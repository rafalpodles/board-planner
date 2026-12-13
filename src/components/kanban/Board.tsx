"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiTask, ApiCustomField, ApiProjectCategory, ApiProjectColumn } from "@/types";
import type { LaneGroupBy, LaneRef, TaskGroup } from "@/lib/task-grouping";
import { effectiveColumns } from "@/lib/columns";
import { boardGridTemplate, boardMinWidth, isColumnCollapsed } from "@/lib/board-grid";
import {
  pagedColumnAt,
  pagedColumnOffset,
  pagedGridTemplate,
  stepColumn,
  swipeStep,
} from "@/lib/board-swipe";
import { useMediaQuery } from "@/hooks/use-media-query";
import { Column } from "./Column";
import type { DoneWindowNotice } from "@/lib/done-window";

interface BoardProps {
  tasks: ApiTask[];
  projectKey: string;
  customFields?: ApiCustomField[];
  projectCategories?: ApiProjectCategory[];
  columns?: ApiProjectColumn[];
  selectedTasks?: Set<string>;
  selectionMode?: boolean;
  collapseEmptyColumns?: boolean;
  /** Rows across the columns; absent or empty, the board is the one strip of columns it always was */
  lanes?: TaskGroup[];
  laneGroupBy?: LaneGroupBy | "";
  collapsedLanes?: ReadonlySet<string>;
  onToggleLane?: (key: string) => void;
  doneWindow?: DoneWindowNotice | null;
  onToggleDoneWindow?: () => void;
  onStatusChange?: (taskId: string, status: string) => void;
  onTaskDrop?: (taskId: string, status: string, dropIndex: number, lane?: LaneRef) => void;
  onTaskClick: (taskId: string) => void;
  onTaskSelect?: (taskId: string) => void;
  onTaskContextMenu?: (taskId: string, x: number, y: number) => void;
  menuOnTask?: (task: ApiTask) => boolean;
  readOnly?: boolean;
}

export function Board({
  tasks,
  projectKey,
  customFields,
  projectCategories,
  columns,
  selectedTasks,
  selectionMode,
  collapseEmptyColumns = true,
  lanes,
  laneGroupBy = "",
  collapsedLanes,
  onToggleLane,
  doneWindow,
  onToggleDoneWindow,
  onStatusChange,
  onTaskDrop,
  onTaskClick,
  onTaskSelect,
  onTaskContextMenu,
  menuOnTask,
  readOnly = false,
}: BoardProps) {
  const boardColumns = useMemo(() => effectiveColumns(columns), [columns]);
  const firstDoneColumnId = boardColumns.find((c) => c.role === "done")?.id;
  const grouped = useMemo(
    () =>
      boardColumns.reduce(
        (acc, column) => {
          acc[column.id] = tasks.filter((t) => t.status === column.id);
          return acc;
        },
        {} as Record<string, ApiTask[]>
      ),
    [tasks, boardColumns]
  );

  const laneRows = lanes && lanes.length > 0 && laneGroupBy ? lanes : null;
  const laneCells = useMemo(() => {
    const cells = new Map<string, Record<string, ApiTask[]>>();
    for (const lane of laneRows ?? []) {
      const byColumn: Record<string, ApiTask[]> = {};
      for (const column of boardColumns) byColumn[column.id] = [];
      for (const task of lane.tasks) byColumn[task.status]?.push(task);
      cells.set(lane.key, byColumn);
    }
    return cells;
  }, [laneRows, boardColumns]);

  // What a row's header counts is what its cells draw: a task whose status names no column is in none
  const laneCount = (lane: TaskGroup) =>
    lane.tasks.filter((t) => boardColumns.some((c) => c.id === t.status)).length;

  // Expanding a rail is a reading choice, not a preference — it lasts the session
  const [pinnedColumns, setPinnedColumns] = useState<Set<string>>(new Set());
  const [dragOverColumn, setDragOverColumn] = useState<string | null>(null);

  // On a phone the columns are pages: one fills the screen and a flick moves to the next.
  // A rail would be a full-width sliver of vertical text, so nothing collapses here.
  const paged = useMediaQuery("(max-width: 767px)");
  const collapsed = boardColumns.map((column) =>
    !paged &&
    isColumnCollapsed(
      grouped[column.id].length + (column.id === firstDoneColumnId && doneWindow?.hidden ? 1 : 0),
      pinnedColumns.has(column.id),
      dragOverColumn === column.id,
      collapseEmptyColumns
    )
  );

  useEffect(() => {
    if (!laneRows) return;
    const end = () => setDragOverColumn(null);
    document.addEventListener("dragend", end);
    document.addEventListener("drop", end);
    return () => {
      document.removeEventListener("dragend", end);
      document.removeEventListener("drop", end);
    };
  }, [laneRows]);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const [activeColumn, setActiveColumn] = useState(0);
  const touchStart = useRef<{ x: number; y: number; furthestDx: number } | null>(null);
  // A smooth scroll reports every position on the way, and reading the column off those would
  // answer a second flick with the column the first one started from.
  //
  // `lastLeft` is what makes it recoverable. Waiting only for the target to arrive leaves the
  // guard wedged forever if the animation is interrupted — a field scrolled into view on focus,
  // a URL-bar clamp — and from then on the dots name one column while another is on screen, and
  // the next flick steps from the stale index and skips one.
  const scrollingTo = useRef<{ target: number; lastLeft: number } | null>(null);

  useEffect(() => {
    setActiveColumn((current) => stepColumn(current, 0, boardColumns.length));
  }, [boardColumns.length]);

  const goToColumn = useCallback(
    (index: number) => {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const target = stepColumn(index, 0, boardColumns.length);
      setActiveColumn(target);
      // A flick at the end of the board asks for the column already on screen, which scrolls
      // nowhere and so would leave a scroll that never arrives to wait for
      const settled =
        scroller.clientWidth <= 0 ||
        pagedColumnAt(scroller.scrollLeft, scroller.clientWidth, boardColumns.length) === target;
      // `clientWidth <= 0` counts as settled: an unlaid-out row can never report arriving, so a
      // guard set here would never clear again for the life of the component.
      scrollingTo.current = settled ? null : { target, lastLeft: scroller.scrollLeft };
      scroller.scrollTo({
        left: pagedColumnOffset(target, scroller.clientWidth),
        behavior: "smooth",
      });
    },
    [boardColumns.length]
  );

  function handleTouchStart(e: React.TouchEvent) {
    // A second finger is a pinch, and its travel says nothing about which column is wanted
    touchStart.current =
      e.touches.length === 1
        ? { x: e.touches[0].clientX, y: e.touches[0].clientY, furthestDx: 0 }
        : null;
  }

  function handleTouchMove(e: React.TouchEvent) {
    const start = touchStart.current;
    if (!start) return;
    // A second finger mid-gesture is a pinch; its travel says nothing about which column is wanted
    if (e.touches.length !== 1) {
      touchStart.current = null;
      return;
    }
    const dx = e.touches[0].clientX - start.x;
    if (Math.abs(dx) > Math.abs(start.furthestDx)) start.furthestDx = dx;
  }

  function handleTouchEnd(e: React.TouchEvent) {
    const start = touchStart.current;
    touchStart.current = null;
    const end = e.changedTouches?.[0];
    if (!start || !end) return;
    const step = swipeStep(end.clientX - start.x, end.clientY - start.y, start.furthestDx || undefined);
    if (step) goToColumn(activeColumn + step);
  }

  function handleScroll(e: React.UIEvent<HTMLDivElement>) {
    const scroller = e.currentTarget;
    const at = pagedColumnAt(scroller.scrollLeft, scroller.clientWidth, boardColumns.length);
    const pending = scrollingTo.current;

    if (pending) {
      if (at === pending.target) {
        scrollingTo.current = null;
        return;
      }
      const goal = pagedColumnOffset(pending.target, scroller.clientWidth);
      if (Math.abs(scroller.scrollLeft - goal) < Math.abs(pending.lastLeft - goal)) {
        // Still closing on it: an ordinary frame of the animation
        pending.lastLeft = scroller.scrollLeft;
        return;
      }
      // Stalled or moving away — something other than this animation owns the row now. Let it
      // win rather than holding an indicator that has stopped describing the screen.
      scrollingTo.current = null;
    }

    setActiveColumn(at);
  }

  return (
    <div className="relative lg:h-full">
      {paged && boardColumns.length > 1 && (
        <div
          role="group"
          aria-label="Board columns"
          className="flex items-center justify-center gap-1 pt-1 md:gap-2 md:pt-3"
        >
          {boardColumns.map((column, i) => (
            <button
              key={column.id}
              type="button"
              onClick={() => goToColumn(i)}
              aria-label={`Show ${column.label}`}
              aria-current={i === activeColumn ? "true" : undefined}
              data-testid={`column-dot-${column.id}`}
              // The dot is 8px because that is what reads well; the button around it is 44px
              // because that is what a thumb needs, and it is the pattern the app layout and the
              // settings screens already use. These are the only pointer controls on the mobile
              // board, and at 8px with 8px between them they were the smallest in the app —
              // small enough that WCAG 2.2's spacing exemption does not apply either.
              className="focus-ring grid min-h-11 min-w-11 place-items-center rounded-full"
            >
              <span
                aria-hidden="true"
                className={`block h-2 rounded-full transition-all ${
                  i === activeColumn ? "w-6" : "w-2 bg-border"
                }`}
                style={i === activeColumn ? { backgroundColor: column.color } : undefined}
              />
            </button>
          ))}
        </div>
      )}
      <div
        ref={scrollerRef}
        // pt-4 matches pb-4: without it the columns' coloured top border lands on
        // the exact pixel row as the filter bar's divider, reading as one thick line
        className="overflow-x-auto py-2 overscroll-x-contain md:py-4 lg:h-full"
        style={{
          WebkitOverflowScrolling: "touch",
          // Paging owns the horizontal gesture, so the browser must not also pan the row —
          // written out rather than left to Tailwind, whose touch-action utilities replace
          // one another instead of combining
          ...(paged ? { touchAction: "pan-y pinch-zoom" } : {}),
        }}
        onTouchStart={paged ? handleTouchStart : undefined}
        onTouchMove={paged ? handleTouchMove : undefined}
        onTouchEnd={paged ? handleTouchEnd : undefined}
        onTouchCancel={paged ? () => { touchStart.current = null; } : undefined}
        onScroll={paged ? handleScroll : undefined}
      >
        <div
          // The row must be minmax(0,1fr), not auto: an auto row grows to its tallest
          // column, so h-full on the columns resolves against that instead of the
          // viewport and their internal overflow-y never engages.
          className={`grid gap-4 ${laneRows ? "content-start" : "lg:h-full lg:grid-rows-[minmax(0,1fr)]"}`}
          style={
            paged
              ? { gridTemplateColumns: pagedGridTemplate(boardColumns.length) }
              : {
                  gridTemplateColumns: boardGridTemplate(collapsed),
                  minWidth: `${boardMinWidth(collapsed)}px`,
                }
          }
        >
          {(laneRows ?? [null]).map((lane) => {
            const folded = !!lane && !!collapsedLanes?.has(lane.key);
            const ref: LaneRef | undefined =
              lane && laneGroupBy ? { groupBy: laneGroupBy, key: lane.key, label: lane.label } : undefined;
            return (
              <Fragment key={lane?.key ?? "all"}>
                {lane && (
                  <div data-testid="board-lane-header" data-lane={lane.key} className="col-span-full min-w-0">
                    <button
                      type="button"
                      aria-expanded={!folded}
                      aria-label={`${lane.label}, ${laneCount(lane)} ${laneCount(lane) === 1 ? "task" : "tasks"}`}
                      onClick={() => onToggleLane?.(lane.key)}
                      className="focus-ring sticky left-0 flex min-h-9 max-w-[calc(100vw-2rem)] items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-text hover:bg-bg-input"
                    >
                      <svg
                        aria-hidden
                        className={`h-3 w-3 shrink-0 text-text-muted transition-transform ${folded ? "" : "rotate-90"}`}
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                      </svg>
                      {lane.color && (
                        <span aria-hidden className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: lane.color }} />
                      )}
                      <span className="truncate font-semibold" title={lane.label}>
                        {lane.label}
                      </span>
                      <span data-testid="board-lane-count" className="text-xs text-text-muted">
                        {laneCount(lane)}
                      </span>
                    </button>
                  </div>
                )}
                {!folded &&
                  boardColumns.map((column, i) => (
                    <Column
                      key={`${lane?.key ?? ""}:${column.id}`}
                      column={column}
                      lane={ref}
                      tasks={lane ? laneCells.get(lane.key)![column.id] : grouped[column.id]}
                      doneWindow={
                        column.id === firstDoneColumnId && (!lane || lane.key === laneRows?.[0]?.key)
                          ? doneWindow ?? undefined
                          : undefined
                      }
                      onToggleDoneWindow={onToggleDoneWindow}
                      projectKey={projectKey}
                      customFields={customFields}
                      projectCategories={projectCategories}
                      selectedTasks={selectedTasks}
                      selectionMode={selectionMode}
                      collapsed={collapsed[i]}
                      // Withheld when the preference is off, and on a phone where a column is a
                      // page: either way nothing can become a rail, so a collapse control would be
                      // a button that does nothing
                      onToggleCollapsed={
                        // Between rows a column is a rail or not for all of them at once, so only a
                        // column with nothing in any row offers to fold, and a rail always offers to open
                        collapseEmptyColumns && !paged && (!laneRows || collapsed[i] || grouped[column.id].length === 0)
                          ? () =>
                              setPinnedColumns((prev) => {
                                const next = new Set(prev);
                                if (!next.delete(column.id)) next.add(column.id);
                                return next;
                              })
                          : undefined
                      }
                      onDragOverColumn={
                        readOnly
                          ? undefined
                          : (over) =>
                              // Between rows the pointer leaves one cell of a column for the next,
                              // and folding the column back to a rail in between would move
                              // everything under it; it stays open until the drag ends
                              laneRows && !over
                                ? undefined
                                : setDragOverColumn((prev) =>
                                    over ? column.id : prev === column.id ? null : prev
                                  )
                      }
                      onStatusChange={readOnly ? undefined : onStatusChange}
                      onTaskDrop={onTaskDrop}
                      onTaskClick={onTaskClick}
                      onTaskSelect={onTaskSelect}
                      onTaskContextMenu={onTaskContextMenu}
                      menuOnTask={menuOnTask}
                      readOnly={readOnly}
                    />
                  ))}
              </Fragment>
            );
          })}
        </div>
      </div>
      {/* Scroll hint fades on edges for small screens */}
      <div className="pointer-events-none absolute left-0 top-0 bottom-0 w-8 bg-gradient-to-r from-bg to-transparent sm:hidden" />
      <div className="pointer-events-none absolute right-0 top-0 bottom-0 w-8 bg-gradient-to-l from-bg to-transparent sm:hidden" />
    </div>
  );
}
