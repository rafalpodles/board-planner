"use client";

import { ChangeEvent, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { useProjects } from "@/hooks/use-projects";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { PROJECT_KEY_RULE, isValidProjectKey } from "@/lib/identifiers";
import { formatStorage } from "@/lib/storage-size";
import type { ImportOptions, ImportPreview, PersonPlan } from "@/lib/project-import/types";

const PLACEHOLDER = "placeholder";

type Account = { _id: string; username: string; fullName: string; kind?: string; deactivatedAt?: string | null };

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

function personLabel(person: PersonPlan) {
  if (!person.username) return "Someone no longer in the source organisation";
  return person.fullName && person.fullName !== person.username ? `${person.fullName} (${person.username})` : person.username;
}

function initialChoice(person: PersonPlan): string {
  return person.match?.id || PLACEHOLDER;
}

async function send(file: File, options: ImportOptions, dryRun: boolean): Promise<{ ok: boolean; body: ImportPreview & { error?: string; preview?: ImportPreview } }> {
  const response = await fetch(`/api/projects/import${dryRun ? "" : "?dryRun=0"}`, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Blob([`${JSON.stringify(options)}\n`, file]),
  });
  const body = await response.json().catch(() => ({ error: `The import was refused (${response.status}).` }));
  return { ok: response.ok, body };
}

