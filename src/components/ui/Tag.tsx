import type { HTMLAttributes } from "react";

export function Tag({
  dot,
  className = "",
  children,
  ...rest
}: { dot?: string } & HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-badge bg-bg-input px-1.5 py-0.5 text-caption text-text-muted ${className}`}
      {...rest}
    >
      {dot && <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: dot }} />}
      {children}
    </span>
  );
}
