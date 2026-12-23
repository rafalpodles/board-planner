"use client";

import { useRef, type CSSProperties } from "react";
import { ApiTask, ApiCustomField, ApiProjectCategory, PRIORITY_LABELS } from "@/types";
import { ageAt, QUIET_MS, runLook } from "@/lib/run-state";
import { PriorityBars } from "@/components/tasks/detail/atoms";
import { categoryColor, categoryTint } from "@/lib/category-colors";
import { cardBadges } from "@/lib/custom-fields";
import { taskPath } from "@/lib/urls";
import { dateOnlyKey, dueDateClass, formatDateOnly } from "@/lib/date-only";
import { CopyTaskLink } from "@/components/tasks/CopyTaskLink";
import { PullRequestState } from "@/components/tasks/PullRequestBadge";
import { EpicProgress } from "@/components/tasks/EpicProgress";
import { TaskType } from "@/components/tasks/TaskType";
import { avatarStyle } from "@/lib/avatar-color";

// A card is a summary; past a few badges it stops being one
const MAX_CARD_BADGES = 3;

const TAG = "inline-flex items-center gap-1.5 rounded-md bg-bg-input px-1.5 py-0.5 text-caption text-text-muted";

interface TaskCardProps {
  task: ApiTask;
  projectKey: string;
  customFields?: ApiCustomField[];
  projectCategories?: ApiProjectCategory[];
  selected?: boolean;
  selectionActive?: boolean;
  onSelect?: (taskId: string) => void;
  onClick: () => void;
  onContextMenu?: (taskId: string, x: number, y: number) => void;
  offersMenu?: boolean;
  readOnly?: boolean;
}

