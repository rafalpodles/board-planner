"use client";

import { SelectHTMLAttributes, forwardRef, useId } from "react";
import { FieldSize, fieldSizes } from "./field-size";

interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "size"> {
  label?: string;
  error?: string;
  options: { value: string; label: string }[];
  placeholder?: string;
  dirty?: boolean;
  size?: FieldSize;
  /** Replaces the full width of the box around the label and field, e.g. "w-20 shrink-0" or "min-w-0 flex-1" */
  wrapperClassName?: string;
}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(
  ({ label, error, options, placeholder, dirty, size = "md", wrapperClassName = "w-full", className = "", id, ...props }, ref) => {
    const generated = useId();
    const selectId = id ?? generated;
    return (
      <div className={wrapperClassName}>
        {label && (
          <label
            htmlFor={selectId}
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
        <select
          ref={ref}
          id={selectId}
          className={`focus-ring w-full rounded-lg border bg-bg-input text-text ${fieldSizes[size]}
            disabled:opacity-50 disabled:pointer-events-none
            ${error ? "border-danger" : dirty ? "border-warning/60" : "border-border"}
            ${className}`}
          {...props}
        >
          {placeholder && (
            <option value="" className="text-text-muted">
              {placeholder}
            </option>
          )}
          {options.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
        {error && <p className="mt-1 text-sm text-danger">{error}</p>}
      </div>
    );
  }
);

Select.displayName = "Select";
