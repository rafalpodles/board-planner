"use client";

import { ChangeEvent, InputHTMLAttributes, forwardRef, useId, useState } from "react";
import { buttonClasses } from "./Button";

interface FilePickerProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value"> {
  label?: string;
  buttonLabel?: string;
  /** Overrides the name read from the input, e.g. to clear it once the file has been used */
  fileName?: string | null;
}

export const FilePicker = forwardRef<HTMLInputElement, FilePickerProps>(
  (
    {
      label,
      buttonLabel = "Choose File",
      fileName,
      id,
      disabled,
      onChange,
      onClick,
      className = "",
      "aria-describedby": describedBy,
      ...props
    },
    ref,
  ) => {
    const generated = useId();
    const inputId = id ?? generated;
    const labelId = `${inputId}-label`;
    const nameId = `${inputId}-name`;
    const [chosen, setChosen] = useState<string | null>(null);
    const shown = fileName === undefined ? chosen : fileName;

    function changed(event: ChangeEvent<HTMLInputElement>) {
      const files = event.target.files;
      setChosen(files && files.length > 0 ? Array.from(files, (f) => f.name).join(", ") : null);
      onChange?.(event);
    }

    return (
      <div className={`w-full ${className}`}>
        {label && (
          <label id={labelId} htmlFor={inputId} className="mb-1 block text-sm font-medium text-text-muted">
            {label}
          </label>
        )}
        <div className="flex min-w-0 items-center gap-3">
          {/* The real control lies over the button at zero opacity, so a click, a keypress, a test
              runner and a screen reader all reach the native file input where the button is drawn */}
          <span className="relative inline-flex shrink-0">
            <input
              ref={ref}
              id={inputId}
              type="file"
              disabled={disabled}
              aria-labelledby={label ? labelId : undefined}
              aria-describedby={[nameId, describedBy ?? ""].filter(Boolean).join(" ")}
              onChange={changed}
              onClick={(event) => {
                onClick?.(event);
                // A caller that clears the input to allow the same file again leaves nothing chosen
                // if the dialog is then cancelled, and no change event says so
                if (!event.currentTarget.value) setChosen(null);
              }}
              className={`peer absolute inset-0 m-0 h-full w-full opacity-0 ${disabled ? "cursor-not-allowed" : "cursor-pointer"}`}
              {...props}
            />
            <span
              aria-hidden
              className={`pointer-events-none ${buttonClasses("secondary", "sm")} peer-hover:bg-bg-hover
                peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2
                peer-focus-visible:outline-primary peer-disabled:opacity-50`}
            >
              {buttonLabel}
            </span>
          </span>
          <span
            id={nameId}
            data-testid="file-picker-name"
            className={`min-w-0 truncate text-meta ${shown ? "text-text" : "text-text-muted"}`}
          >
            {shown || "No file chosen"}
          </span>
        </div>
      </div>
    );
  },
);

FilePicker.displayName = "FilePicker";
