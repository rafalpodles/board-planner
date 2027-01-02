"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Input } from "@/components/ui/Input";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Modal } from "@/components/ui/Modal";
import { Loading } from "@/components/ui/Spinner";
import { Tag } from "@/components/ui/Tag";
import { inShort, libraryProblem } from "@/lib/skill-rules";
import { formatFileSize } from "@/lib/storage-size";
import { Footer } from "./dialogs";
import type { FoundSkill, FoundSkills, SkillAddResult } from "@/types";

type ReadFile = (found: FoundSkills, path: string, sha: string) => Promise<string>;

const count = (many: number, one: string) => `${many} ${many === 1 ? one : `${one}s`}`;

/** What the library would hold with these added, or why it cannot hold them */
function roomFor(library: FoundSkills["library"], skills: readonly FoundSkill[]): string | null {
  const problem = libraryProblem(library.skills + skills.length, library.bytes + skills.reduce((sum, skill) => sum + skill.bytes, 0));
  return problem && inShort(problem);
}

function sameName(skill: FoundSkill, taken: readonly FoundSkill[]): string | null {
  const other = taken.find(({ name, path }) => name === skill.name && path !== skill.path);
  return other ? `Same name as ${other.path || "the root folder"}` : null;
}

function thatFit({ library, skills }: FoundSkills): Set<string> {
  const fitting: FoundSkill[] = [];
  for (const skill of skills) {
    if (!skill.problem && !sameName(skill, fitting) && !roomFor(library, [...fitting, skill])) fitting.push(skill);
  }
  return new Set(fitting.map((skill) => skill.path));
}

function FileText({ read }: { read: () => Promise<string> }) {
  const [text, setText] = useState<string | null>(null);
  const [failure, setFailure] = useState("");
  const [retrying, setRetrying] = useState(false);
  const readNow = useRef(read);
  const box = useRef<HTMLDivElement>(null);

  async function load() {
    try {
      setText(await readNow.current());
    } catch (error) {
      setFailure((error instanceof Error && error.message) || "Failed to load the file.");
    }
  }

  useEffect(() => {
    void load();
  }, []);

  // The browser takes the focus off a button that is disabled or gone, so it waits on the box meanwhile
  async function retry() {
    box.current?.focus();
    setRetrying(true);
    await load();
    setRetrying(false);
  }

  useEffect(() => {
    if (!retrying && document.activeElement === box.current) box.current?.querySelector<HTMLElement>("button, pre")?.focus();
  }, [retrying]);

  return (
    <div ref={box} tabIndex={-1} className="focus-ring mt-2 rounded-control">
      {text !== null ? (
        <FileBody text={text} />
      ) : failure ? (
        <LoadFailed testId="found-file-error" variant="row" message={failure} busy={retrying} onRetry={retry} />
      ) : (
        <Loading label="Loading the file" className="py-4" />
      )}
    </div>
  );
}

function FileBody({ text }: { text: string }) {
  return (
    <pre
      tabIndex={0}
      className="focus-ring max-h-80 overflow-auto rounded-control border border-border bg-bg-input p-3 font-mono text-meta whitespace-pre-wrap wrap-anywhere"
    >
      {text}
    </pre>
  );
}

export function LeftOut({ leftOut, leftOutMore }: Pick<FoundSkill, "leftOut" | "leftOutMore">) {
  if (leftOut.length + leftOutMore === 0) return null;
  return (
    <ul className="space-y-2 text-dense text-text-muted">
      {leftOut.map(({ path, reason }) => (
        <li key={path} className="wrap-anywhere">
          {path} <span className="text-meta">Left out: {reason.toLowerCase()}</span>
        </li>
      ))}
      {leftOutMore > 0 && <li>{count(leftOutMore, "more file")} left out</li>}
    </ul>
  );
}

function FoundFiles({ skill, read }: { skill: FoundSkill; read: (path: string, sha: string) => Promise<string> }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <ul className="mt-6 space-y-6 text-dense sm:mt-2 sm:space-y-2">
      {skill.files.map(({ path, bytes, sha, isScript }) => (
        <li key={path}>
          <Button
            variant="link"
            aria-expanded={open === path}
            className="text-left wrap-anywhere"
            onClick={() => setOpen(open === path ? null : path)}
          >
            {path}
          </Button>{" "}
          <span className="text-meta text-text-muted">{formatFileSize(bytes)}</span> {isScript && <Tag>Script</Tag>}
          {open === path && <FileText read={() => read(skill.path ? `${skill.path}/${path}` : path, sha)} />}
        </li>
      ))}
      {skill.filesMore > 0 && <li className="text-text-muted">{count(skill.filesMore, "more file")}</li>}
      {skill.leftOut.length + skill.leftOutMore > 0 && (
        <li>
          <LeftOut {...skill} />
        </li>
      )}
    </ul>
  );
}

