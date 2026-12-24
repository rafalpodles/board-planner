"use client";

interface SettingRowProps {
  label: string;
  hint?: string;
  /** Set when the control is a single form element, so the label focuses it; the hint is then `${htmlFor}-hint` */
  htmlFor?: string;
  children: React.ReactNode;
}

/**
 * One geometry for every setting: label and explanation beside the control above 640px,
 * stacked below it. Replaces the per-card layouts that made two adjacent sections look
 * like two different products.
 *
 * The control column is capped rather than filling the card. Uncapped, a full-width
 * input stretched the width of the page while a lone button floated at the 40% mark
 * with nothing aligned to it — every control now starts and ends on the same two lines.
 */
export function SettingRow({ label, hint, htmlFor, children }: SettingRowProps) {
  const Label = htmlFor ? "label" : "div";

  return (
    <div className="flex flex-col gap-2 border-b border-border py-3.5 last:border-b-0 sm:flex-row sm:items-start sm:gap-6">
      <div className="sm:w-[40%] sm:shrink-0 sm:pt-0.5">
        <Label htmlFor={htmlFor} className="block text-title-xs">
          {label}
        </Label>
        {hint && (
          <span id={htmlFor ? `${htmlFor}-hint` : undefined} className="mt-0.5 block text-xs text-text-muted">
            {hint}
          </span>
        )}
      </div>
      <div className="min-w-0 flex-1 sm:max-w-[420px]">{children}</div>
    </div>
  );
}
