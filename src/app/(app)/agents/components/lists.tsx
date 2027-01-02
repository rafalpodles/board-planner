"use client";

import Link from "next/link";
import { useState } from "react";
import { ApiAgent, ApiAgentBlock, ApiSkillSummary, SkillCheck } from "@/types";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { IconButton } from "@/components/ui/IconButton";
import { BUCKETS, CAPABILITIES, gateKindByKey } from "../catalog";
import { formatFileSize } from "@/lib/storage-size";
import { X } from "lucide-react";

function DefaultBadge() {
  return (
    <span className="shrink-0 rounded bg-bg-input px-1.5 py-0.5 text-caption font-medium text-text-muted">
      default
    </span>
  );
}

/** The right-hand line on a row: what this block is set to, in the words of its own form. */
export function blockSummary(block: ApiAgentBlock): string {
  if (block.kind === "step") {
    if (block.deterministic) return "no model";
    const capability = CAPABILITIES.find((c) => c.value === block.capability)?.label ?? "";
    return [capability.toLowerCase(), block.provider === "codex" ? "Codex" : "", block.model].filter(Boolean).join(" · ");
  }

  const kind = block.gateKind ? gateKindByKey(block.gateKind) : undefined;
  if (!kind) return "";

  return kind.params
    .map((param) => {
      const value = block.params?.[param.key];
      if (!value) return null;
      const label =
        param.type === "select" ? (param.options?.find((o) => o.value === value)?.label ?? value) : value;
      return `${param.label.toLowerCase()} ${label}`;
    })
    .filter(Boolean)
    .join(" · ");
}

function DeleteButton({ label, onDelete }: { label: string; onDelete: () => Promise<void> }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  return (
    <>
      <IconButton
        variant="dangerGhost"
        size="xs"
        touchTarget="overlay"
        disabled={busy}
        aria-label={`Delete ${label}`}
        onClick={async (e) => {
          e.preventDefault();
          setError("");
          setBusy(true);
          try {
            await onDelete();
          } catch (err) {
            setError(err instanceof Error ? err.message : "Could not delete");
          } finally {
            setBusy(false);
          }
        }}
      >
        <X aria-hidden className="h-4 w-4" />
      </IconButton>
      {error && <p className="mt-1 w-full text-meta text-danger">{error}</p>}
    </>
  );
}

function Rows({ children }: { children: React.ReactNode }) {
  return <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-bg-card">{children}</ul>;
}

function Row({
  name,
  builtIn = false,
  summary,
  description,
  onOpen,
  action,
  note,
}: {
  name: string;
  builtIn?: boolean;
  summary: string;
  description: React.ReactNode;
  onOpen: () => void;
  action?: React.ReactNode;
  note?: React.ReactNode;
}) {
  return (
    <li className="px-3.5 py-3 transition-colors hover:bg-bg-hover">
      <div className="flex flex-wrap items-baseline gap-2">
        <Button type="button" variant="link" onClick={onOpen} className="min-w-0 text-left font-medium wrap-anywhere">
          {name}
        </Button>
        {builtIn && <DefaultBadge />}
        {summary && <span className="ml-auto shrink-0 text-caption text-text-muted">{summary}</span>}
        {action}
      </div>
      <p className="mt-0.5 break-words text-dense text-text-muted">{description}</p>
      {note}
    </li>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-lg border border-dashed border-border px-3.5 py-6 text-center text-dense text-text-muted">
      {children}
    </p>
  );
}

