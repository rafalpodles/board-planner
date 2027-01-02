"use client";

import { useRef, type CSSProperties } from "react";
import { ApiBoardTask, ApiCustomField, ApiProjectCategory, PRIORITY_LABELS } from "@/types";
import { ageAt, QUIET_MS, runLook } from "@/lib/run-state";
import { PriorityBars } from "@/components/tasks/detail/atoms";
import { categoryColor, categoryTint } from "@/lib/category-colors";
import { cardBadges } from "@/lib/custom-fields";
import { taskPath } from "@/lib/urls";
import { dateOnlyKey, dueDateClass, formatDateOnly } from "@/lib/date-only";
import { CopyTaskLink } from "@/components/tasks/CopyTaskLink";
import { PullRequestState } from "@/components/tasks/PullRequestBadge";
import { EpicProgress } from "@/components/tasks/EpicProgress";
import { HoldLabel } from "@/components/tasks/HoldLabel";
import { TaskType } from "@/components/tasks/TaskType";
import { avatarStyle } from "@/lib/avatar-color";
import { Tag } from "@/components/ui/Tag";
import { IconButton } from "@/components/ui/IconButton";
import { CornerDownRight, Ellipsis, RefreshCw, Square, SquareCheck } from "lucide-react";

// A card is a summary; past a few badges it stops being one
const MAX_CARD_BADGES = 3;

interface TaskCardProps {
  task: ApiBoardTask;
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
  const hold = running ? undefined : task.hold;
  // Ages are server-measured; the board repolls, so no local ticking is needed here. Shares
  // ExecutionPanel's threshold rather than a second opinion: a card claiming a run is alive
  // while the task's own panel calls it silent is worse than either verdict on its own.
  // Falls back to startedAt: phase events are fire-and-forget and may be dropped, so a worker
  // that claimed a task and died before its first report has no phaseAt at all — silence
  // measured from the claim still catches it, where an absent phaseAt would read as live for
  // the whole two-hour lease.
  const quietFor = run ? ageAt(run.phaseAt ?? run.startedAt, run.asOf, 0) : NaN;
  const quiet = hold ? hold.quiet : Number.isFinite(quietFor) && quietFor > QUIET_MS;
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
        ${running || hold ? (quiet ? "task-running run-quiet" : "task-running") : ""}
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
      <div className={`flex flex-wrap items-center gap-2 mb-1.5 ${checkboxShown ? "pr-28 sm:pr-19 md:pr-14" : "pr-16 sm:pr-12 md:pr-8"}`}>
        <span className="text-xs font-mono tabular-nums text-text-muted flex items-center gap-1">
          {task.recurrence && (
            <RefreshCw aria-hidden className="w-3 h-3 text-text-muted" />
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

      {hold && (
        <div className="mb-1">
          <HoldLabel hold={hold} where="card" asks={task.waitingFor?.reason === "question"} />
        </div>
      )}

      {task.parent && (
        <p
          data-testid="card-parent"
          title={`Parent: ${projectKey}-${task.parent.taskNumber} ${task.parent.title}`}
          className="mb-0.5 flex items-center gap-1 text-caption text-text-muted"
        >
          <CornerDownRight aria-hidden className="h-3 w-3 shrink-0" />
          <span className="sr-only">Parent </span>
          <span className="shrink-0 font-mono tabular-nums">{projectKey}-{task.parent.taskNumber}</span>
          <span aria-hidden className="shrink-0">·</span>
          <span className="min-w-0 truncate">{task.parent.title}</span>
        </p>
      )}

      <h3 className={`text-sm font-medium leading-5 mb-3 line-clamp-2 wrap-anywhere ${task.archivedAt ? "text-text-muted" : ""}`}>{task.title}</h3>

      {shownBadges.length > 0 && (
        <div className="flex flex-wrap gap-1 mb-2">
          {shownBadges.map((badge) => (
            <Tag key={badge.key} dot={badge.color} className="max-w-full min-w-0" title={badge.label}>
              <span className="truncate">{badge.label}</span>
            </Tag>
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
              <Tag dot="var(--color-warning)">
                Blocked ({blocked})
              </Tag>
            )}
            {relates > 0 && (
              <Tag>
                Relates ({relates})
              </Tag>
            )}
            {duplicates > 0 && (
              <Tag>
                Duplicate ({duplicates})
              </Tag>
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

      <div className="flex flex-wrap items-center gap-2 text-caption text-text-muted">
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
    <span
      className={`absolute top-2 flex items-center gap-5 sm:gap-1 ${checkboxShown ? "right-13 sm:right-9" : "right-2"}`}
    >
      {/* The board's drag is native HTML5, which a touch browser never starts, so a phone
          had no way to move a card at all. Opens the same menu right-click does. */}
      {onContextMenu && offersMenu && (
        <IconButton
          size="xs"
          touchTarget="overlay"
          aria-label={`Actions for ${projectKey}-${task.taskNumber}`}
          aria-haspopup="menu"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            onContextMenu(task._id, r.left, r.bottom);
          }}
          className="md:hidden"
        >
          <Ellipsis aria-hidden className="h-4 w-4" />
        </IconButton>
      )}
      <CopyTaskLink
        projectRef={projectKey}
        taskNumber={task.taskNumber}
        taskKey={`${projectKey}-${task.taskNumber}`}
      />
    </span>

    {checkboxShown && (
      <span className="absolute right-2 top-2 flex">
        <IconButton
          size="xs"
          touchTarget="overlay"
          aria-label={`Select ${projectKey}-${task.taskNumber}`}
          aria-pressed={selected}
          onClick={() => onSelect?.(task._id)}
        >
          {selected ? (
            <SquareCheck aria-hidden className="h-4 w-4 text-primary" />
          ) : (
            <Square aria-hidden className="h-4 w-4" />
          )}
        </IconButton>
      </span>
    )}
    </div>
  );
}
