"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { DialogActions } from "@/components/ui/DialogActions";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Modal } from "@/components/ui/Modal";
import { Loading } from "@/components/ui/Spinner";
import { Tag } from "@/components/ui/Tag";
import { aroundChanges, asRanges, lineDiff, lineEndsChanged } from "@/lib/line-diff";
import { isScript, SKILL_ENTRY_FILE } from "@/lib/skill-rules";
import { Footer } from "./dialogs";
import { LeftOut } from "./github-skills";
import type { ApiSkillSummary, SkillText, SkillUpdate } from "@/types";

interface Change {
  label: string;
  state: "New" | "Removed" | "Changed";
  before: string;
  after: string;
  isScript?: boolean;
}

const placeOf = ({ label, isScript }: Change) => (label === SKILL_ENTRY_FILE ? 0 : isScript ? 1 : 2);

function changesOf(before: SkillText, after: SkillText): Change[] {
  const old = new Map(before.files.map(({ path, text }) => [path, text]));
  const now = new Map(after.files.map(({ path, text }) => [path, text]));
  const field = (label: string, from: string, to: string): Change[] => (from === to ? [] : [{ label, state: "Changed", before: from, after: to }]);
  const files = [...new Set([...now.keys(), ...old.keys()])].flatMap((path): Change[] => {
    const [from, to] = [old.get(path), now.get(path)];
    if (from === to) return [];
    const state = from === undefined ? "New" : to === undefined ? "Removed" : "Changed";
    return [{ label: path, state, before: from ?? "", after: to ?? "", isScript: [from, to].some((text) => isScript(path, text)) }];
  });
  return [
    ...field("Name", before.name, after.name),
    ...field("Description", before.description, after.description),
    ...files.sort((a, b) => placeOf(a) - placeOf(b)),
  ];
}

const LOOK = {
  same: { sign: " ", className: "", said: "" },
  added: { sign: "+", className: "bg-success/10", said: "Added: " },
  removed: { sign: "-", className: "bg-danger/10", said: "Removed: " },
};

const MAX_ROWS = 500;
/** Past this many, files begin closed and only their names are drawn */
export const OPEN_AT_ONCE = 10;

function Difference({ before, after, label }: { before: string; after: string; label: string }) {
  const [parts, otherEnds] = useMemo(() => {
    const lines = lineDiff(before, after);
    const isChanged = lines.some(({ kind }) => kind !== "same");
    return [isChanged ? aroundChanges(lines) : [], lineEndsChanged(before, after, lines)];
  }, [before, after]);
  const [all, setAll] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  return (
    <>
      {otherEnds.length > 0 && (
        <p className="mt-1 text-dense text-text-muted">
          Line ends changed on {otherEnds.length === 1 ? "line" : "lines"} {asRanges(otherEnds)}
        </p>
      )}
      {parts.length > 0 && (
        <div
          ref={box}
          tabIndex={0}
          role="group"
          aria-label={`Changes in ${label}`}
          className="focus-ring mt-2 max-h-80 overflow-auto rounded-control border border-border bg-bg-input py-2 font-mono text-meta"
        >
          {(all ? parts : parts.slice(0, MAX_ROWS)).map((part, at) =>
            part.kind === "gap" ? (
              <p key={at} className="px-3 py-1 text-text-muted">
                {part.lines} unchanged {part.lines === 1 ? "line" : "lines"}
              </p>
            ) : (
              <p key={at} className={`flex gap-2 px-3 ${LOOK[part.kind].className}`}>
                <span aria-hidden className="w-2 shrink-0 select-none">
                  {LOOK[part.kind].sign}
                </span>
                <span className="min-w-0 whitespace-pre-wrap wrap-anywhere">
                  <span className="sr-only">{LOOK[part.kind].said}</span>
                  {part.text || " "}
                </span>
              </p>
            )
          )}
        </div>
      )}
      {!all && parts.length > MAX_ROWS && (
        <Button
          variant="link"
          size="sm"
          className="mt-3.5 sm:mt-1"
          onClick={() => {
            setAll(true);
            box.current?.focus();
          }}
        >
          Show All {parts.filter(({ kind }) => kind !== "gap").length.toLocaleString("en-US")} Lines
          <span className="sr-only"> in {label}</span>
        </Button>
      )}
    </>
  );
}

