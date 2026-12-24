"use client";

import { InputHTMLAttributes, forwardRef, useId } from "react";
import { FieldSize, fieldSizes } from "./field-size";

interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  label?: string;
  error?: string;
  dirty?: boolean;
  size?: FieldSize;
  /** Replaces the full width of the box around the label and field, e.g. "w-20 shrink-0" or "min-w-0 flex-1" */
  wrapperClassName?: string;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(
  ({ label, error, dirty, size = "md", wrapperClassName = "w-full", className = "", id, "aria-describedby": describedBy, ...props }, ref) => {
    const generated = useId();
    const inputId = id ?? generated;
    const errorId = `${inputId}-error`;
    return (
      <div className={wrapperClassName}>
        {label && (
          <label
            htmlFor={inputId}
            className="flex items-center gap-2 text-sm font-medium text-text-muted mb-1"
          >
            {label}
            {dirty && (
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 rounded-full bg-warning"
                title="Unsaved"
              />
            )}
          </label>
        )}
        <input
          ref={ref}
          id={inputId}
          className={`focus-ring w-full rounded-lg border bg-bg-input text-text ${fieldSizes[size]}
            placeholder:text-text-muted
            ${error ? "border-danger" : dirty ? "border-warning/60" : "border-border"}
            ${className}`}
          aria-invalid={error ? true : undefined}
          aria-describedby={[error ? errorId : "", describedBy ?? ""].filter(Boolean).join(" ") || undefined}
          {...props}
        />
        {error && (
          <p id={errorId} className="mt-1 text-sm text-danger">
            {error}
          </p>
        )}
      </div>
    );
  }
);

Input.displayName = "Input";
