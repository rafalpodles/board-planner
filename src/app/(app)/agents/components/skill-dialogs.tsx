"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/Button";
import { DialogActions } from "@/components/ui/DialogActions";
import { Input } from "@/components/ui/Input";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Modal } from "@/components/ui/Modal";
import { Loading } from "@/components/ui/Spinner";
import { Tag } from "@/components/ui/Tag";
import { Textarea } from "@/components/ui/Textarea";
import {
  frontmatterOf,
  isScript,
  parseSkillDraft,
  SKILL_ENTRY_FILE,
  SKILL_MAX_FILES,
  type SkillDraft,
} from "@/lib/skill-rules";
import { Footer } from "./dialogs";
import { OPEN_AT_ONCE, SkillChanges } from "./skill-changes";
import type { ApiSkill, ApiSkillSummary, SkillSource } from "@/types";

interface FileRow {
  key: number;
  path: string;
  text: string;
  added?: boolean;
}

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

const sourceAddress = ({ address, commit, path }: SkillSource) =>
  `${address}/tree/${commit}${path ? `/${path.split("/").map(encodeURIComponent).join("/")}` : ""}`;

const entryOf = (skill?: ApiSkill) => skill?.files.find((file) => file.path === SKILL_ENTRY_FILE)?.text ?? "";