function ChangedFile({ change, folded }: { change: Change; folded: boolean }) {
  const [open, setOpen] = useState(!folded);
  return (
    <li>
      <p className="flex flex-wrap items-center gap-2 text-body font-medium">
        {folded ? (
          <Button variant="link" aria-expanded={open} className="min-w-0 text-left wrap-anywhere" onClick={() => setOpen(!open)}>
            {change.label}
          </Button>
        ) : (
          <span className="min-w-0 wrap-anywhere">{change.label}</span>
        )}
        <Tag>{change.state}</Tag>
        {change.isScript && <Tag>Script</Tag>}
      </p>
      {open && <Difference {...change} />}
    </li>
  );
}

/** What one version of a skill has that the other does not, file by file */
export function SkillChanges({ before, after, heading }: { before: SkillText; after: SkillText; heading: string }) {
  const changes = useMemo(() => changesOf(before, after), [before, after]);
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    title.current?.focus();
  }, []);

  return (
    <div>
      <h3 ref={title} tabIndex={-1} className="focus-ring rounded-tag text-dense text-text-muted wrap-anywhere">
        {heading}
      </h3>
      {changes.length === 0 && <p className="mt-3 text-body">Nothing has changed.</p>}
      <ul className="mt-3 space-y-4">
        {changes.map((change) => (
          <ChangedFile key={change.label} change={change} folded={changes.length > OPEN_AT_ONCE} />
        ))}
      </ul>
    </div>
  );
}

export function UpdateSkillDialog({
  skill,
  onRead,
  onTake,
  onClose,
  returnFocusTo,
}: {
  skill: ApiSkillSummary;
  onRead: (id: string) => Promise<SkillUpdate>;
  onTake: (id: string, update: SkillUpdate) => Promise<void>;
  onClose: () => void;
  returnFocusTo: React.RefObject<HTMLButtonElement | null>;
}) {
  const [busy, setBusy] = useState(false);
  const [update, setUpdate] = useState<SkillUpdate | null>(null);
  const [failure, setFailure] = useState("");
  const { _id } = skill;

  const read = useCallback(async () => {
    setFailure("");
    try {
      setUpdate(await onRead(_id));
    } catch (error) {
      setFailure((error instanceof Error && error.message) || "Failed to load the changes.");
    }
  }, [_id, onRead]);

  useEffect(() => {
    void read();
  }, [read]);

  const isNewer = update?.after && changesOf(update.before, update.after).length > 0;
  return (
    <Modal open onClose={onClose} closeDisabled={busy} title={`Update ${skill.name}`} size="lg" returnFocusTo={returnFocusTo}>
      <div className="flex flex-col gap-4">
        {!update && (failure ? <LoadFailed testId="update-error" message={failure} onRetry={read} /> : <Loading label="Loading the changes" className="py-8" />)}
        {update?.after && (
          <SkillChanges
            heading={`${[...new Set([skill.source.commit, update.commit])].map((commit) => commit.slice(0, 7)).join(" to ")} on ${skill.source.ref}`}
            before={update.before}
            after={update.after}
          />
        )}
        {isNewer && <LeftOut {...update} />}
        {isNewer && update.agents > 0 && (
          <p className="text-dense text-text-muted">
            Used by {update.agents} {update.agents === 1 ? "agent" : "agents"}.
          </p>
        )}
        {update?.problem && (
          <p role="alert" className="text-body text-danger wrap-anywhere">
            Cannot be updated. {update.problem}.
          </p>
        )}
        {update && isNewer && (
          <Footer
            onCancel={onClose}
            busy={busy}
            onBusy={setBusy}
            disabled={false}
            onCreate={async () => {
              await onTake(_id, update);
              onClose();
            }}
            label="Update"
            busyLabel="Updating…"
          />
        )}
        {!isNewer && (
          <DialogActions>
            <Button variant="secondary" onClick={onClose}>
              Done
            </Button>
          </DialogActions>
        )}
      </div>
    </Modal>
  );
}
