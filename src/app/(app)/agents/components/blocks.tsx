"use client";

import { useDraggable, useDroppable } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { AgentBucket, ApiAgentBlock, ApiSkillSummary, OutdatedWorkers } from "@/types";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Popover } from "@/components/ui/Popover";
import { Loading } from "@/components/ui/Spinner";
import { BUCKETS } from "../catalog";
import { X } from "lucide-react";

export const NEW_PREFIX = "new:";
export const BUCKET_PREFIX = "bucket:";
export const SKILL_PREFIX = "skill:";
export const SKILLS_BUCKET = `${BUCKET_PREFIX}skills`;

export interface Entry {
  uid: string;
  key: string;
  /** Set only where this position overrides the block's own parameters. */
  params?: Record<string, string>;
}

export type Lookup = (key: string) => ApiAgentBlock | undefined;

const DOTS = { step: "bg-primary", gate: "bg-text-muted", skill: "border border-text-muted" };

function Body({ kind, name, description, problem }: { kind: keyof typeof DOTS; name: string; description: string; problem?: string }) {
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2">
        <span aria-hidden className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${DOTS[kind]}`} />
        <span className="truncate text-dense font-medium">{name}</span>
      </div>
      {problem ? (
        <p className="mt-0.5 text-meta text-danger wrap-anywhere">{problem}</p>
      ) : (
        <p className="mt-0.5 truncate text-meta text-text-muted">{description}</p>
      )}
    </div>
  );
}

export function BlockBody({ block }: { block: ApiAgentBlock }) {
  return <Body kind={block.kind} name={block.name} description={block.description} />;
}

export function SkillBody({ skill }: { skill: Pick<ApiSkillSummary, "name" | "description" | "unusable"> }) {
  return <Body kind="skill" name={skill.name} description={skill.description} problem={unusableNote(skill)} />;
}

export function PaletteItem({
  block,
  onAdd,
}: {
  block: ApiAgentBlock;
  onAdd: (bucket: AgentBucket, key: string) => void;
}) {
  const { setNodeRef, attributes, listeners, isDragging } = useDraggable({
    id: `${NEW_PREFIX}${block.key}`,
  });

  return (
    <li
      ref={setNodeRef}
      className={`flex items-center gap-2 rounded-lg border border-border bg-bg-card px-3 py-2 transition-colors hover:border-border-strong ${
        isDragging ? "opacity-40" : ""
      }`}
    >
      {/* The drag lives on the body rather than the row, so the Add control is not a button
          nested inside dnd-kit's role="button" */}
      <span {...attributes} {...listeners} className="min-w-0 flex-1 cursor-grab">
        <BlockBody block={block} />
      </span>
      <Popover
        align="right"
        width="w-44"
        label={`Where to Add ${block.name}`}
        trigger={({ toggle }) => (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={toggle}
            aria-label={`Add ${block.name} to a phase`}
            className="shrink-0"
          >
            Add
          </Button>
        )}
      >
        {({ close }) => (
          <ul className="flex flex-col">
            {BUCKETS.map((bucket) => (
              <li key={bucket.id}>
                <button
                  type="button"
                  onClick={() => {
                    onAdd(bucket.id, block.key);
                    close();
                  }}
                  className="focus-ring min-h-11 w-full rounded-md px-2 py-1.5 text-left text-dense hover:bg-bg-hover sm:min-h-0"
                >
                  {bucket.label}
                </button>
              </li>
            ))}
          </ul>
        )}
      </Popover>
    </li>
  );
}

export const unusableNote = ({ unusable }: Pick<ApiSkillSummary, "unusable">) => unusable && `Cannot be used: ${unusable}`;

function PaletteSkill({ skill, chosen, onAdd }: { skill: ApiSkillSummary; chosen: boolean; onAdd: () => void }) {
  const fixed = chosen || !!skill.unusable;
  const { setNodeRef, attributes, listeners, isDragging } = useDraggable({
    id: `${SKILL_PREFIX}${skill._id}`,
    disabled: fixed,
  });

  return (
    <li
      ref={setNodeRef}
      className={`flex items-center gap-2 rounded-lg border border-border bg-bg-card px-3 py-2 transition-colors hover:border-border-strong ${
        isDragging ? "opacity-40" : ""
      }`}
    >
      {fixed ? (
        <span className="min-w-0 flex-1">
          <SkillBody skill={skill} />
        </span>
      ) : (
        <span {...attributes} {...listeners} className="min-w-0 flex-1 cursor-grab">
          <SkillBody skill={skill} />
        </span>
      )}
      {/* Not disabled once it is added, which would take the focus off it */}
      {(chosen || !skill.unusable) && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          aria-disabled={chosen}
          aria-label={`${chosen ? "Added" : "Add"} ${skill.name}`}
          onClick={onAdd}
          className="shrink-0"
        >
          {chosen ? "Added" : "Add"}
        </Button>
      )}
    </li>
  );
}

export function Palette({
  steps,
  gates,
  skills,
  chosen,
  onAdd,
  onAddSkill,
}: {
  steps: ApiAgentBlock[];
  gates: ApiAgentBlock[];
  skills: ApiSkillSummary[];
  /** Ids of the skills the agent has: it has each once */
  chosen: string[];
  onAdd: (bucket: AgentBucket, key: string) => void;
  onAddSkill: (id: string) => void;
}) {
  return (
    <aside className="lg:sticky lg:top-4 lg:self-start">
      <h2 className="text-label-caps uppercase text-text-muted">Steps</h2>
      <p className="mb-2 mt-1 text-meta text-text-muted">Work. Each one is a fresh session.</p>
      <ul className="mb-5 flex flex-col gap-2">
        {steps.map((block) => (
          <PaletteItem key={block.key} block={block} onAdd={onAdd} />
        ))}
      </ul>

      <h2 className="text-label-caps uppercase text-text-muted">Gates</h2>
      <p className="mb-2 mt-1 text-meta text-text-muted">Checks. They only say yes or no.</p>
      <ul className="flex flex-col gap-2">
        {gates.map((block) => (
          <PaletteItem key={block.key} block={block} onAdd={onAdd} />
        ))}
      </ul>

      {skills.length > 0 && (
        <>
          <h2 className="mt-5 text-label-caps uppercase text-text-muted">Skills</h2>
          <p className="mb-2 mt-1 text-meta text-text-muted">Instructions for one kind of work.</p>
          <ul className="flex flex-col gap-2">
            {skills.map((skill) => (
              <PaletteSkill key={skill._id} skill={skill} chosen={chosen.includes(skill._id)} onAdd={() => onAddSkill(skill._id)} />
            ))}
          </ul>
        </>
      )}
    </aside>
  );
}

function SortableEntry({
  entry,
  onRemove,
  lookup,
  readOnly = false,
}: {
  entry: Entry;
  onRemove: () => void;
  lookup: Lookup;
  /** Shows the composition without the controls that edit it, for a reader who cannot save */
  readOnly?: boolean;
}) {
  const { setNodeRef, attributes, listeners, transform, transition, isDragging } = useSortable({
    id: entry.uid,
  });
  const block = lookup(entry.key);
  if (!block) return null;

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={`flex items-center gap-2 rounded-lg border border-border bg-bg-card px-3 py-2 ${
        isDragging ? "relative z-10 opacity-85" : ""
      }`}
    >
      {readOnly ? (
        <span className="min-w-0 flex-1">
          <BlockBody block={block} />
        </span>
      ) : (
        <>
          <span {...attributes} {...listeners} className="min-w-0 flex-1 cursor-grab">
            <BlockBody block={block} />
          </span>
          <IconButton variant="dangerGhost" size="xs" onClick={onRemove} aria-label={`Remove ${block.name}`}>
            <X aria-hidden className="h-4 w-4" />
          </IconButton>
        </>
      )}
    </li>
  );
}

function Drop({ id, label, hint, children }: { id: AgentBucket | "skills"; label: string; hint: string; children: React.ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: `${BUCKET_PREFIX}${id}` });

  return (
    <section className="mb-5">
      <div className="mb-1.5 flex items-baseline gap-2">
        <h2 className="text-label-caps uppercase text-text-muted">{label}</h2>
        <span className="text-meta text-text-muted">{hint}</span>
      </div>

      <div
        ref={setNodeRef}
        data-testid={`bucket-${id}`}
        className={`min-h-[72px] rounded-lg border border-dashed p-2 transition-colors ${
          isOver ? "border-primary bg-primary/5" : "border-border"
        }`}
      >
        {children}
      </div>
    </section>
  );
}

export function Bucket({
  id,
  label,
  hint,
  entries,
  onRemove,
  lookup,
  readOnly = false,
}: {
  id: AgentBucket;
  label: string;
  hint: string;
  entries: Entry[];
  onRemove: (uid: string) => void;
  lookup: Lookup;
  readOnly?: boolean;
}) {
  return (
    <Drop id={id} label={label} hint={hint}>
      <ul className="flex flex-col gap-2">
        <SortableContext
          id={`${BUCKET_PREFIX}${id}`}
          items={entries.map((e) => e.uid)}
          strategy={verticalListSortingStrategy}
        >
          {entries.map((entry) => (
            <SortableEntry
              key={entry.uid}
              entry={entry}
              lookup={lookup}
              readOnly={readOnly}
              onRemove={() => onRemove(entry.uid)}
            />
          ))}
        </SortableContext>
      </ul>

      {entries.length === 0 && (
        <p className="py-3 text-center text-meta text-text-muted">
          {readOnly ? "Nothing here." : "Drag a step or a gate here."}
        </p>
      )}
    </Drop>
  );
}

function ChosenSkill({ skill, onRemove }: { skill: Pick<ApiSkillSummary, "name" | "description" | "unusable">; onRemove?: () => void }) {
  return (
    <li className="flex items-center gap-2 rounded-lg border border-border bg-bg-card px-3 py-2">
      <span className="min-w-0 flex-1">
        <SkillBody skill={skill} />
      </span>
      {onRemove && (
        <IconButton variant="dangerGhost" size="xs" onClick={onRemove} aria-label={`Remove ${skill.name}`}>
          <X aria-hidden className="h-4 w-4" />
        </IconButton>
      )}
    </li>
  );
}

const DELETED = { name: "Deleted skill", description: "No longer in the library." };

export function SkillBucket({
  chosen,
  library,
  failed,
  busy,
  onRetry,
  onRemove,
  outdatedWorkers,
}: {
  chosen: string[];
  /** Null until it has been read */
  library: ApiSkillSummary[] | null;
  failed: boolean;
  busy: boolean;
  onRetry: () => void;
  /** Absent for a reader who cannot save */
  onRemove?: (id: string) => void;
  outdatedWorkers: OutdatedWorkers;
}) {
  const empty = !onRemove ? "Nothing here." : library?.length ? "Drag a skill here." : "No skills in the library yet.";
  return (
    <Drop id="skills" label="Skills" hint="Every step that writes gets them">
      {library ? (
        <ul className="flex flex-col gap-2">
          {chosen.map((id) => (
            <ChosenSkill
              key={id}
              skill={library.find((skill) => skill._id === id) ?? DELETED}
              onRemove={onRemove && (() => onRemove(id))}
            />
          ))}
        </ul>
      ) : failed ? (
        <LoadFailed testId="agent-skills-error" variant="row" message="Failed to load the skills." busy={busy} onRetry={onRetry} />
      ) : (
        <Loading label="Loading the skills" className="py-3" />
      )}
      {library && chosen.length === 0 && <p className="py-3 text-center text-meta text-text-muted">{empty}</p>}
      {chosen.length > 0 && outdatedWorkers && (
        <p role="status" className="px-1 pt-2 text-meta text-warning">
          {outdatedWorkers === "all" ? "Your workers" : "Some workers"} need a newer version to use skills.
        </p>
      )}
    </Drop>
  );
}