function FileFields({
  file,
  label,
  folded,
  readOnly,
  onEdit,
  onRemove,
}: {
  file: FileRow;
  label: string;
  folded: boolean;
  readOnly: boolean;
  onEdit: (patch: Partial<FileRow>) => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(!folded);
  const script = isScript(file.path, file.text);
  return (
    <fieldset className={open ? "space-y-2 rounded-container border border-border p-3" : ""}>
      <legend className="sr-only">{label}</legend>
      {(folded || script) && (
        <p className="flex flex-wrap items-center gap-2">
          {folded && (
            <Button variant="link" aria-expanded={open} className="min-w-0 text-left wrap-anywhere" onClick={() => setOpen(!open)}>
              {label}
            </Button>
          )}
          {script && <Tag>Script</Tag>}
        </p>
      )}
      {open && (
        <>
          <div className="flex flex-wrap items-end gap-2">
            <Input
              label="File Name"
              wrapperClassName="min-w-0 flex-1"
              value={file.path}
              placeholder="references/format.md"
              autoFocus={file.added}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              readOnly={readOnly}
              onChange={(e) => onEdit({ path: e.target.value })}
            />
            {!readOnly && (
              <Button variant="dangerSecondary" aria-label={`Remove ${label}`} onClick={onRemove}>
                Remove
              </Button>
            )}
          </div>
          <Textarea
            label="Text"
            value={file.text}
            rows={6}
            className="font-mono sm:text-body"
            spellCheck={false}
            readOnly={readOnly}
            onChange={(e) => onEdit({ text: e.target.value })}
          />
        </>
      )}
    </fieldset>
  );
}

function SkillFields({
  skill,
  readOnly = false,
  busy,
  onBusy,
  onCancel,
  onSubmit,
  onRestore,
  restoreButton,
}: {
  skill?: ApiSkill;
  onRestore?: () => void;
  restoreButton?: React.RefObject<HTMLButtonElement | null>;
  readOnly?: boolean;
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onCancel: () => void;
  onSubmit: (draft: SkillDraft) => Promise<void>;
}) {
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [instructions, setInstructions] = useState(entryOf(skill));
  const [files, setFiles] = useState<FileRow[]>(() =>
    (skill?.files ?? []).filter((file) => file.path !== SKILL_ENTRY_FILE).map(({ path, text }, key) => ({ key, path, text }))
  );
  const nextKey = useRef(files.length);
  const addButton = useRef<HTMLButtonElement>(null);
  const folded = (skill?.files.length ?? 0) > OPEN_AT_ONCE;

  function changeInstructions(text: string) {
    if (!instructions) {
      const pasted = frontmatterOf(text);
      if (!name) setName(pasted.name);
      if (!description) setDescription(pasted.description);
    }
    setInstructions(text);
  }

  const editFile = (key: number, patch: Partial<FileRow>) =>
    setFiles((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  function removeFile(key: number) {
    flushSync(() => setFiles((rows) => rows.filter((row) => row.key !== key)));
    addButton.current?.focus();
  }

  async function submit() {
    const parsed = parseSkillDraft({
      name,
      description,
      files: [{ path: SKILL_ENTRY_FILE, text: instructions }, ...files.map(({ path, text }) => ({ path, text }))],
    });
    if (!parsed.ok) throw new Error(parsed.error);
    await onSubmit(parsed.draft);
  }

  return (
    <div className="flex flex-col gap-4">
      {readOnly && (
        <p className="text-dense text-text-muted">Only an admin can change this skill.</p>
      )}
      {skill && (
        <p className="text-meta text-text-muted">
          Edited by {skill.editedBy?.username ?? "a deleted user"} on {day(skill.editedAt)}
          {skill.source.kind === "github" && (
            <>
              {" · "}
              <a href={sourceAddress(skill.source)} target="_blank" rel="noreferrer" className="focus-ring rounded-tag text-primary hover:underline wrap-anywhere">
                From GitHub, {skill.source.commit.slice(0, 7)}
              </a>
            </>
          )}
        </p>
      )}
      {onRestore && (
        <Button ref={restoreButton} variant="secondary" size="sm" className="self-start" disabled={busy} onClick={onRestore}>
          Restore Previous Version
        </Button>
      )}
      <Input
        label="Name"
        value={name}
        placeholder="release-notes"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        readOnly={readOnly}
        required={!readOnly}
        onChange={(e) => setName(e.target.value)}
      />
      <Textarea
        label="Description"
        value={description}
        placeholder="What it does and when to use it"
        rows={2}
        readOnly={readOnly}
        onChange={(e) => setDescription(e.target.value)}
      />
      <Textarea
        label={`Instructions (${SKILL_ENTRY_FILE})`}
        value={instructions}
        placeholder={readOnly ? undefined : `Paste a whole ${SKILL_ENTRY_FILE}, or write here`}
        rows={10}
        className="font-mono sm:text-body"
        spellCheck={false}
        readOnly={readOnly}
        onChange={(e) => changeInstructions(e.target.value)}
      />
      {files.map((file, at) => (
        <FileFields
          key={file.key}
          file={file}
          label={file.path || `file ${at + 1}`}
          folded={folded && !file.added}
          readOnly={readOnly}
          onEdit={(patch) => editFile(file.key, patch)}
          onRemove={() => removeFile(file.key)}
        />
      ))}
      {readOnly ? (
        <DialogActions className="mt-2">
          <Button variant="secondary" onClick={onCancel}>
            Done
          </Button>
        </DialogActions>
      ) : (
        <>
          {files.length + 1 >= SKILL_MAX_FILES ? (
            <p role="status" className="text-meta text-text-muted">
              At most {SKILL_MAX_FILES} files, {SKILL_ENTRY_FILE} included.
            </p>
          ) : (
            <Button
              ref={addButton}
              variant="secondary"
              size="sm"
              className="self-start"
              onClick={() => setFiles((rows) => [...rows, { key: nextKey.current++, path: "", text: "", added: true }])}
            >
              + Add File
            </Button>
          )}
          {skill?.source.kind === "github" && (
            <p className="text-meta text-text-muted">Saving a change ends its updates from GitHub.</p>
          )}
          <Footer
            onCancel={onCancel}
            busy={busy}
            onBusy={onBusy}
            disabled={!name.trim()}
            onCreate={submit}
            {...(skill ? { label: "Save", busyLabel: "Saving…" } : {})}
          />
        </>
      )}
    </div>
  );
}

export function NewSkillDialog({ onClose, onCreate }: { onClose: () => void; onCreate: (draft: SkillDraft) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <Modal open onClose={onClose} closeDisabled={busy} title="New Skill" size="lg">
      <SkillFields
        busy={busy}
        onBusy={setBusy}
        onCancel={onClose}
        onSubmit={async (draft) => {
          await onCreate(draft);
          onClose();
        }}
      />
    </Modal>
  );
}

export function EditSkillDialog({
  skill,
  readOnly,
  onRead,
  onSave,
  onRestore,
  onClose,
}: {
  skill: ApiSkillSummary;
  readOnly: boolean;
  onRead: (id: string) => Promise<ApiSkill>;
  onSave: (id: string, draft: SkillDraft, revision: number) => Promise<void>;
  onRestore: (id: string, revision: number) => Promise<void>;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [stored, setStored] = useState<ApiSkill | null>(null);
  const [failure, setFailure] = useState("");
  const [restoring, setRestoring] = useState(false);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const { _id } = skill;

  const read = useCallback(async () => {
    setFailure("");
    try {
      setStored(await onRead(_id));
    } catch (err) {
      setFailure((err instanceof Error && err.message) || "Failed to load the skill.");
    }
  }, [_id, onRead]);

  useEffect(() => {
    void read();
  }, [read]);

  return (
    <Modal open onClose={onClose} closeDisabled={busy} title={skill.name} size="lg">
      {stored ? (
        <>
          {/* Kept while the previous version is read, so what was typed is still there after Cancel */}
          <div hidden={restoring}>
            <SkillFields
              skill={stored}
              readOnly={readOnly}
              busy={busy}
              onBusy={setBusy}
              onCancel={onClose}
              onRestore={!readOnly && stored.previous ? () => setRestoring(true) : undefined}
              restoreButton={restoreButton}
              onSubmit={async (draft) => {
                await onSave(_id, draft, stored.revision);
                onClose();
              }}
            />
          </div>
          {restoring && stored.previous && (
            <div className="flex flex-col gap-4">
              <SkillChanges heading="Restore Previous Version" before={stored} after={stored.previous} />
              <Footer
                onCancel={() => {
                  flushSync(() => setRestoring(false));
                  restoreButton.current?.focus();
                }}
                busy={busy}
                onBusy={setBusy}
                disabled={false}
                onCreate={async () => {
                  await onRestore(_id, stored.revision);
                  onClose();
                }}
                label="Restore"
                busyLabel="Restoring…"
              />
            </div>
          )}
        </>
      ) : failure ? (
        <LoadFailed testId="skill-error" message={failure} onRetry={read} />
      ) : (
        <Loading label="Loading the skill" className="py-8" />
      )}
    </Modal>
  );
}
