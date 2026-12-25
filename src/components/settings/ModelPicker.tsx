"use client";

import { useId } from "react";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { openrouterModel } from "@/lib/managed-models";

export interface ModelCatalogue {
  restricted: boolean;
  model: string;
  models: { id: string; name: string }[] | null;
  providers: { id: string; label: string }[] | null;
}

interface Props {
  value: string;
  onChange: (value: string) => void;
  /** A choice is final: on picking from the list, and on leaving a typed name */
  onCommit?: (value: string) => void;
  catalogue: ModelCatalogue;
  label?: string;
  ariaLabel?: string;
  /** Offered first, and picking it clears the field: a project that follows the default */
  emptyLabel?: string;
  placeholder?: string;
  className?: string;
}

/**
 * On our key only the allowed providers' models run, so those are a list and nothing else can be chosen. On the
 * organisation's own key every OpenRouter model runs: the list is a suggestion and a typed name is judged on saving.
 */
export function ModelPicker({ value, onChange, onCommit, catalogue, label, ariaLabel, emptyLabel, placeholder, className = "" }: Props) {
  const id = useId();
  const { models, restricted, providers } = catalogue;

  if (models && restricted) {
    // A bare name saved before OpenRouter (`gpt-4o-mini`) is the option that carries its qualified id
    const qualified = value ? openrouterModel(value) : "";
    const listed = models.some((m) => m.id === qualified);
    const groups = new Map<string, { id: string; name: string }[]>();
    for (const m of models) groups.set(m.id.split("/")[0], [...(groups.get(m.id.split("/")[0]) ?? []), m]);
    return (
      <Select
        id={id}
        label={label}
        aria-label={label ? undefined : ariaLabel}
        value={listed ? qualified : value}
        onChange={(e) => {
          onChange(e.target.value);
          onCommit?.(e.target.value);
        }}
        options={[
          ...(emptyLabel !== undefined ? [{ value: "", label: emptyLabel }] : []),
          ...(value && !listed ? [{ value, label: `${value} (not available on our key)` }] : []),
        ]}
        groups={[...groups].map(([provider, rows]) => ({
          label: providers?.find((p) => p.id === provider)?.label ?? provider,
          options: rows.map((m) => ({ value: m.id, label: m.name })),
        }))}
        className={className}
      />
    );
  }

  return (
    <>
      <Input
        label={label}
        aria-label={label ? undefined : ariaLabel}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={(e) => onCommit?.(e.target.value)}
        list={models ? `${id}-models` : undefined}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        className={className}
      />
      {models && (
        <datalist id={`${id}-models`}>
          {models.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </datalist>
      )}
    </>
  );
}
