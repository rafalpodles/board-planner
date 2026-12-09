"use client";

import Link from "next/link";
import { Popover } from "@/components/ui/Popover";
import { projectPath } from "@/lib/urls";
import { CopyTaskLink } from "../CopyTaskLink";
import { StatusPill } from "./StatusPill";
import { OptionItem, OptionList } from "./FieldRow";

interface Column {
  id: string;
  label: string;
  color: string;
}

interface TaskTopBarProps {
  projectName: string;
  projectRef: string;
  taskKey: string;
  taskNumber: number;
  title: string;
  /** The body's own heading has scrolled away, so the bar carries the title instead */
  showTitle: boolean;
  columns: Column[];
  status: string;
  onStatusChange: (status: string) => void;
  watching: boolean;
  watcherCount: number;
  onToggleWatch: () => void;
  onDuplicate: () => void;
  onAddChild: () => void;
  archived: boolean;
  /** Only the board's owner may delete; anybody who can edit may archive */
  canDelete: boolean;
  onArchive: () => void;
  onRestore: () => void;
  onDelete: () => void;
  onClose: () => void;
  /** What the reader's role on the board lets them do here; each absent control is one it does not */
  may: { move: boolean; watch: boolean; create: boolean; archive: boolean };
}

export function TaskTopBar({
  projectName,
  projectRef,
  taskKey,
  taskNumber,
  title,
  showTitle,
  columns,
  status,
  onStatusChange,
  watching,
  watcherCount,
  onToggleWatch,
  onDuplicate,
  onAddChild,
  archived,
  canDelete,
  onArchive,
  onRestore,
  onDelete,
  onClose,
  may,
}: TaskTopBarProps) {
  const ghost =
    "focus-ring rounded-lg border border-border px-2.5 py-1.5 text-xs text-text-muted transition-colors hover:bg-bg-hover hover:text-text";

  // Not sticky, deliberately: a sticky header is still part of the scrolled content, so it
  // travels the length of any padding above it before it engages, loses the card's border and
  // corner when it does, and an elastic overscroll drags it along with everything else. The
  // task scrolls in a box below this bar instead.
  return (
    <div
      data-testid="task-top-bar"
      className="@container flex shrink-0 items-center gap-3 border-b border-border
        bg-bg-card px-4 py-2.5 sm:px-5"
    >
      <button
        type="button"
        onClick={onClose}
        aria-label="Back"
        className="focus-ring -ml-2 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg
          text-text-muted hover:text-text sm:hidden"
      >
        ‹
      </button>

      <div className="flex min-w-0 items-center gap-2 font-mono text-xs text-text-muted">
        <Link
          href={projectPath(projectRef)}
          onClick={(e) => {
            // A plain click goes back to the board exactly as the Close button does, which
            // restores its scroll/filter state; a modified click (new tab, etc.) needs the
            // real href instead, so only intercept the plain case
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
            e.preventDefault();
            onClose();
          }}
          className="focus-ring hidden truncate rounded transition-colors hover:text-text sm:inline"
        >
          {projectName}
        </Link>
        <span aria-hidden className="hidden opacity-40 sm:inline">
          /
        </span>
        <span className="text-text">{taskKey}</span>
        <CopyTaskLink projectRef={projectRef} taskNumber={taskNumber} taskKey={taskKey} />
      </div>

      <StatusPill columns={columns} status={status} onChange={onStatusChange} readOnly={!may.move} />

      {/* Always laid out, only faded: revealing it by adding an element would reflow the bar
          mid-scroll, which is the one thing a pinned header must never do. The bar's own width
          decides whether it appears, not the viewport's — the same viewport gives this bar
          ~500px behind the sidebar and ~1240px in the modal. Under 600px the key, the status
          pill and the actions already fill the row, and the key carries the context alone. */}
      <span
        data-testid="task-top-bar-title"
        aria-hidden={!showTitle}
        className={`hidden min-w-0 flex-1 truncate text-sm font-medium text-text
          transition-opacity duration-150 @min-[600px]:block
          ${showTitle ? "opacity-100" : "opacity-0"}`}
      >
        {title}
      </span>
      <div className="flex-1 @min-[600px]:hidden" />

      {may.watch && (
        <button type="button" onClick={onToggleWatch} className={`hidden lg:block ${ghost}`}>
          {watching ? "Watching" : "Watch"}
          {watcherCount > 0 && <span className="ml-1">({watcherCount})</span>}
        </button>
      )}
      {may.create && (
        <button type="button" onClick={onDuplicate} className={`hidden lg:block ${ghost}`}>
          Duplicate
        </button>
      )}

      {/* Everything in here has its own control once there is room — Watch and Duplicate
          above, Add subtask in the linked-work section, Archive and Delete at the foot of the property
          rail. The rail itself only appears at lg, so this menu carries them until then. */}
      {(may.watch || may.create || may.archive || canDelete) && (
      <div className="lg:hidden">
        <Popover
          label="More actions"
          align="right"
          trigger={({ toggle, open }) => (
            <button
              type="button"
              onClick={toggle}
              aria-haspopup="menu"
              aria-expanded={open}
              aria-label="More actions"
              className={`${ghost} flex min-h-[44px] min-w-[44px] items-center justify-center`}
            >
              ···
            </button>
          )}
        >
          {({ close }) => (
            <OptionList label="More actions">
              {may.watch && (
                <OptionItem
                  onClick={() => {
                    onToggleWatch();
                    close();
                  }}
                >
                  {watching ? "Stop watching" : "Watch for changes"}
                </OptionItem>
              )}
              {may.create && (
                <OptionItem
                  onClick={() => {
                    onDuplicate();
                    close();
                  }}
                >
                  Duplicate
                </OptionItem>
              )}
              {may.create && (
                <OptionItem
                  onClick={() => {
                    onAddChild();
                    close();
                  }}
                >
                  Add subtask
                </OptionItem>
              )}
              {may.archive && (
                <OptionItem
                  onClick={() => {
                    if (archived) onRestore();
                    else onArchive();
                    close();
                  }}
                >
                  {archived ? "Restore task" : "Archive task"}
                </OptionItem>
              )}
              {canDelete && (
                <OptionItem
                  danger
                  onClick={() => {
                    onDelete();
                    close();
                  }}
                >
                  Delete task
                </OptionItem>
              )}
            </OptionList>
          )}
        </Popover>
      </div>
      )}

      <span aria-hidden className="hidden h-5 w-px bg-border sm:block" />
      <button
        type="button"
        onClick={onClose}
        aria-label="Close task"
        className="focus-ring hidden rounded-lg px-2 py-1 text-text-muted transition-colors hover:bg-bg-hover hover:text-text sm:block"
      >
        ✕
      </button>
    </div>
  );
}
