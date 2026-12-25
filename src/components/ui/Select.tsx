"use client";

import { SelectHTMLAttributes, forwardRef, useId } from "react";
import { FieldSize, fieldSizes } from "./field-size";

interface SelectOption {
  value: string;
  label: string;
}

interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "size"> {
  label?: string;
  error?: string;
  options: SelectOption[];
  /** Listed after `options`, each under its own heading */
  groups?: { label: string; options: SelectOption[] }[];
  placeholder?: string;
  dirty?: boolean;
  size?: FieldSize;
  /** Replaces the full width of the box around the label and field, e.g. "w-20 shrink-0" or "min-w-0 flex-1" */
  wrapperClassName?: string;
}

const renderOption = (opt: SelectOption) => (
  <option key={opt.value} value={opt.value}>
    {opt.label}
  </option>
);

export const Select = forwardRef<HTMLSelectElement, SelectProps>(
  ({ label, error, options, groups, placeholder, dirty, size = "md", wrapperClassName = "w-full", className = "", id, ...props }, ref) => {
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
          {options.map(renderOption)}
          {groups?.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.options.map(renderOption)}
            </optgroup>
          ))}
        </select>
        {error && <p className="mt-1 text-sm text-danger">{error}</p>}
      </div>
    );
  }
);

Select.displayName = "Select";
