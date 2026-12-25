"use client";

import { useId, type CSSProperties } from "react";
import { Check } from "lucide-react";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { ApiCustomField } from "@/types";
import { FieldFilter, orderedOptions, pickedOptions } from "@/lib/custom-fields";

interface OptionFilterProps {
  field: ApiCustomField;
  filter: FieldFilter;
  onChange: (patch: FieldFilter) => void;
}

export function OptionFilter({ field, filter, onChange }: OptionFilterProps) {
  const labelId = useId();
  const picked = pickedOptions(filter);
  const mode = filter.mode === "all" ? "all" : "any";

  function toggle(id: string) {
    const values = picked.includes(id) ? picked.filter((v) => v !== id) : [...picked, id];
    onChange({ value: "", values, mode });
  }

  return (
    <div role="group" aria-labelledby={labelId} className="flex flex-col gap-1.5">
      <span id={labelId} className="text-caption text-text-muted">
        {field.name}
      </span>
      <div className="scroll-ring-room flex max-h-40 flex-wrap gap-1 overflow-y-auto sm:max-h-28">
        {orderedOptions(field).map((option) => {
          const on = picked.includes(option.id);
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={on}
              onClick={() => toggle(option.id)}
              style={{ "--chip": option.color } as CSSProperties}
              className={`focus-ring chip chip-custom min-h-11 max-w-full truncate rounded-full px-2 py-0.5 text-meta max-sm:px-3.5 sm:min-h-0 ${
                on ? "ring-2 ring-primary font-semibold" : "opacity-80 hover:opacity-100"
              }`}
            >
              {on && <Check aria-hidden className="mr-1 inline h-3 w-3" />}
              {option.value}
            </button>
          );
        })}
      </div>
      {picked.length > 1 && (
        <SegmentedControl
          label={`${field.name} match`}
          value={mode}
          onChange={(choice) => onChange({ mode: choice })}
          options={[
            { value: "any", label: "Any of Them" },
            { value: "all", label: "All of Them" },
          ]}
          className="w-fit"
        />
      )}
    </div>
  );
}