export function BlockList({
  rows,
  onDelete,
  onEdit,
  returnFocusTo,
}: {
  rows: ApiAgentBlock[];
  onDelete?: (blockId: string) => Promise<void>;
  onEdit: (block: ApiAgentBlock) => void;
  returnFocusTo: React.RefObject<HTMLElement | null>;
}) {
  const [deleting, setDeleting] = useState<ApiAgentBlock | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function confirmDelete() {
    if (!deleting || !onDelete) return;
    setBusy(true);
    setError("");
    try {
      await onDelete(deleting._id);
      setDeleting(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Rows>
        {rows.map((row) => (
          <Row
            key={row.key}
            name={row.name}
            builtIn={row.builtIn}
            summary={blockSummary(row)}
            description={row.description}
            onOpen={() => onEdit(row)}
            action={
              onDelete &&
              !row.builtIn && (
                <IconButton
                  variant="dangerGhost"
                  size="xs"
                  touchTarget="overlay"
                  aria-label={`Delete ${row.name}`}
                  onClick={() => {
                    setError("");
                    setDeleting(row);
                  }}
                >
                  <X aria-hidden className="h-4 w-4" />
                </IconButton>
              )
            }
          />
        ))}
      </Rows>
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => void confirmDelete()}
        title={`Delete ${deleting?.name ?? ""}?`}
        message={deleting?.kind === "step" ? "Its text cannot be brought back." : "It cannot be brought back."}
        loading={busy}
        error={error}
        returnFocusTo={returnFocusTo}
      />
    </>
  );
}

function CheckNote({ skill, check, onUpdate }: { skill: ApiSkillSummary; check?: SkillCheck; onUpdate: () => void }) {
  if (check?.commit) {
    return (
      <Button variant="link" size="sm" className="mt-3.5 sm:mt-1" onClick={onUpdate}>
        Update Available<span className="sr-only"> for {skill.name}</span>
      </Button>
    );
  }
  if (!check?.problem) return null;
  return <p className={`mt-1 text-dense wrap-anywhere ${check.reason === "failed" ? "text-danger" : "text-text-muted"}`}>{check.problem}</p>;
}

export function SkillList({
  rows,
  checks,
  onDelete,
  onEdit,
  onUpdate,
}: {
  rows: ApiSkillSummary[];
  /** What the last check said of each skill, by its id */
  checks: ReadonlyMap<string, SkillCheck>;
  onDelete?: (skill: ApiSkillSummary) => void;
  onUpdate: (skill: ApiSkillSummary) => void;
  onEdit: (skill: ApiSkillSummary) => void;
}) {
  if (rows.length === 0) return <Empty>No skills yet.</Empty>;

  return (
    <Rows>
      {rows.map((row) => (
        <Row
          key={row._id}
          name={row.name}
          summary={`${row.files.length} ${row.files.length === 1 ? "file" : "files"} · ${formatFileSize(row.bytes)}`}
          description={<span className="line-clamp-2">{row.description}</span>}
          onOpen={() => onEdit(row)}
          note={<CheckNote skill={row} check={checks.get(row._id)} onUpdate={() => onUpdate(row)} />}
          action={
            onDelete && (
              <IconButton
                variant="dangerGhost"
                size="xs"
                touchTarget="overlay"
                aria-label={`Delete ${row.name}`}
                onClick={() => onDelete(row)}
              >
                <X aria-hidden className="h-4 w-4" />
              </IconButton>
            )
          }
        />
      ))}
    </Rows>
  );
}

function countOf(agent: ApiAgent): string {
  const count = BUCKETS.reduce((n, b) => n + (agent.composition[b.id]?.length ?? 0), 0);
  return count === 0 ? "Nothing in it yet" : `${count} in sequence`;
}

export function AgentList({
  rows,
  empty,
  onDelete,
}: {
  rows: ApiAgent[];
  empty: string;
  onDelete?: (agentId: string) => Promise<void>;
}) {
  if (rows.length === 0) return <Empty>{empty}</Empty>;

  return (
    <Rows>
      {rows.map((agent) => (
        <li key={agent._id}>
          <Link
            href={`/agents/${agent._id}`}
            className="focus-ring block px-3.5 py-3 transition-colors hover:bg-bg-hover"
          >
            <div className="flex items-baseline gap-2">
              <span className="text-body font-medium">{agent.name}</span>
              {agent.projectName && (
                <span className="text-caption text-text-muted">{agent.projectName}</span>
              )}
              <span className="ml-auto shrink-0 text-caption text-text-muted">{countOf(agent)}</span>
              {onDelete && !agent.builtIn && (
                <DeleteButton label={agent.name} onDelete={() => onDelete(agent._id)} />
              )}
            </div>
            <p className="mt-0.5 text-dense text-text-muted">
              {agent.description || "No description yet."}
            </p>
          </Link>
        </li>
      ))}
    </Rows>
  );
}

export function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <section className="mb-8">
      <h2 className="text-label-caps uppercase text-text-muted">{title}</h2>
      <p className="mb-2.5 mt-1 text-dense text-text-muted">{hint}</p>
      {children}
    </section>
  );
}