export function ProjectImport() {
  const api = useApi();
  const { user } = useAuth();
  const { reload: reloadProjects } = useProjects();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [key, setKey] = useState("");
  const [name, setName] = useState("");
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"reading" | "importing" | null>(null);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<ImportPreview | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    api.get("/api/users").then((users: Account[]) => setAccounts(users), () => setAccounts([]));
  }, [api]);

  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const mine = ++seq.current;
    const chosen = event.target.files?.[0] ?? null;
    setFile(chosen);
    setPreview(null);
    setCreated(null);
    setError("");
    if (!chosen) return;
    setBusy("reading");
    try {
      const { ok, body } = await send(chosen, {}, true);
      if (mine !== seq.current) return;
      if (!ok) return setError(body.error ?? "The file could not be read.");
      setPreview(body);
      setKey(body.project.key);
      setName(body.project.name);
      setChoices(Object.fromEntries(body.people.map((person) => [person.id, initialChoice(person)])));
    } catch {
      if (mine === seq.current) setError("The file could not be sent. Check your connection and try again.");
    } finally {
      if (mine === seq.current) setBusy(null);
    }
  }

  async function runImport() {
    if (!file || !preview) return;
    setBusy("importing");
    setError("");
    const people = Object.fromEntries(
      preview.people
        .filter((person) => (!person.match || person.match.id) && (choices[person.id] ?? PLACEHOLDER) !== initialChoice(person))
        .map((person) => {
          const choice = choices[person.id] ?? PLACEHOLDER;
          return [person.id, choice === PLACEHOLDER ? null : choice];
        })
    );
    try {
      const { ok, body } = await send(file, { key, name, people }, false);
      if (!ok) return setError(body.error ?? "The import failed.");
      setCreated(body);
      void reloadProjects();
    } catch {
      setError("The import could not be sent. Check your connection and try again.");
    } finally {
      setBusy(null);
    }
  }

  const active = accounts.filter((account) => account.kind !== "machine" && !account.deactivatedAt);
  const keyProblem = key && !isValidProjectKey(key.trim().toUpperCase()) ? PROJECT_KEY_RULE : "";

  if (created?.created) {
    const { created: done } = created;
    return (
      <SettingsCard title="Imported" description={`${created.project.name} is a board here now.`}>
        <div data-testid="project-import-done" className="space-y-3 text-sm">
          <p>
            {count(created.counts.tasks, "task")}, {count(created.counts.comments, "comment")} and {count(created.counts.files, "file")} came in
            {done.placeholders > 0 && `, with ${count(done.placeholders, "placeholder account")} for people who have no account here`}.
          </p>
          <Link href={`/projects/${done.key}`}>
            <Button>Open {done.key}</Button>
          </Link>
        </div>
      </SettingsCard>
    );
  }

  return (
    <div className="space-y-6">
      <SettingsCard
        title="Export file"
        description="The file that Export project downloads, under Project settings → General, in this organisation or another one. It comes in as a new board with its tasks, comments, history, sprints and files."
      >
        <input
          type="file"
          accept=".gz,application/gzip"
          aria-label="Project export file"
          data-testid="project-import-file"
          onClick={(event) => {
            event.currentTarget.value = "";
          }}
          onChange={choose}
          disabled={busy !== null}
          className="block w-full text-sm file:mr-3 file:rounded-lg file:border file:border-border file:bg-transparent file:px-3 file:py-2 file:text-sm file:text-text"
        />
        <p role="status" className="mt-2 text-sm text-text-muted">
          {busy === "reading" ? "Reading the file…" : ""}
        </p>
      </SettingsCard>

      {error && (
        <p role="alert" data-testid="project-import-error" className="text-sm text-danger">
          {error}
        </p>
      )}

      {preview && (
        <div data-testid="project-import-preview" className="space-y-6">
          <SettingsCard
            title="The new board"
            description={`${count(preview.counts.tasks, "task")}, ${count(preview.counts.comments, "comment")}, ${count(preview.counts.history, "history entry", "history entries")}, ${count(preview.counts.sprints, "sprint")} and ${count(preview.counts.files, "file")} (${formatStorage(preview.counts.fileBytes)}).`}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Input label="Name" value={name} onChange={(e) => setName(e.target.value)} maxLength={200} />
              <Input
                label="Key"
                value={key}
                onChange={(e) => setKey(e.target.value.toUpperCase())}
                error={keyProblem || (preview.project.keyTaken && key === preview.project.key ? `${key} is already a board here; choose another key.` : "")}
              />
            </div>
          </SettingsCard>

          {preview.people.length > 0 && (
            <SettingsCard
              title="People"
              description="Matched to accounts here by username. Somebody with no account keeps their name on what they wrote, through a deactivated placeholder account, and is assigned and watching nothing."
            >
              <ul className="divide-y divide-border">
                {preview.people.map((person) => {
                  const inactiveMatch = person.match && !person.match.active && person.match.id ? [{ value: person.match.id, label: `${person.match.fullName} (deactivated)` }] : [];
                  return (
                    <li key={person.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{personLabel(person)}</p>
                        <p className="text-xs text-text-muted">
                          {count(person.rows, "record")} ·{" "}
                          {person.match && !person.match.id
                            ? "keeps writing as the PM agent"
                            : (choices[person.id] ?? PLACEHOLDER) === PLACEHOLDER
                              ? person.rows
                                ? "keeps their name only, with no access"
                                : "no access on the new board"
                              : person.match && !person.match.active && (choices[person.id] ?? person.match.id) === person.match.id
                                ? "deactivated here, with no access"
                                : user && choices[person.id] === String(user._id)
                                ? "you, the new board's owner"
                              : person.role
                                ? `${person.role} on the new board`
                                : "no role on the new board"}
                        </p>
                      </div>
                      {person.match && !person.match.id ? (
                        <p className="text-sm text-text-muted">The PM agent here</p>
                      ) : (
                        <div className="sm:w-72">
                          <Select
                            aria-label={`Account for ${personLabel(person)}`}
                            value={choices[person.id] ?? PLACEHOLDER}
                            onChange={(e) => setChoices((current) => ({ ...current, [person.id]: e.target.value }))}
                            options={[
                              ...active.map((account) => ({ value: account._id, label: `${account.fullName} (${account.username})` })),
                              ...inactiveMatch,
                              { value: PLACEHOLDER, label: "A placeholder account" },
                            ]}
                          />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </SettingsCard>
          )}

          {preview.leftOut.length > 0 && (
            <SettingsCard title="Not imported" description="An export carries these, or a new board starts without them.">
              <ul className="list-disc space-y-1 pl-5 text-sm text-text-muted">
                {preview.leftOut.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            </SettingsCard>
          )}

          {preview.refusal && !preview.project.keyTaken && (
            <p role="alert" className="text-sm text-danger">
              {preview.refusal}
            </p>
          )}

          <Button onClick={runImport} disabled={busy !== null || !!keyProblem || !key} aria-busy={busy === "importing"} data-testid="project-import-run">
            {busy === "importing" ? "Importing…" : "Import the board"}
          </Button>
        </div>
      )}
    </div>
  );
}