export function TaskCard({
  task,
  projectKey,
  customFields = [],
  projectCategories = [],
  selected = false,
  selectionActive = false,
  onSelect,
  onClick,
  onContextMenu,
  readOnly = false,
  offersMenu = !readOnly,
}: TaskCardProps) {
  const badges = cardBadges(task.customFieldValues, customFields);
  const shownBadges = badges.slice(0, MAX_CARD_BADGES);
  const hiddenBadges = badges.length - shownBadges.length;
  const catColor = categoryColor(projectCategories, task.category);
  const tinted = !selected && !!catColor;
  const dragged = useRef(false);
  const checkboxShown = !readOnly && (selectionActive || selected);
  // toApiExecution returns nothing unless a runId still holds the task, so the field's
  // presence is the whole test — a claimed run that has not reported a phase included.
  const run = task.execution;
  const running = !!run;
  // Ages are server-measured; the board repolls, so no local ticking is needed here. Shares
  // ExecutionPanel's threshold rather than a second opinion: a card claiming a run is alive
  // while the task's own panel calls it silent is worse than either verdict on its own.
  // Falls back to startedAt: phase events are fire-and-forget and may be dropped, so a worker
  // that claimed a task and died before its first report has no phaseAt at all — silence
  // measured from the claim still catches it, where an absent phaseAt would read as live for
  // the whole two-hour lease.
  const quietFor = run ? ageAt(run.phaseAt ?? run.startedAt, run.asOf, 0) : NaN;
  const quiet = Number.isFinite(quietFor) && quietFor > QUIET_MS;
  const look = runLook(quiet ? "quiet" : "live");
  const runPhase = run?.phase ?? "starting";
  const runLabel = [run?.workerName ?? run?.workerId, runPhase].filter(Boolean).join(" · ");

  function activate(intendsSelection: boolean) {
    if (onSelect && (selectionActive || intendsSelection)) onSelect(task._id);
    else onClick();
  }

  return (
    <div className="relative">
    <a
      href={taskPath(projectKey, task.taskNumber)}
      draggable={!readOnly}
      style={tinted ? categoryTint(catColor) : undefined}
      onMouseDown={() => {
        dragged.current = false;
      }}
      onDragStart={
        readOnly
          ? undefined
          : (e) => {
              dragged.current = true;
              e.dataTransfer.setData("text/plain", task._id);
              e.dataTransfer.effectAllowed = "move";
            }
      }
      className={`block bg-bg-card rounded-lg border p-3 cursor-pointer card-edge
        transition-colors group
        focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary
        ${running ? (quiet ? "task-running run-quiet" : "task-running") : ""}
        ${task.archivedAt ? "border-dashed saturate-50" : ""}
        ${selected
          ? "border-primary bg-primary/5"
          : tinted
            ? "cat-card"
            : "border-border"}`}
      onContextMenu={(e) => {
        if (!onContextMenu || !offersMenu) return;
        e.preventDefault();
        onContextMenu(task._id, e.clientX, e.clientY);
      }}
      onClick={(e) => {
        // A browser can still fire a click after a drop; the next press clears the flag
        if (dragged.current) {
          e.preventDefault();
          return;
        }
        if (e.metaKey || e.ctrlKey) return;
        e.preventDefault();
        activate(e.shiftKey);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        // The board's own Enter handler listens on `document` — the very node the
        // App Router hydrates and React delegates from — so stopPropagation would
        // not reach it; only stopping the native event immediately does
        e.nativeEvent.stopImmediatePropagation();
        activate(e.shiftKey);
      }}
    >
      <div className={`flex flex-wrap items-center gap-2 mb-1.5 ${checkboxShown ? "pr-14" : "pr-8"}`}>
        <span className="text-xs font-mono tabular-nums text-text-muted flex items-center gap-1">
          {task.recurrence && (
            <svg className="w-3 h-3 text-text-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
          )}
          {projectKey}-{task.taskNumber}
        </span>
        {running && (
          <span
            data-testid={quiet ? "card-run-quiet" : "card-run-live"}
            title={`${quiet ? "No sign of life" : "Being executed"}: ${runLabel}`}
            className={`inline-flex items-center gap-1 text-caption font-medium ${look.text}`}
          >
            <span
              className={`w-1.5 h-1.5 rounded-full ${look.dot}`}
            />
            <span className="sr-only">
              {quiet ? "Worker has gone quiet on this task: " : "Being executed by a worker: "}
            </span>
            {/* `gates:<name>` takes its name from project config, so the length is not ours to
                assume — the card header is narrow and would wrap for the whole column */}
            <span className="max-w-24 truncate">{runPhase}</span>
          </span>
        )}
        {task.archivedAt && (
          <span
            data-testid="card-archived"
            className="chip text-caption px-1.5 py-0.5 rounded font-medium"
            style={{ "--chip": "var(--color-text-muted)" } as CSSProperties}
          >
            Archived
          </span>
        )}
      </div>

      {task.parent && (
        <p
          data-testid="card-parent"
          title={`Parent: ${projectKey}-${task.parent.taskNumber} ${task.parent.title}`}
          className="mb-0.5 flex items-center gap-1 text-caption text-text-muted"
        >
          <svg aria-hidden className="h-3 w-3 shrink-0" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
            <path d="M15 10l5 5-5 5M4 4v7a4 4 0 004 4h12" />
          </svg>
          <span className="sr-only">Parent </span>
          <span className="shrink-0 font-mono tabular-nums">{projectKey}-{task.parent.taskNumber}</span>
          <span aria-hidden className="shrink-0">·</span>
          <span className="min-w-0 truncate">{task.parent.title}</span>
        </p>
      )}

      <h3 className={`text-sm font-medium leading-5 mb-3 line-clamp-2 ${task.archivedAt ? "text-text-muted" : ""}`}>{task.title}</h3>

      {shownBadges.length > 0 && (
        <div className="flex flex-wrap gap-1 mb-2">
          {shownBadges.map((badge) => (
            <span key={badge.key} className={`${TAG} max-w-full min-w-0`} title={badge.label}>
              {badge.color && <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: badge.color }} />}
              <span className="truncate">{badge.label}</span>
            </span>
          ))}
          {hiddenBadges > 0 && (
            <span
              title={badges.slice(MAX_CARD_BADGES).map((b) => b.label).join(", ")}
              className="text-caption px-1.5 py-0.5 text-text-muted"
            >
              +{hiddenBadges}
            </span>
          )}
        </div>
      )}

      {(() => {
        const blocked = task.blockedBy?.length ?? 0;
        const allRelations = [...(task.relations || []), ...(task.relatedFrom || [])];
        const relates = allRelations.filter((r) => r.type === "relates").length;
        const duplicates = allRelations.filter((r) => r.type === "duplicates").length;
        if (blocked + relates + duplicates === 0) return null;
        return (
          <div className="mb-2 flex flex-wrap gap-1">
            {blocked > 0 && (
              <span className={TAG}>
                <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-warning" />
                Blocked ({blocked})
              </span>
            )}
            {relates > 0 && (
              <span className={TAG}>
                Relates ({relates})
              </span>
            )}
            {duplicates > 0 && (
              <span className={TAG}>
                Duplicate ({duplicates})
              </span>
            )}
          </div>
        );
      })()}

      {task.progress && task.progress.total > 0 && (
        <EpicProgress progress={task.progress} className="mb-2" />
      )}

      {task.checklist && task.checklist.length > 0 && (
        <div className="mb-2 flex items-center gap-1.5">
          <div className="flex-1 h-1 bg-bg-input rounded-full overflow-hidden">
            <div
              className="h-full bg-text-muted rounded-full"
              style={{
                width: `${(task.checklist.filter((i) => i.done).length / task.checklist.length) * 100}%`,
              }}
            />
          </div>
          <span className="font-mono text-caption tabular-nums text-text-muted whitespace-nowrap">
            {task.checklist.filter((i) => i.done).length}/{task.checklist.length}
          </span>
        </div>
      )}

      {/* The state, not a link to it. This whole card is one anchor, and the comment further
          down says why nothing interactive goes inside one — so the card opens the task, and the
          pull request is a click away on the list row and on the task detail, where the badge is
          a link because nothing encloses it. */}
      {task.linkedPRs && task.linkedPRs.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          {/* Capped like the custom-field chips above, and for the same reason: a card is a glance,
              and a task with six branches would otherwise be twice the height of its neighbours. */}
          {task.linkedPRs.slice(0, MAX_CARD_BADGES).map((pr) => (
            <PullRequestState key={`${pr.provider ?? "github"}-${pr.number}`} pr={pr} />
          ))}
          {task.linkedPRs.length > MAX_CARD_BADGES && (
            <span
              title={task.linkedPRs
                .slice(MAX_CARD_BADGES)
                .map((pr) => `#${pr.number} ${pr.title}`)
                .join(", ")}
              className="text-caption px-1.5 py-0.5 text-text-muted"
            >
              <span aria-hidden>+{task.linkedPRs.length - MAX_CARD_BADGES}</span>
              {/* "+2" alone is a number to a screen reader; the tooltip beside it is not read */}
              <span className="sr-only">
                and {task.linkedPRs.length - MAX_CARD_BADGES} more pull requests
              </span>
            </span>
          )}
        </div>
      )}

      <div className="flex items-center gap-2 text-caption text-text-muted">
        {task.category && (
          <TaskType category={task.category} categories={projectCategories} data-testid="task-card-type" />
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {task.dueDate && dateOnlyKey(task.dueDate) && (
            <span
              data-testid="task-card-due"
              className={`font-mono text-caption tabular-nums ${dueDateClass(task.dueDate)}`}
            >
              {formatDateOnly(task.dueDate, { month: "short", day: "numeric" })}
            </span>
          )}
          {task.priority && (
            <span title={`${PRIORITY_LABELS[task.priority] ?? task.priority} priority`} className="flex items-center">
              <PriorityBars priority={task.priority} />
              <span className="sr-only">{PRIORITY_LABELS[task.priority] ?? task.priority} priority</span>
            </span>
          )}
          {task.assignee && typeof task.assignee === "object" && (
            <span title={task.assignee.fullName || task.assignee.username}>
              <span
                aria-hidden
                className="w-5 h-5 rounded-full text-text flex items-center justify-center text-caption font-medium"
                style={avatarStyle(task.assignee.username || task.assignee.fullName)}
              >
                {task.assignee.fullName?.charAt(0).toUpperCase() || "?"}
              </span>
              <span className="sr-only">{task.assignee.fullName || task.assignee.username}</span>
            </span>
          )}
        </span>
      </div>
    </a>

    {/* Outside the link, like the checkbox: a button inside an anchor is not a link
        the browser can offer its own actions on. The corner is a wrapper's job —
        the button carries `relative` for its own touch target, and Tailwind's
        position utilities are ordered so `relative` would win over an `absolute`
        passed in here */}
    <span className={`absolute top-2 flex items-center gap-1 ${checkboxShown ? "right-9" : "right-2"}`}>
      {/* The board's drag is native HTML5, which a touch browser never starts, so a phone
          had no way to move a card at all. Opens the same menu right-click does. */}
      {onContextMenu && offersMenu && (
        <button
          type="button"
          aria-label={`Actions for ${projectKey}-${task.taskNumber}`}
          aria-haspopup="menu"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            onContextMenu(task._id, r.left, r.bottom);
          }}
          className="focus-ring flex h-5 w-5 items-center justify-center rounded text-text-muted transition-colors hover:bg-bg-hover hover:text-text md:hidden"
        >
          <svg className="h-4 w-4" fill="currentColor" viewBox="0 0 20 20" aria-hidden>
            <circle cx="10" cy="4" r="1.6" />
            <circle cx="10" cy="10" r="1.6" />
            <circle cx="10" cy="16" r="1.6" />
          </svg>
        </button>
      )}
      <CopyTaskLink
        projectRef={projectKey}
        taskNumber={task.taskNumber}
        taskKey={`${projectKey}-${task.taskNumber}`}
      />
    </span>

    {checkboxShown && (
      <button
        type="button"
        aria-label={`Select ${projectKey}-${task.taskNumber}`}
        aria-pressed={selected}
        onClick={() => onSelect?.(task._id)}
        className={`absolute top-2 right-2 w-5 h-5 rounded border flex items-center justify-center
          transition-colors text-[10px]
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary
          ${selected
            ? "bg-primary-solid border-primary text-white"
            : "border-border bg-bg-input text-transparent hover:border-primary/50"
          }`}
      >
        {selected && "✓"}
      </button>
    )}
    </div>
  );
}
