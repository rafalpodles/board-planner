"use client";

import { useEffect, useRef, useState } from "react";
import { taskPath } from "@/lib/urls";
import { Check, Copy } from "lucide-react";

const FEEDBACK_MS = 2000;

interface CopyTaskLinkProps {
  projectRef: string;
  taskNumber: number;
  taskKey: string;
  className?: string;
}

type Result = "idle" | "copied" | "failed";

export function CopyTaskLink({ projectRef, taskNumber, taskKey, className = "" }: CopyTaskLinkProps) {
  const [result, setResult] = useState<Result>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    []
  );

  function show(next: Result) {
    setResult(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setResult("idle"), FEEDBACK_MS);
  }

  async function copy() {
    const url = new URL(taskPath(projectRef, taskNumber), window.location.origin).toString();
    try {
      await navigator.clipboard.writeText(url);
      show("copied");
    } catch {
      show("failed");
    }
  }

  const label =
    result === "copied" ? "Copied!" : result === "failed" ? "Copy failed" : `Copy link to ${taskKey}`;

  return (
    <button
      type="button"
      aria-label={`Copy link to ${taskKey}`}
      title={label}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        copy();
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        // Same collision as the card's own Enter: the board's handler sits on the
        // node React delegates from, which only the native stop reaches
        e.stopPropagation();
        e.nativeEvent.stopImmediatePropagation();
      }}
      className={`focus-ring relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded
        text-text-muted opacity-60 transition-colors hover:bg-bg-hover hover:text-text hover:opacity-100
        focus-visible:opacity-100
        after:absolute after:left-1/2 after:top-1/2 after:h-9 after:w-9 after:-translate-x-1/2
        after:-translate-y-1/2 after:content-[''] sm:after:hidden
        ${result === "copied" ? "text-success opacity-100" : ""}
        ${result === "failed" ? "text-danger opacity-100" : ""}
        ${className}`}
    >
      {result === "copied" ? (
        <Check aria-hidden className="h-3.5 w-3.5" />
      ) : (
        <Copy aria-hidden className="h-3.5 w-3.5" />
      )}
      <span aria-live="polite" className="sr-only">
        {result === "idle" ? "" : label}
      </span>
    </button>
  );
}
