"use client";

import { useEffect, useRef, useState } from "react";
import { usePanelClamp } from "@/hooks/use-panel-clamp";
import { openLayerCount } from "@/lib/focus-trap";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { ApiCustomField } from "@/types";
import {
  defaultHidden,
  hideableColumns,
  listColumns,
  ListColumnId,
  toggleColumn,
  visibleCount,
} from "@/lib/list-columns";

interface ColumnPickerProps {
  hidden: ListColumnId[];
  onChange: (hidden: ListColumnId[]) => void;
  customFields?: ApiCustomField[];
}

const row = "rounded-control px-2 py-3 hover:bg-bg-hover sm:py-1.5";

export function ColumnPicker({ hidden, onChange, customFields = [] }: ColumnPickerProps) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  // Shared with the Filters panel next to it, which had the mirror image of this defect (BP-501)
  const panel = usePanelClamp(open);

  useEffect(() => {
    if (!open) return;
    function onClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key !== "Escape" || openLayerCount() > 0) return;
      e.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }
    document.addEventListener("mousedown", onClickOutside);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onClickOutside);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const shown = visibleCount(hidden, customFields);
  const columns = hideableColumns(customFields);
  const builtIn = columns.filter((c) => !c.field);
  const fromProject = columns.filter((c) => c.field);
  const fallback = defaultHidden(customFields);
  // Compared as sets: lengths alone called any three hidden columns "default"
  const isDefault =
    hidden.length === fallback.length && fallback.every((id) => hidden.includes(id));

  return (
    <div className="relative shrink-0" ref={ref}>
      <Button
        ref={trigger}
        type="button"
        size="sm"
        variant={isDefault ? "secondary" : "selected"}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label="Choose columns"
        className="h-11 gap-1.5 max-md:w-full md:h-9"
      >
        Columns
        {!isDefault && (
          <span className="text-caption">
            {shown}/{listColumns(customFields).length}
          </span>
        )}
      </Button>

      {open && (
        <div
          ref={panel.ref}
          role="group"
          aria-label="Columns"
          style={panel.style}
          className="absolute right-0 top-full z-40 mt-1 w-56 max-w-[calc(100vw-1.5rem)] rounded-xl border border-border bg-bg-card p-2 shadow-lg"
        >
          {builtIn.map((column) => (
            <Checkbox
              key={column.id}
              label={column.label}
              checked={!hidden.includes(column.id)}
              onChange={() => onChange(toggleColumn(hidden, column.id))}
              className={row}
            />
          ))}

          {/* Kept apart, so it is obvious which columns this project invented */}
          {fromProject.length > 0 && (
            <>
              <p className="mt-2 px-2 pb-1 pt-1 text-xs font-medium text-text-muted">
                Project Fields
              </p>
              {fromProject.map((column) => (
                <Checkbox
                  key={column.id}
                  label={column.label}
                  checked={!hidden.includes(column.id)}
                  onChange={() => onChange(toggleColumn(hidden, column.id))}
                  className={row}
                />
              ))}
            </>
          )}

          <div className="mt-1 border-t border-border px-2 pt-1">
            <Button
              type="button"
              variant="linkMuted"
              size="sm"
              onClick={() => onChange(fallback)}
              disabled={isDefault}
              className="min-h-11 sm:min-h-7"
            >
              Reset to Default
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
