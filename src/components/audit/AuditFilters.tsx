"use client";

import { FormEvent, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";

export interface AuditFilterValues {
  from: string;
  to: string;
  action: string;
  actor: string;
}

export const NO_AUDIT_FILTERS: AuditFilterValues = { from: "", to: "", action: "", actor: "" };

export function auditQuery(filters: AuditFilterValues, extra: Record<string, string> = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...filters, ...extra })) {
    if (value.trim()) query.set(key, value.trim());
  }
  const text = query.toString();
  return text ? `?${text}` : "";
}

export function AuditFilters({
  actions,
  applied,
  onApply,
  exportUrl,
}: {
  actions: { value: string; label: string }[];
  applied: AuditFilterValues;
  onApply: (filters: AuditFilterValues) => void;
  exportUrl: string;
}) {
  const [draft, setDraft] = useState<AuditFilterValues>(applied);
  const set = (key: keyof AuditFilterValues) => (value: string) => setDraft((d) => ({ ...d, [key]: value }));
  const invalidRange = !!draft.from && !!draft.to && draft.from > draft.to;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!invalidRange) onApply(draft);
  }

  return (
    <form
      onSubmit={submit}
      aria-label="Filter the audit log"
      className="mb-4 flex flex-wrap items-start gap-x-3 gap-y-2"
    >
      <div className="w-full sm:w-40">
        <Input label="From" type="date" value={draft.from} onChange={(e) => set("from")(e.target.value)} />
      </div>
      <div className="w-full sm:w-40">
        <Input
          label="To"
          type="date"
          value={draft.to}
          onChange={(e) => set("to")(e.target.value)}
          error={invalidRange ? "Must not be before From" : undefined}
        />
      </div>
      <div className="w-full sm:w-52">
        <Select
          label="Action"
          placeholder="Any action"
          options={actions}
          value={draft.action}
          onChange={(e) => set("action")(e.target.value)}
        />
      </div>
      <div className="w-full sm:w-40">
        <Input
          label="Actor"
          placeholder="Username"
          value={draft.actor}
          maxLength={100}
          onChange={(e) => set("actor")(e.target.value)}
        />
      </div>
      {/* Level with the fields rather than their labels: the label row is 24px tall */}
      <div className="flex flex-wrap items-center gap-2 sm:mt-6">
        <Button type="submit" size="sm" disabled={invalidRange}>
          Apply
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => {
            setDraft(NO_AUDIT_FILTERS);
            onApply(NO_AUDIT_FILTERS);
          }}
        >
          Clear
        </Button>
      </div>
      <span className="flex flex-wrap items-center gap-2 text-sm text-text-muted sm:ml-auto sm:mt-6">
        Export
        <a
          className="focus-ring rounded-lg border border-border bg-bg-input px-3 py-1.5 text-text hover:bg-bg-hover"
          href={`${exportUrl}${auditQuery(applied, { format: "csv" })}`}
          download
        >
          CSV
        </a>
        <a
          className="focus-ring rounded-lg border border-border bg-bg-input px-3 py-1.5 text-text hover:bg-bg-hover"
          href={`${exportUrl}${auditQuery(applied, { format: "ndjson" })}`}
          download
        >
          NDJSON
        </a>
      </span>
    </form>
  );
}
