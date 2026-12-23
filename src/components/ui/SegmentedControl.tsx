"use client";

import type { ReactNode } from "react";

export interface Segment<T extends string> {
  value: T;
  label: ReactNode;
}

const heights = {
  sm: "h-11 sm:h-9",
  md: "h-11 md:h-9",
};

interface SegmentedControlProps<T extends string> {
  options: Segment<T>[];
  value: T;
  onChange: (value: T) => void;
  label: string;
  /** The breakpoint from which the track drops from a 44px touch target to `control-sm` */
  compactFrom?: keyof typeof heights;
  /** Padding and text size of each segment */
  segmentClassName?: string;
  className?: string;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  label,
  compactFrom = "sm",
  segmentClassName = "px-3 text-dense",
  className = "",
}: SegmentedControlProps<T>) {
  return (
    <div
      role="group"
      aria-label={label}
      className={`inline-flex shrink-0 items-center gap-0.5 rounded-control bg-bg-input p-0.5 ${heights[compactFrom]} ${className}`}
    >
      {options.map((o) => {
        const current = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            onClick={() => onChange(o.value)}
            aria-current={current ? "true" : undefined}
            className={`focus-ring h-full rounded-badge transition-colors ${segmentClassName} ${
              current
                ? "bg-bg-card font-medium text-text shadow-[0_0_0_1px_var(--color-border)]"
                : "text-text-muted hover:text-text"
            }`}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
