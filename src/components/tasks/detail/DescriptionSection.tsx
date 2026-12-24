"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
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
        <Button type="button" variant="secondary" size="sm" onClick={() => setEditing((v) => !v)}>
          {editing ? "Done" : "Edit"}
        </Button>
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
            <Button
              type="button"
              variant="link"
              onClick={() => setExpanded((v) => !v)}
              className="self-start lg:hidden"
            >
              {expanded ? "Show Less" : "Show More"}
            </Button>
          )}
        </>
      ) : readOnly ? (
        <p className="text-sm text-text-muted">No description.</p>
      ) : (
        <Button type="button" variant="linkMuted" onClick={() => setEditing(true)} className="self-start">
          Add a description…
        </Button>
      )}
    </section>
  );
}
