"use client";

import { useId } from "react";

interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  /** Says what turning it on actually does; replaces the hover-only title attributes */
  hint?: string;
  disabled?: boolean;
  dirty?: boolean;
  /** For a row that already names the setting beside the control — the label stays the
   *  accessible name rather than being dropped */
  labelHidden?: boolean;
  /** A hint drawn elsewhere that explains this control too, such as why it is off */
  describedBy?: string;
  /** A name that says more than the visible label, and contains it: "Enabled for Deploys" beside "Enabled" */
  accessibleName?: string;
}

export function Switch({
  checked,
  onChange,
  label,
  hint,
  disabled,
  dirty,
  labelHidden,
  describedBy,
  accessibleName,
}: SwitchProps) {
  const hintId = useId();
  const labelId = useId();

  return (
    <label
      className={`flex cursor-pointer items-start gap-3 ${disabled ? "cursor-not-allowed opacity-60" : ""}`}
    >
      {/* The real control lies over the track at zero opacity rather than off screen, so it has the
          track's size: a pointer, a test runner and a screen reader all find it where it is drawn */}
      <span className="relative mt-0.5 inline-flex shrink-0">
        <input
          type="checkbox"
          role="switch"
          checked={checked}
          disabled={disabled}
          aria-describedby={[hint ? hintId : "", describedBy ?? ""].filter(Boolean).join(" ") || undefined}
          // The wrapping <label> would otherwise name the control with its hint as well, and the same
          // hint is its description: said twice, and the name no longer the label a test or a person
          // looks for. `aria-label` names it directly when the row already shows the setting's name.
          aria-label={accessibleName ?? (labelHidden ? label : undefined)}
          aria-labelledby={labelHidden || accessibleName ? undefined : labelId}
          onChange={(e) => onChange(e.target.checked)}
          // 44px to a finger below sm without moving the track: the hit area reaches past it
          className={`peer absolute -inset-x-1.5 -inset-y-3 m-0 opacity-0 sm:inset-0 ${disabled ? "cursor-not-allowed" : "cursor-pointer"}`}
        />
        <span
          aria-hidden
          className={`pointer-events-none relative h-[22px] w-[38px] rounded-full transition-colors
            peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2
            peer-focus-visible:outline-primary
            after:absolute after:left-[3px] after:top-[3px] after:h-4 after:w-4 after:rounded-full
            after:transition-transform
            ${checked ? "bg-primary-solid after:translate-x-4 after:bg-white" : "bg-bg-input after:bg-text-muted"}`}
        />
      </span>
      {!labelHidden && (
        <span className="min-w-0">
          <span id={labelId} className="flex items-center gap-1.5 text-body font-medium text-text">
            {label}
            {dirty && (
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 rounded-full bg-warning"
                title="Unsaved"
              />
            )}
          </span>
          {hint && (
            <span id={hintId} className="mt-0.5 block text-xs text-text-muted">
              {hint}
            </span>
          )}
        </span>
      )}
    </label>
  );
}
