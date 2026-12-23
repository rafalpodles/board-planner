"use client";

import type { CSSProperties } from "react";
import { TaskStatus, Priority } from "@/types";
import { defaultCategoryColor } from "@/lib/category-colors";

const statusAccents: Record<TaskStatus, string> = {
  planned: "var(--color-status-planned)",
  todo: "var(--color-status-todo)",
  in_progress: "var(--color-status-in-progress)",
  in_review: "var(--color-status-in-review)",
  needs_human_review: "var(--color-status-needs-human-review)",
  ready_to_test: "var(--color-status-ready-to-test)",
  done: "var(--color-status-done)",
};

const priorityAccents: Record<Priority, string> = {
  low: "var(--color-priority-low)",
  medium: "var(--color-priority-medium)",
  high: "var(--color-priority-high)",
  urgent: "var(--color-priority-urgent)",
};

export function statusAccent(status: string): string | undefined {
  return status in statusAccents ? statusAccents[status as TaskStatus] : undefined;
}

interface BadgeProps {
  children: React.ReactNode;
  variant?: "status" | "priority" | "category" | "default";
  value?: string;
  // A project-defined swatch (category, column, field option); wins over the built-in maps
  color?: string;
  accent?: string;
  className?: string;
  "data-testid"?: string;
}

export function Badge({
  children,
  variant = "default",
  value,
  color,
  accent: themeAccent,
  className = "",
  "data-testid": testId,
}: BadgeProps) {
  let accent: string | undefined = color ?? themeAccent;
  let swatch = !!color;

  if (!accent) {
    if (variant === "status" && value && value in statusAccents) {
      accent = statusAccents[value as TaskStatus];
    } else if (variant === "priority" && value && value in priorityAccents) {
      accent = priorityAccents[value as Priority];
    } else if (variant === "category") {
      accent = defaultCategoryColor(value);
      swatch = !!accent;
    }
  }

  const base = "inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium";

  if (!accent) {
    return (
      <span data-testid={testId} className={`${base} bg-bg-input text-text-muted ${className}`}>{children}</span>
    );
  }

  return (
    <span
      data-testid={testId}
      className={`${base} chip ${swatch ? "chip-custom" : ""} ${className}`}
      style={{ "--chip": accent } as CSSProperties}
    >
      {children}
    </span>
  );
}
