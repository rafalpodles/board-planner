"use client";

import { useRef } from "react";
import { TASK_TITLE_MAX_LENGTH } from "@/lib/identifiers";
import { useAutoGrow } from "./atoms";

interface InlineTitleProps {
  value: string;
  onChange: (value: string) => void;
  readOnly?: boolean;
}

export function InlineTitle({ value, onChange, readOnly = false }: InlineTitleProps) {
  // A textarea rather than contenteditable — it wraps like the heading it replaces
  // while staying an ordinary controlled input
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(ref, value);

  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      maxLength={TASK_TITLE_MAX_LENGTH}
      aria-label="Task title"
      readOnly={readOnly}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.preventDefault();
      }}
      className={`focus-ring -ml-1.5 w-full resize-none overflow-hidden rounded-lg bg-transparent px-1.5
        py-0.5 text-2xl font-semibold leading-tight tracking-tight text-text
        transition-colors ${readOnly ? "" : "hover:bg-bg-hover"}`}
    />
  );
}
