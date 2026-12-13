"use client";

import { useState } from "react";
import { ApiTask, ApiCustomField, ApiProjectCategory } from "@/types";
import { AnyColumn } from "@/lib/columns";
import type { LaneRef } from "@/lib/task-grouping";
import { TaskCard } from "./TaskCard";
import type { DoneWindowNotice } from "@/lib/done-window";

interface ColumnProps {
  column: AnyColumn;
  lane?: LaneRef;
  tasks: ApiTask[];
  projectKey: string;
  customFields?: ApiCustomField[];
  projectCategories?: ApiProjectCategory[];
  selectedTasks?: Set<string>;
  selectionMode?: boolean;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  onDragOverColumn?: (over: boolean) => void;
  onStatusChange?: (taskId: string, status: string) => void;
  onTaskDrop?: (taskId: string, status: string, dropIndex: number, lane?: LaneRef) => void;
  onTaskClick: (taskId: string) => void;
  onTaskSelect?: (taskId: string) => void;
  onTaskContextMenu?: (taskId: string, x: number, y: number) => void;
  menuOnTask?: (task: ApiTask) => boolean;
  readOnly?: boolean;
  doneWindow?: DoneWindowNotice;
  onToggleDoneWindow?: () => void;
}

export function Column({
  column,
  lane,
  tasks,
  projectKey,
  customFields,
  projectCategories,
  selectedTasks,
  selectionMode,
  collapsed = false,
  onToggleCollapsed,
  onDragOverColumn,
  onStatusChange,
  onTaskDrop,
  onTaskClick,
  onTaskSelect,
  onTaskContextMenu,
  menuOnTask,
  readOnly = false,
  doneWindow,
  onToggleDoneWindow,
}: ColumnProps) {
  const [isDragOver, setIsDragOver] = useState(false);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  function handleCardDragOver(e: React.DragEvent, index: number) {
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    setDropIndex(e.clientY < midY ? index : index + 1);
  }

  return (
    <div
      onDragOver={
        readOnly
          ? undefined
          : (e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              // If dragging over empty area (not a card), drop at end
              if (e.target === e.currentTarget || (e.target as HTMLElement).closest("[data-column-body]") === e.target) {
                setDropIndex(tasks.length);
              }
            }
      }
      onDragEnter={
        readOnly
          ? undefined
          : (e) => {
              e.preventDefault();
              setIsDragOver(true);
              onDragOverColumn?.(true);
            }
      }
      onDragLeave={
        readOnly
          ? undefined
          : (e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                setIsDragOver(false);
                setDropIndex(null);
                onDragOverColumn?.(false);
              }
            }
      }
      onDrop={
        readOnly
          ? undefined
          : (e) => {
              e.preventDefault();
              setIsDragOver(false);
              onDragOverColumn?.(false);
              const taskId = e.dataTransfer.getData("text/plain");
              if (taskId) {
                // In a row the plain status write is never enough: it would move the card to the
                // column and leave the row's value behind, so a drop on the header or the empty
                // cell's caption takes the end of the cell like one on its body
                if (onTaskDrop && (dropIndex !== null || lane)) {
                  onTaskDrop(taskId, column.id, dropIndex ?? tasks.length, lane);
                } else {
                  onStatusChange?.(taskId, column.id);
                }
              }
              setDropIndex(null);
            }
      }
      onClick={collapsed ? onToggleCollapsed : undefined}
      // The rail has to stay a div — it is also the drop target — so it borrows
      // a button's keyboard contract rather than becoming one
      tabIndex={collapsed ? 0 : undefined}
      aria-label={
        collapsed
          ? `Expand ${column.label}`
          : lane
            ? `${column.label}, ${lane.label}`
            : undefined
      }
      onKeyDown={
        collapsed
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onToggleCollapsed?.();
              }
            }
          : undefined
      }
      title={collapsed ? `${column.label}: 0 tasks. Click to expand.` : undefined}
      // Addressable by id rather than by its heading text: an e2e test otherwise has to find the
      // label and walk back up the tree, which breaks on any markup change
      data-testid={`column-${column.id}`}
      data-lane={lane?.key}
      role={collapsed ? "button" : lane ? "group" : undefined}
      className={`rounded-xl border flex flex-col ${
          lane
            ? "max-h-[26rem] min-h-24"
            : "max-h-[calc(100vh-12rem)] lg:max-h-full lg:h-full lg:min-h-0"
        }
        transition-colors ${isDragOver ? "bg-primary/5 border-primary/30" : "border-border bg-text/[0.035]"}
        ${collapsed ? "focus-ring items-center gap-2.5 py-2.5 cursor-pointer hover:bg-bg-hover" : ""}`}
    >
      {collapsed ? (
        <>
          <span className="font-mono text-xs tabular-nums text-text-muted">
            {tasks.length}
          </span>
          <span className="min-h-0 flex-1 truncate text-[12px] font-semibold text-text-muted [writing-mode:vertical-rl]">
            {column.label}
          </span>
          <svg
            className="h-3.5 w-3.5 shrink-0 text-text-muted"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
          </svg>
        </>
      ) : (
      <>
      <div className="px-3 pt-3 pb-1 flex items-center justify-between gap-1.5">
        <h3 className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: column.color }} />
          <span className="truncate">{column.label}</span>
        </h3>
        <div className="flex shrink-0 items-center gap-1">
          <span className="px-1 font-mono text-xs tabular-nums text-text-muted">
            {tasks.length}
          </span>
          {/* Only an empty column can return to the rail, so only it offers the way back */}
          {tasks.length === 0 && onToggleCollapsed && (
            <button
              type="button"
              onClick={onToggleCollapsed}
              title={`Collapse ${column.label}`}
              aria-label={`Collapse ${column.label}`}
              className="focus-ring rounded p-0.5 text-text-muted transition-colors hover:bg-bg-hover hover:text-text"
            >
              <svg
                className="h-3.5 w-3.5"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {doneWindow && (doneWindow.showingAll || doneWindow.hidden > 0) && (
        <div
          data-testid="done-window-notice"
          className="mx-3 mb-1 flex flex-wrap items-center gap-x-1.5 text-xs text-text-muted"
        >
          <span>
            {doneWindow.showingAll
              ? "Showing every done task"
              : `Showing last ${doneWindow.days} days · ${doneWindow.hidden} older ${doneWindow.hidden === 1 ? "task" : "tasks"} hidden`}
          </span>
          {onToggleDoneWindow && (
            <button
              type="button"
              onClick={onToggleDoneWindow}
              className="focus-ring rounded text-primary-on-tint hover:underline"
            >
              {doneWindow.showingAll ? `Show last ${doneWindow.days} days` : "Show all"}
            </button>
          )}
        </div>
      )}

      <div
        data-column-body
        // Between rows the board is what scrolls down, so a wheel over a cell that cannot scroll
        // any further has to reach it; a column that is the whole height keeps its own
        className={`flex-1 overflow-y-auto p-2 space-y-2 ${lane ? "" : "overscroll-y-contain"}`}
      >
        {tasks.map((task, i) => (
          <div key={task._id}>
            {dropIndex === i && (
              <div className="h-0.5 bg-primary rounded-full mx-1 -mt-1 mb-1" />
            )}
            <div onDragOver={readOnly ? undefined : (e) => handleCardDragOver(e, i)}>
              <TaskCard
                task={task}
                projectKey={projectKey}
                customFields={customFields}
                projectCategories={projectCategories}
                selected={selectedTasks?.has(task._id)}
                selectionActive={selectionMode || (selectedTasks?.size ?? 0) > 0}
                onSelect={onTaskSelect}
                onClick={() => onTaskClick(task._id)}
                onContextMenu={onTaskContextMenu}
                offersMenu={!readOnly || !!menuOnTask?.(task)}
                readOnly={readOnly}
              />
            </div>
          </div>
        ))}
        {dropIndex === tasks.length && tasks.length > 0 && (
          <div className="h-0.5 bg-primary rounded-full mx-1 -mt-1" />
        )}
        {tasks.length === 0 && !readOnly && (
          <p className="text-xs text-text-muted text-center py-6">
            Drop tasks here
          </p>
        )}
      </div>
      </>
      )}
    </div>
  );
}
