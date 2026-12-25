"use client";

import type { CSSProperties } from "react";
import { ChevronDown } from "lucide-react";
import { Combobox } from "@/components/ui/Combobox";
import { TOUCH_OVERLAY } from "@/components/ui/touch";

interface Column {
  id: string;
  label: string;
  color: string;
}

interface StatusPillProps {
  columns: Column[];
  status: string;
  onChange: (status: string) => void;
  readOnly?: boolean;
}

export function StatusPill({ columns, status, onChange, readOnly = false }: StatusPillProps) {
  const current = columns.find((c) => c.id === status);
  const accent = current?.color || "var(--color-primary)";

  if (readOnly) {
    return (
      <span
        data-testid="status-read-only"
        className="chip chip-custom flex min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-semibold"
        style={{ "--chip": accent } as CSSProperties}
      >
        <span aria-hidden className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ background: accent }} />
        <span className="truncate">{current?.label || status}</span>
      </span>
    );
  }

  return (
    <Combobox
      label="Status"
      value={status}
      options={columns.map((column) => ({
        value: column.id,
        label: column.label,
        color: column.color,
      }))}
      onChange={(next) => {
        if (next !== status) onChange(next);
      }}
      triggerClassName={`min-w-0 rounded-lg sm:shrink-0 ${TOUCH_OVERLAY}`}
    >
      {() => (
        // The tint lives here rather than on the trigger: `.chip` resolves `--chip` on
        // its own element, and Combobox owns the trigger's class list
        <span
          className="chip chip-custom flex min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs font-semibold"
          style={{ "--chip": accent } as CSSProperties}
        >
          <span
            aria-hidden
            className="h-[7px] w-[7px] shrink-0 rounded-full"
            style={{ background: accent }}
          />
          <span className="truncate">{current?.label || status}</span>
          <ChevronDown aria-hidden className="h-3 w-3 shrink-0 opacity-60" />
        </span>
      )}
    </Combobox>
  );
}
