"use client";

import { useEffect, useRef, useState } from "react";
import { taskPath } from "@/lib/urls";
import { Check, Copy } from "lucide-react";
import { IconButton } from "@/components/ui/IconButton";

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
    <IconButton
      size="xs"
      touchTarget="overlay"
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
      className={className}
    >
      {result === "copied" ? (
        <Check aria-hidden className="h-3.5 w-3.5 text-success" />
      ) : (
        <Copy aria-hidden className={`h-3.5 w-3.5 ${result === "failed" ? "text-danger" : ""}`} />
      )}
      <span aria-live="polite" className="sr-only">
        {result === "idle" ? "" : label}
      </span>
    </IconButton>
  );
}
