"use client";

import { useEffect, useRef, useState } from "react";
import { ApiProjectColumn, ApiSprint } from "@/types";
import { effectiveColumns } from "@/lib/columns";
import { openLayerCount } from "@/lib/focus-trap";

interface TaskContextMenuProps {
  x: number;
  y: number;
  currentStatus: string;
  sprints?: ApiSprint[];
  columns?: ApiProjectColumn[];
  currentSprint?: string | null;
  selectedCount?: number;
  archived?: boolean;
  canMove?: boolean;
  canArchive?: boolean;
  canDuplicate?: boolean;
  canDelete?: boolean;
  onArchive: () => void;
  onStatusChange: (status: string) => void;
  onSprintChange?: (sprintId: string | null) => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onClose: () => void;
}

export function TaskContextMenu({
  x,
  y,
  currentStatus,
  sprints = [],
  columns,
  currentSprint,
  selectedCount = 1,
  archived = false,
  canMove = true,
  canArchive = true,
  canDuplicate = true,
  canDelete = false,
  onArchive,
  onStatusChange,
  onSprintChange,
  onDuplicate,
  onDelete,
  onClose,
}: TaskContextMenuProps) {
  const offersSprints = !!onSprintChange && (sprints.length > 0 || !!currentSprint || selectedCount > 1);
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: x, top: y });

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onCloseRef.current();
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      if (openLayerCount() === 0) e.stopPropagation();
      onCloseRef.current();
    }
    // BP-522: a dep on onClose resubscribes mid-dispatch, and a listener added during a
    // dispatch never sees that event
    document.addEventListener("mousedown", handleClick);
    document.addEventListener("keydown", handleKey, true);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleKey, true);
    };
  }, []);

  // Adjust position to stay within viewport
  useEffect(() => {
    if (!ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = x;
    let top = y;
    if (left + rect.width > vw) left = vw - rect.width - 8;
    if (top + rect.height > vh) top = vh - rect.height - 8;
    if (left < 0) left = 8;
    if (top < 0) top = 8;
    if (left !== x || top !== y) setPosition({ left, top });
  }, [x, y]);

  const style: React.CSSProperties = {
    position: "fixed",
    left: position.left,
    top: position.top,
    zIndex: 100,
  };

  return (
    <div
      ref={ref}
      role="menu"
      data-testid="task-context-menu"
      style={style}
      className="grid max-w-80 grid-cols-[minmax(0,1fr)] break-words bg-bg-card border border-border rounded-lg shadow-lg py-1 min-w-[160px] max-h-[calc(100dvh-1rem)] overflow-y-auto text-sm"
    >
      {selectedCount > 1 && (
        <div className="px-3 py-1.5 text-xs font-medium text-primary border-b border-border mb-1">
          {selectedCount} tasks selected
        </div>
      )}
      {canMove && (
        <div className="px-3 py-1.5 text-xs text-text-muted font-medium">
          Move to
        </div>
      )}
      {canMove && effectiveColumns(columns).filter((c) => selectedCount > 1 || c.id !== currentStatus).map((c) => (
        <button
          type="button"
          key={c.id}
          onClick={() => { onStatusChange(c.id); onClose(); }}
          className="focus-ring-inset min-h-11 w-full px-3 py-1.5 text-left transition-colors hover:bg-bg-input sm:min-h-0"
        >
          {c.label}
        </button>
      ))}
      {offersSprints && (
        <>
          {canMove && <div className="border-t border-border my-1" />}
          {sprints.length > 0 && (
            <>
              <div className="px-3 py-1.5 text-xs text-text-muted font-medium">
                Move to Sprint
              </div>
              {sprints.map((s) => (
                <button
                  type="button"
                  key={s._id}
                  disabled={selectedCount === 1 && s._id === currentSprint}
                  onClick={() => { onSprintChange(s._id); onClose(); }}
                  className="focus-ring-inset min-h-11 w-full px-3 py-1.5 text-left transition-colors hover:bg-bg-input sm:min-h-0
                    disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-default"
                >
                  {s.name}
                  {s.status === "active" && (
                    <span className="text-xs text-primary ml-1">(Active)</span>
                  )}
                </button>
              ))}
            </>
          )}
          {(currentSprint || selectedCount > 1) && (
            <button
              type="button"
              onClick={() => { onSprintChange(null); onClose(); }}
              className="focus-ring-inset min-h-11 w-full px-3 py-1.5 text-left transition-colors hover:bg-bg-input sm:min-h-0 text-text-muted"
            >
              Remove From Sprint
            </button>
          )}
        </>
      )}
      {(canMove || offersSprints) && (canDuplicate || canArchive || canDelete) && (
        <div className="border-t border-border my-1" />
      )}
      {selectedCount === 1 && canDuplicate && (
        <button
          type="button"
          onClick={() => { onDuplicate(); onClose(); }}
          className="focus-ring-inset min-h-11 w-full px-3 py-1.5 text-left transition-colors hover:bg-bg-input sm:min-h-0"
        >
          Duplicate
        </button>
      )}
      {canArchive && (
        <button
          type="button"
          onClick={() => { onArchive(); onClose(); }}
          className="focus-ring-inset min-h-11 w-full px-3 py-1.5 text-left transition-colors hover:bg-bg-input sm:min-h-0"
        >
          {selectedCount > 1 ? `Archive ${selectedCount} Tasks` : archived ? "Restore" : "Archive"}
        </button>
      )}
      {canDelete && (
        <button
          type="button"
          onClick={() => { onDelete(); onClose(); }}
          className="focus-ring-inset min-h-11 w-full px-3 py-1.5 text-left transition-colors hover:bg-bg-input sm:min-h-0 text-danger"
        >
          {selectedCount > 1 ? `Delete ${selectedCount} Tasks` : "Delete"}
        </button>
      )}
    </div>
  );
}