function FoundRow({
  skill,
  named,
  checked,
  problem,
  blocked,
  added,
  busy,
  onCheck,
  read,
}: {
  skill: FoundSkill;
  /** Another one here has the same name, so the name alone does not say which this is */
  named: boolean;
  checked: boolean;
  problem: string | null;
  blocked: boolean;
  added: boolean;
  busy: boolean;
  onCheck: (checked: boolean) => void;
  read: (path: string, sha: string) => Promise<string>;
}) {
  const [open, setOpen] = useState(false);
  const problemId = useId();
  const left = skill.leftOut.length + skill.leftOutMore;
  const scripts = skill.files.filter((file) => file.isScript).length;
  return (
    <li className="px-3.5 py-3">
      <Checkbox
        label={<span className="font-medium wrap-anywhere">{skill.name}</span>}
        hint={
          <>
            {named && <span className="block wrap-anywhere">{skill.path || "Root folder"}</span>}
            <span className="line-clamp-2 wrap-anywhere">{skill.description}</span>
          </>
        }
        checked={checked}
        disabled={busy || added || blocked}
        aria-describedby={problem && !added ? problemId : undefined}
        onChange={(event) => onCheck(event.target.checked)}
      />
      <div className="pl-7">
        {added ? (
          <p className="mt-1 text-dense text-success">Added</p>
        ) : (
          problem && <p id={problemId} className="mt-1 text-dense text-danger wrap-anywhere">{problem}</p>
        )}
        <Button
          variant="link"
          size="sm"
          className="mt-3.5 sm:mt-1"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <span className="sr-only">Files of {skill.name}: </span>
          {count(skill.files.length + skill.filesMore, "file")}, {formatFileSize(skill.bytes)}
          {scripts > 0 && `, ${count(scripts, "script")}`}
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
  const submitRef = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLParagraphElement>(null);
  const hintId = useId();

  useEffect(() => {
    if (found) heading.current?.focus();
  }, [found]);

  const skills = found?.skills ?? [];
  const chosen = skills.filter((skill) => picked.has(skill.path));
  const taken = skills.filter((skill) => picked.has(skill.path) || added.has(skill.path));
  const possible = found ? thatFit(found) : new Set<string>();
  const adding = busy && found !== null;
  const rows = skills.map((skill) => ({
    skill,
    blocking:
      skill.problem ??
      (!found || picked.has(skill.path) || added.has(skill.path)
        ? null
        : (sameName(skill, taken) ?? roomFor(found.library, [...taken, skill]))),
  }));

  function change(text: string) {
    setAddress(text);
    setFound(null);
    setAdded(new Set());
    setRefused(new Map());
  }

  async function find() {
    const answer = await onFind(address);
    if (answer.skills.length === 0) throw new Error("No SKILL.md found there.");
    setPicked(thatFit(answer));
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
    throw new Error(left.length === 1 ? `${left[0].name} not added.` : `${left.length} skills not added.`);
  }

  function pick(path: string, on: boolean) {
    const next = new Set(picked);
    if (on) next.add(path);
    else next.delete(path);
    setPicked(next);
  }

  return (
    <Modal open onClose={onClose} closeDisabled={adding} title="Add from GitHub" size="lg">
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
            onKeyDown={(event) => {
              if (event.key === "Enter" && !found) submitRef.current?.click();
            }}
          />
          <p id={hintId} className="mt-1 text-meta text-text-muted">
            A public repository, or a folder in it.
          </p>
        </div>
        {found && (
          <div>
            <div className="mb-2 flex flex-wrap items-baseline gap-x-3">
              <p ref={heading} tabIndex={-1} className="focus-ring rounded-tag text-dense text-text-muted wrap-anywhere">
                {count(skills.length, "skill")} {found.ref ? `on ${found.ref}` : `at ${found.commit.slice(0, 7)}`}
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
            <ul aria-label="Skills Found" className="divide-y divide-border rounded-control border border-border">
              {rows.map(({ skill, blocking }) => (
                <FoundRow
                  key={skill.path}
                  skill={skill}
                  named={skills.some((other) => other !== skill && other.name === skill.name)}
                  checked={picked.has(skill.path)}
                  added={added.has(skill.path)}
                  busy={busy}
                  problem={blocking ?? refused.get(skill.path) ?? null}
                  blocked={blocking !== null}
                  onCheck={(on) => pick(skill.path, on)}
                  read={(path, sha) => onReadFile(found, path, sha)}
                />
              ))}
            </ul>
          </div>
        )}
        <Footer
          key={address}
          submitRef={submitRef}
          onCancel={onClose}
          cancelDisabled={adding}
          cancelLabel={added.size > 0 ? "Done" : "Cancel"}
          busy={busy}
          onBusy={setBusy}
          disabled={found ? chosen.length === 0 : !address.trim()}
          onCreate={() => (found ? add(found) : find())}
          label={!found ? "Find Skills" : chosen.length === 0 ? "Add Skills" : `Add ${count(chosen.length, "Skill")}`}
          busyLabel={found ? "Adding…" : "Looking…"}
        />
      </div>
    </Modal>
  );
}
