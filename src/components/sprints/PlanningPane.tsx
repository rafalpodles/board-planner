"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { ApiBoardTask } from "@/types";
import { TaskCard } from "@/components/kanban/TaskCard";
import { taskPath } from "@/lib/urls";
import { Minus, Plus } from "lucide-react";

interface PlanningPaneProps {
  title: string;
  tasks: ApiBoardTask[];
  projectKey: string;
  emptyMessage: string;
  action: { label: (task: ApiBoardTask) => string; onClick: (task: ApiBoardTask) => void };
  actionIcon: "add" | "remove";
  onDropTask?: (taskId: string) => void;
  loading?: boolean;
  error?: boolean;
  errorMessage?: string;
  onRetry?: () => void;
  testId?: string;
  estimate?: { total: number; label: string };
}

export function PlanningPane({
  title,
  tasks,
  projectKey,
  emptyMessage,
  action,
  actionIcon,
  onDropTask,
  loading = false,
  error = false,
  errorMessage,
  onRetry,
  testId,
  estimate,
}: PlanningPaneProps) {
  const router = useRouter();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const prevIds = useRef<string[]>(tasks.map((t) => t._id));

  // A move unmounts the button that triggered it, dropping focus to <body>. Send it to
  // whichever button now sits at the same position, or the pane itself once the list is empty.
  useEffect(() => {
    const ids = tasks.map((t) => t._id);
    const removedIndex = prevIds.current.findIndex((id) => !ids.includes(id));
    if (removedIndex !== -1 && document.activeElement === document.body) {
      const nextId = ids[Math.min(removedIndex, ids.length - 1)];
      const target = nextId ? buttonRefs.current.get(nextId) : containerRef.current;
      target?.focus();
    }
    prevIds.current = ids;
  }, [tasks]);

  const heading =
    loading || error
      ? title
      : estimate === undefined
        ? `${title} (${tasks.length})`
        : `${title} (${tasks.length}) · ${estimate.total} ${estimate.label}`;

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      className="focus-ring flex min-h-0 flex-1 flex-col"
      data-testid={testId}
      onDragOver={onDropTask ? (e) => e.preventDefault() : undefined}
      onDrop={
        onDropTask
          ? (e) => {
              e.preventDefault();
              const taskId = e.dataTransfer.getData("text/plain");
              if (taskId) onDropTask(taskId);
            }
          : undefined
      }
    >
      <h3 className="mb-2 shrink-0 text-sm font-medium text-text-muted">{heading}</h3>
      {loading ? (
        <p className="py-8 text-center text-sm text-text-muted">Loading…</p>
      ) : error ? (
        <div className="py-8 text-center text-sm text-text-muted">
          <p>{errorMessage}</p>
          <button
            type="button"
            onClick={onRetry}
            className="focus-ring mt-2 text-primary underline decoration-dotted underline-offset-2"
          >
            Retry
          </button>
        </div>
      ) : tasks.length === 0 ? (
        <p className="py-8 text-center text-sm text-text-muted">{emptyMessage}</p>
      ) : (
        <div className="flex-1 space-y-2 overflow-y-auto">
          {tasks.map((task) => (
            <div key={task._id} className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <TaskCard
                  task={task}
                  projectKey={projectKey}
                  onClick={() => router.push(taskPath(projectKey, task.taskNumber))}
                />
              </div>
              <button
                type="button"
                ref={(el) => {
                  if (el) buttonRefs.current.set(task._id, el);
                  else buttonRefs.current.delete(task._id);
                }}
                aria-label={action.label(task)}
                onClick={() => action.onClick(task)}
                className="focus-ring shrink-0 rounded-md border border-border p-1.5 text-text-muted transition-colors hover:bg-bg-hover hover:text-text"
              >
                {actionIcon === "add" ? (
                  <Plus aria-hidden className="h-4 w-4" />
                ) : (
                  <Minus aria-hidden className="h-4 w-4" />
                )}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
