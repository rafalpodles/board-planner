"use client";

import { useState } from "react";
import { MarkdownContent } from "@/components/ui/MarkdownContent";
import { MarkdownEditor } from "@/components/ui/MarkdownEditor";
import { SectionLabel } from "./atoms";
import type { ReferenceScope } from "@/lib/task-references";
import type { Trigger } from "@/hooks/use-trigger-autocomplete";

interface DescriptionSectionProps {
  value: string;
  onChange: (value: string) => void;
  onFileUpload: (file: File) => Promise<string>;
  /** Narrow screens show three lines behind a Show more, so the criteria stay in reach */
  collapsible?: boolean;
  /** The board this text belongs to, so a written task key becomes a link to that task */
  scope?: ReferenceScope | null;
  /** Autocomplete for @ and the board's key, so the description offers what the composer does */
  triggers?: Trigger[];
  readOnly?: boolean;
}

export function DescriptionSection({
  value,
  onChange,
  onFileUpload,
  collapsible = false,
  scope,
  triggers,
  readOnly = false,
}: DescriptionSectionProps) {
  const [editing, setEditing] = useState(false);
  const [expanded, setExpanded] = useState(false);

  // Clamped on narrow screens only — the rail layout has room for the whole thing
  const clamped = collapsible && !expanded ? "line-clamp-3 lg:line-clamp-none" : "";

  return (
    <section className="flex flex-col gap-2.5">
      <div className="flex items-center justify-between">
        <SectionLabel>Description</SectionLabel>
        {!readOnly && (
        <button
          type="button"
          onClick={() => setEditing((v) => !v)}
          className="focus-ring rounded-md border border-border px-2.5 py-1 text-xs text-text-muted
            transition-colors hover:bg-bg-hover hover:text-text"
        >
          {editing ? "Done" : "Edit"}
        </button>
        )}
      </div>

      {editing && !readOnly ? (
        <MarkdownEditor
          value={value}
          onChange={onChange}
          onFileUpload={onFileUpload}
          triggers={triggers}
          placeholder="Markdown supported. Use the toolbar, or Cmd/Ctrl+B and Cmd/Ctrl+I"
        />
      ) : value.trim() ? (
        <>
          <div className={`prose prose-sm max-w-none text-sm leading-relaxed ${clamped}`}>
            <MarkdownContent scope={scope}>{value}</MarkdownContent>
          </div>
          {collapsible && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="focus-ring self-start rounded-md text-sm font-medium text-primary lg:hidden"
            >
              {expanded ? "Show less" : "Show more"}
            </button>
          )}
        </>
      ) : readOnly ? (
        <p className="text-sm text-text-muted">No description.</p>
      ) : (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="focus-ring -mx-1.5 rounded-lg px-1.5 py-1 text-left text-sm text-text-muted hover:bg-bg-hover"
        >
          Add a description…
        </button>
      )}
    </section>
  );
}
