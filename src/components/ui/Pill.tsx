import type { HTMLAttributes } from "react";

export type PillTone = "neutral" | "on" | "pro" | "warning" | "danger" | "count" | "alert";

const LABEL = "gap-1.5 border px-2.5 py-0.5 text-caption";

const TONES: Record<PillTone, string> = {
  neutral: `${LABEL} border-border bg-bg-input text-text-muted`,
  on: `${LABEL} border-success/45 bg-success/10 text-success`,
  pro: `${LABEL} border-primary/30 bg-primary/15 text-primary-on-tint`,
  warning: `${LABEL} border-warning/40 bg-warning/10 text-warning`,
  danger: `${LABEL} border-danger/40 bg-danger/10 text-danger`,
  count: "px-1.5 text-micro tabular-nums bg-bg-input text-text-muted",
  alert: "h-4 min-w-4 px-1 text-caption tabular-nums bg-danger-solid text-on-solid",
};

export function Pill({
  tone = "neutral",
  className = "",
  children,
  ...rest
}: { tone?: PillTone } & HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      data-tone={tone}
      className={`inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-full font-semibold ${TONES[tone]} ${className}`}
      {...rest}
    >
      {children}
    </span>
  );
}
