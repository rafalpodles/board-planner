"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Input } from "@/components/ui/Input";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Modal } from "@/components/ui/Modal";
import { Loading } from "@/components/ui/Spinner";
import { libraryProblem } from "@/lib/skill-rules";
import { formatFileSize } from "@/lib/storage-size";
import { Footer } from "./dialogs";
import type { FoundSkill, FoundSkills, SkillAddResult } from "@/types";

type ReadFile = (found: FoundSkills, path: string, sha: string) => Promise<string>;

const count = (many: number, one: string) => `${many} ${many === 1 ? one : `${one}s`}`;

/** What the library would hold with these added, or why it cannot hold them */
function roomFor(library: FoundSkills["library"], skills: readonly FoundSkill[]): string | null {
  return libraryProblem(library.skills + skills.length, library.bytes + skills.reduce((sum, skill) => sum + skill.bytes, 0));
}

function thatFit({ library, skills }: FoundSkills): Set<string> {
  const fitting: FoundSkill[] = [];
  for (const skill of skills) {
    if (!skill.problem && !roomFor(library, [...fitting, skill])) fitting.push(skill);
  }
  return new Set(fitting.map((skill) => skill.path));
}

function FileText({ read }: { read: () => Promise<string> }) {
  const [text, setText] = useState<string | null>(null);
  const [failure, setFailure] = useState("");
  const readNow = useRef(read);

  async function load() {
    setFailure("");
    try {
      setText(await readNow.current());
    } catch (error) {
      setFailure((error instanceof Error && error.message) || "Failed to load the file.");
    }
  }

  useEffect(() => {
    void load();
  }, []);

  if (failure) return <LoadFailed testId="found-file-error" variant="row" message={failure} onRetry={load} />;
  if (text === null) return <Loading label="Loading the file" className="py-4" />;
  return (
    <pre
      tabIndex={0}
      className="focus-ring max-h-80 overflow-auto rounded-lg border border-border bg-bg-input p-3 font-mono text-meta whitespace-pre-wrap wrap-anywhere"
    >
      {text}
    </pre>
  );
}

function FoundFiles({ skill, read }: { skill: FoundSkill; read: (path: string, sha: string) => Promise<string> }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <ul className="mt-2 space-y-2 text-dense">
      {skill.files.map(({ path, bytes, sha }) => (
        <li key={path}>
          <Button
            variant="link"
            aria-expanded={open === path}
            className="text-left wrap-anywhere"
            onClick={() => setOpen(open === path ? null : path)}
          >
            {path}
          </Button>{" "}
          <span className="text-meta text-text-muted">{formatFileSize(bytes)}</span>
          {open === path && <FileText read={() => read(skill.path ? `${skill.path}/${path}` : path, sha)} />}
        </li>
      ))}
      {skill.leftOut.map(({ path, reason }) => (
        <li key={path} className="text-text-muted wrap-anywhere">
          {path} <span className="text-meta">Left out: {reason.toLowerCase()}</span>
        </li>
      ))}
      {skill.leftOutMore > 0 && <li className="text-text-muted">{count(skill.leftOutMore, "more file")} left out</li>}
    </ul>
  );
}

function FoundRow({
  skill,
  checked,
  problem,
  added,
  busy,
  onCheck,
  read,
}: {
  skill: FoundSkill;
  checked: boolean;
  problem: string | null;
  added: boolean;
  busy: boolean;
  onCheck: (checked: boolean) => void;
  read: (path: string, sha: string) => Promise<string>;
}) {
  const [open, setOpen] = useState(false);
  const left = skill.leftOut.length + skill.leftOutMore;
  return (
    <li className="px-3.5 py-3">
      <Checkbox
        label={<span className="font-medium wrap-anywhere">{skill.name}</span>}
        hint={<span className="line-clamp-2 wrap-anywhere">{skill.description}</span>}
        checked={checked}
        disabled={busy || added || (problem !== null && !checked)}
        onChange={(event) => onCheck(event.target.checked)}
      />
      <div className="pl-7">
        {added ? (
          <p className="mt-1 text-dense text-success">Added</p>
        ) : (
          problem && <p className="mt-1 text-dense text-danger wrap-anywhere">{problem}</p>
        )}
        <Button
          variant="link"
          size="sm"
          className="mt-1"
          aria-expanded={open}
          aria-label={`${open ? "Hide" : "Show"} the files of ${skill.name}`}
          onClick={() => setOpen(!open)}
        >
          {count(skill.files.length, "file")}, {formatFileSize(skill.bytes)}
          {left > 0 && `, ${left} left out`}
        </Button>
        {open && <FoundFiles skill={skill} read={read} />}
      </div>
    </li>
  );
}

