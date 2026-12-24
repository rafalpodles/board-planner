"use client";

import { InputHTMLAttributes, ReactNode, forwardRef, useId } from "react";
import { Check } from "lucide-react";

interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  /** Without a label the box stands alone, as in a grid cell, and needs an aria-label */
  label?: ReactNode;
  hint?: ReactNode;
}

export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(
  ({ label, hint, disabled, className = "", "aria-describedby": describedBy, ...props }, ref) => {
    const labelId = useId();
    const hintId = useId();

    const box = (
      <span className={`relative inline-flex h-4 w-4 shrink-0 ${label ? "mt-0.5" : ""}`}>
        {/* The real control lies over the box at zero opacity, so a pointer, a test runner and a
            screen reader all find it where it is drawn; below sm it reaches 44px for a finger */}
        <input
          ref={ref}
          type="checkbox"
          disabled={disabled}
          aria-labelledby={label ? labelId : undefined}
          aria-describedby={[hint ? hintId : "", describedBy ?? ""].filter(Boolean).join(" ") || undefined}
          className={`peer absolute -inset-3.5 m-0 opacity-0 sm:inset-0 ${disabled ? "cursor-not-allowed" : "cursor-pointer"}`}
          {...props}
        />
        <span
          aria-hidden
          className="pointer-events-none h-4 w-4 rounded-tag border border-text-muted bg-bg-input transition-colors
            peer-checked:border-primary-solid peer-checked:bg-primary-solid
            peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2
            peer-focus-visible:outline-primary peer-disabled:opacity-50"
        />
        <Check
          aria-hidden
          strokeWidth={3}
          className="pointer-events-none absolute inset-0 m-auto h-3 w-3 text-on-solid opacity-0 peer-checked:opacity-100"
        />
      </span>
    );

    if (!label) return <span className={`inline-flex ${className}`}>{box}</span>;

    return (
      <label
        className={`flex items-start gap-3 ${disabled ? "cursor-not-allowed" : "cursor-pointer"} ${className}`}
      >
        {box}
        <span className="min-w-0">
          <span id={labelId} className={`block text-body text-text ${disabled ? "opacity-60" : ""}`}>
            {label}
          </span>
          {hint && (
            <span id={hintId} className="mt-0.5 block text-meta text-text-muted">
              {hint}
            </span>
          )}
        </span>
      </label>
    );
  },
);

Checkbox.displayName = "Checkbox";
