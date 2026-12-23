import type { HTMLAttributes } from "react";
import { isMachineSource, sourceLabel, sourceOf, sourceTitle } from "@/lib/activity-source-label";

export const AI_TAG_TITLE = "Written by an AI model, not a person";

export function SourceTag({
  title,
  machine = true,
  className = "",
  children,
  ...rest
}: { title: string; machine?: boolean } & Omit<HTMLAttributes<HTMLSpanElement>, "title" | "role">) {
  const tone = machine
    ? "border-primary/30 bg-primary/10 text-primary-on-tint"
    : "border-border bg-bg-input text-text-muted";
  return (
    <span
      role="img"
      title={title}
      aria-label={title}
      className={`inline-flex shrink-0 items-center whitespace-nowrap rounded-tag border px-1 text-micro uppercase ${tone} ${className}`}
      {...rest}
    >
      {children}
    </span>
  );
}

export function AiTag({ title = AI_TAG_TITLE }: { title?: string }) {
  return (
    <SourceTag data-testid="ai-badge" title={title}>
      AI
    </SourceTag>
  );
}

export function ActivitySourceTag({ source, detail, edited }: { source?: string; detail?: string; edited?: boolean }) {
  const shown = sourceOf(source);
  const title = edited ? `Last edited ${lowerFirst(sourceTitle(shown, detail))}` : sourceTitle(shown, detail);
  return (
    <SourceTag
      data-testid="source-badge"
      data-source={shown}
      data-edited={edited ? "" : undefined}
      title={title}
      machine={isMachineSource(shown)}
    >
      {edited ? `Edited · ${sourceLabel(shown)}` : sourceLabel(shown)}
    </SourceTag>
  );
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
