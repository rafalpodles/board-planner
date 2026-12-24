"use client";

import { useState } from "react";
import { ProgressBar, SectionLabel } from "./atoms";
import type { ChecklistDraftItem } from "./useTaskEditor";
import type { Trigger } from "@/hooks/use-trigger-autocomplete";
import { AutocompleteTextarea } from "@/components/ui/AutocompleteTextarea";
import { IconButton } from "@/components/ui/IconButton";
import { X } from "lucide-react";
import type { ReferenceScope } from "@/lib/task-references";
import { MarkdownContent } from "@/components/ui/MarkdownContent";

interface CriteriaSectionProps {
  items: ChecklistDraftItem[];
  onChange: (items: ChecklistDraftItem[]) => void;
  /** Same autocomplete the description and comments have; criteria refer to other tasks too */
  triggers?: Trigger[];
  /** The board, so a key written in a criterion renders as a link to that task */
  scope?: ReferenceScope | null;
  readOnly?: boolean;
}

// Stable identity, so a criteria list without triggers does not rebuild them every render
const EMPTY: Trigger[] = [];

let lastClientKey = 0;

export function CriteriaSection({ items, onChange, triggers, scope, readOnly = false }: CriteriaSectionProps) {
  // One at a time: a criterion shows its rendered text until somebody asks to change it
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const done = items.filter((i) => i.done).length;

  if (readOnly && items.length === 0) return null;

  function add() {
    if (!draft.trim()) return;
    onChange([...items, { clientKey: `new-${++lastClientKey}`, text: draft.trim(), done: false }]);
    setDraft("");
  }

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-3">
        <SectionLabel>Acceptance Criteria</SectionLabel>
        {items.length > 0 && (
          <>
            <ProgressBar done={done} total={items.length} />
            <span className="font-mono text-xs font-semibold text-text-muted">
              {done}/{items.length}
            </span>
          </>
        )}
      </div>

      <div className="flex flex-col">
        {items.map((item, i) => (
          <div
            key={item.clientKey || item._id || `new-${i}`}
            className="group -mx-2.5 flex items-start gap-3 rounded-lg px-2.5 py-2 transition-colors hover:bg-bg-hover"
          >
            <button
              type="button"
              role="checkbox"
              aria-checked={item.done}
              aria-label={item.text}
              aria-readonly={readOnly || undefined}
              disabled={readOnly}
              onClick={() =>
                onChange(items.map((it, idx) => (idx === i ? { ...it, done: !it.done } : it)))
              }
              className={`focus-ring mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border-[1.5px]
                text-caption font-extrabold transition-colors ${
                  item.done
                    ? "border-success bg-success text-bg"
                    : "border-border hover:border-text-muted"
                }`}
            >
              {item.done ? "✓" : ""}
            </button>
            {editing === i && !readOnly ? (
              <AutocompleteTextarea
                value={item.text}
                triggers={triggers ?? EMPTY}
                autoFocus
                aria-label={`Criterion ${i + 1}`}
                onChange={(text) =>
                  onChange(items.map((it, idx) => (idx === i ? { ...it, text } : it)))
                }
                onBlur={() => setEditing(null)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.preventDefault();
                }}
                className={`focus-ring min-w-0 flex-1 rounded bg-transparent text-sm leading-snug ${
                  item.done ? "text-text-muted line-through" : "text-text"
                }`}
              />
            ) : (
              // Rendered, so a task key written here is a link like it is everywhere else. A
              // textarea can only ever show it as text, which is what made this the one place the
              // reference did not work.
              readOnly ? (
                <div
                  className={`min-w-0 flex-1 whitespace-pre-wrap text-sm leading-snug ${
                    item.done ? "text-text-muted line-through" : "text-text"
                  }`}
                >
                  <MarkdownContent inline scope={scope}>
                    {item.text}
                  </MarkdownContent>
                </div>
              ) : (
              <div
                role="button"
                tabIndex={0}
                aria-label={`Criterion ${i + 1}`}
                onClick={(e) => {
                  // A link is the reader going somewhere, not asking to edit
                  if ((e.target as HTMLElement).closest("a")) return;
                  setEditing(i);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setEditing(i);
                  }
                }}
                className={`focus-ring min-w-0 flex-1 cursor-text whitespace-pre-wrap rounded text-sm leading-snug ${
                  item.done ? "text-text-muted line-through" : "text-text"
                }`}
              >
                <MarkdownContent inline scope={scope}>
                  {item.text}
                </MarkdownContent>
              </div>
              )
            )}
            {!readOnly && (
            <IconButton
              variant="dangerGhost"
              size="xs"
              aria-label={`Remove criterion ${i + 1}`}
              onClick={() => onChange(items.filter((_, idx) => idx !== i))}
              className="-mb-1 -mr-2.5 -mt-3 focus-visible:opacity-100 group-hover:opacity-100 sm:-mt-0.5 sm:mb-0.5 sm:mr-0 [@media(hover:hover)]:opacity-0"
            >
              <X aria-hidden className="h-3.5 w-3.5" />
            </IconButton>
            )}
          </div>
        ))}

        {!readOnly && (
        <div className="-mx-2.5 flex items-center gap-3 rounded-lg px-2.5 py-2">
          <span aria-hidden className="w-4 text-center text-text-muted">
            +
          </span>
          <AutocompleteTextarea
            value={draft}
            triggers={triggers ?? EMPTY}
            onChange={setDraft}
            onBlur={add}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              add();
            }}
            aria-label="Add criterion"
            placeholder="Add criterion"
            className="focus-ring min-w-0 flex-1 rounded bg-transparent text-sm leading-snug text-text placeholder:text-text-muted"
          />
        </div>
        )}
      </div>
    </section>
  );
}