export function GitHubSkillsDialog({
  onClose,
  onFind,
  onReadFile,
  onAdd,
}: {
  onClose: () => void;
  onFind: (address: string) => Promise<FoundSkills>;
  onReadFile: ReadFile;
  onAdd: (found: FoundSkills, paths: string[]) => Promise<SkillAddResult[]>;
}) {
  const [busy, setBusy] = useState(false);
  const [address, setAddress] = useState("");
  const [found, setFound] = useState<FoundSkills | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [added, setAdded] = useState<Set<string>>(new Set());
  const [refused, setRefused] = useState<Map<string, string>>(new Map());
  const heading = useRef<HTMLParagraphElement>(null);
  const hintId = useId();

  useEffect(() => {
    if (found) heading.current?.focus();
  }, [found]);

  const skills = found?.skills ?? [];
  const chosen = skills.filter((skill) => picked.has(skill.path));
  const taken = skills.filter((skill) => picked.has(skill.path) || added.has(skill.path));
  const possible = found ? thatFit(found) : new Set<string>();

  function change(text: string) {
    setAddress(text);
    setFound(null);
  }

  async function find() {
    const answer = await onFind(address);
    if (answer.skills.length === 0) throw new Error("No skills there. A skill is a folder with a SKILL.md.");
    setPicked(thatFit(answer));
    setAdded(new Set());
    setRefused(new Map());
    setFound(answer);
  }

  async function add(from: FoundSkills) {
    const results = await onAdd(from, chosen.map((skill) => skill.path));
    const done = new Set(results.filter((result) => result.added).map((result) => result.path));
    const left = chosen.filter((skill) => !done.has(skill.path));
    if (left.length === 0) return onClose();
    setAdded(new Set([...added, ...done]));
    setPicked(new Set(left.map((skill) => skill.path)));
    setRefused(new Map(results.flatMap(({ path, error }) => (error ? [[path, error] as const] : []))));
    throw new Error(`${count(left.length, "skill")} not added.`);
  }

  function pick(path: string, on: boolean) {
    const next = new Set(picked);
    if (on) next.add(path);
    else next.delete(path);
    setPicked(next);
  }

  return (
    <Modal open onClose={onClose} closeDisabled={busy} title="Add from GitHub" size="lg">
      <div className="flex flex-col gap-4">
        <div>
          <Input
            label="Address"
            value={address}
            placeholder="https://github.com/owner/repository"
            type="url"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            readOnly={busy}
            aria-describedby={hintId}
            onChange={(event) => change(event.target.value)}
          />
          <p id={hintId} className="mt-1 text-meta text-text-muted">
            A public repository, or a folder in it.
          </p>
        </div>
        {found && (
          <div>
            <div className="mb-2 flex flex-wrap items-baseline gap-x-3">
              <p ref={heading} tabIndex={-1} className="focus-ring rounded text-dense text-text-muted wrap-anywhere">
                {count(skills.length, "skill")} at {[found.ref, found.commit.slice(0, 7)].filter(Boolean).join(", ")}
              </p>
              {possible.size > 1 && added.size === 0 && (
                <Button
                  variant="link"
                  size="sm"
                  className="ml-auto"
                  disabled={busy}
                  onClick={() => setPicked(picked.size > 0 ? new Set() : possible)}
                >
                  {picked.size > 0 ? "Clear All" : "Select All"}
                </Button>
              )}
            </div>
            <ul aria-label="Skills Found" className="divide-y divide-border rounded-lg border border-border">
              {skills.map((skill) => (
                <FoundRow
                  key={skill.path}
                  skill={skill}
                  checked={picked.has(skill.path)}
                  added={added.has(skill.path)}
                  busy={busy}
                  problem={
                    skill.problem ??
                    refused.get(skill.path) ??
                    (picked.has(skill.path) || added.has(skill.path) ? null : roomFor(found.library, [...taken, skill]))
                  }
                  onCheck={(on) => pick(skill.path, on)}
                  read={(path, sha) => onReadFile(found, path, sha)}
                />
              ))}
            </ul>
          </div>
        )}
        <Footer
          onCancel={onClose}
          cancelLabel={added.size > 0 ? "Done" : "Cancel"}
          busy={busy}
          onBusy={setBusy}
          disabled={found ? chosen.length === 0 : !address.trim()}
          onCreate={() => (found ? add(found) : find())}
          label={found ? `Add ${count(chosen.length, "Skill")}` : "Find Skills"}
          busyLabel={found ? "Adding…" : "Looking…"}
        />
      </div>
    </Modal>
  );
}
