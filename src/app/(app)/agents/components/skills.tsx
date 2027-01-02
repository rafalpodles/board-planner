"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Loading } from "@/components/ui/Spinner";
import { LIBRARY_MAX_BYTES, LIBRARY_MAX_SKILLS } from "@/lib/skill-rules";
import { formatFileSize } from "@/lib/storage-size";
import { useSkills } from "../skills-store";
import { Section, SkillList } from "./lists";
import { GitHubSkillsDialog } from "./github-skills";
import { EditSkillDialog, NewSkillDialog } from "./skill-dialogs";
import { UpdateSkillDialog } from "./skill-changes";
import type { ApiSkillSummary, SkillCheck } from "@/types";

const many = (count: number, one: string) => `${count} ${count === 1 ? one : `${one}s`}`;

// An update found before is still one when a later check did not reach its skill
const withKept = (found: SkillCheck[], before: SkillCheck[] | null) =>
  found.map((check) => {
    const known = before?.find(({ skillId, revision }) => skillId === check.skillId && revision === check.revision);
    return check.reason === "waiting" && known?.commit ? known : check;
  });

/** The last check, kept while the page is open. What it said of a skill ends with that version of the skill. */
function useSkillCheck(ask: () => Promise<SkillCheck[]>, skills: ApiSkillSummary[] | null) {
  const [checks, setChecks] = useState<SkillCheck[] | null>(null);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);

  async function run() {
    if (busy) return;
    setBusy(true);
    setFailure("");
    try {
      const found = await ask();
      setChecks((before) => withKept(found, before));
    } catch (error) {
      setFailure((error instanceof Error && error.message) || "Not checked. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const record = (check: SkillCheck) => setChecks((before) => [...(before ?? []).filter(({ skillId }) => skillId !== check.skillId), check]);

  const current = new Map<string, SkillCheck>();
  const followers = (skills ?? []).filter((skill) => skill.source.kind === "github");
  for (const { _id, revision } of followers) {
    const check = checks?.find(({ skillId }) => skillId === _id);
    if (check?.revision === revision) current.set(_id, check);
    else if (checks) current.set(_id, { skillId: _id, revision, commit: null, problem: "Not checked.", reason: "waiting" });
  }
  const all = [...current.values()];
  const updates = all.filter((check) => check.commit).length;
  const refused = all.filter((check) => check.reason === "refused").length;
  const unread = followers.length - refused - all.filter((check) => !check.problem || check.reason === "fixed").length;
  const parts = [
    updates > 0 ? many(updates, "update") : "",
    refused > 0 ? `${refused} cannot be updated` : "",
    unread > 0 ? `${unread} not checked` : "",
  ].filter(Boolean);
  return { run, record, busy, failure, current, summary: checks && !busy ? parts.join(", ") || "All up to date." : "" };
}

export function SkillCatalog({
  active,
  mayChange,
  creating,
  finding,
  onCreated,
  returnFocusTo,
}: {
  active: boolean;
  mayChange: boolean;
  creating: boolean;
  finding: boolean;
  onCreated: () => void;
  returnFocusTo: React.RefObject<HTMLButtonElement | null>;
}) {
  const store = useSkills(active);
  const [editing, setEditing] = useState<ApiSkillSummary | null>(null);
  const [deleting, setDeleting] = useState<ApiSkillSummary | null>(null);
  const [updating, setUpdating] = useState<ApiSkillSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { skills } = store;
  const check = useSkillCheck(store.checkSkills, skills);
  const checkButton = useRef<HTMLButtonElement>(null);

  async function confirmDelete() {
    if (!deleting) return;
    setBusy(true);
    setError("");
    try {
      await store.deleteSkill(deleting._id, deleting.revision);
      setDeleting(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {skills && store.failed && (
        <LoadFailed
          testId="skills-stale"
          variant="row"
          message="Failed to refresh. This list may be out of date."
          busy={store.refreshing}
          onRetry={store.reload}
        />
      )}
      <Section
        title="Skills"
        hint="Instructions for agents. Not in use yet."
      >
        {skills ? (
          <>
            {mayChange && skills.some((skill) => skill.source.kind === "github") && (
              <div className="mb-2 flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
                <p role={check.failure ? "alert" : "status"} className={`text-dense ${check.failure ? "text-danger" : "text-text-muted"}`}>
                  {check.failure || check.summary}
                </p>
                {/* Not disabled while it runs, which would take the focus off it */}
                <Button ref={checkButton} variant="secondary" size="sm" aria-disabled={check.busy} onClick={check.run}>
                  {check.busy ? "Checking…" : "Check for Updates"}
                </Button>
              </div>
            )}
            <SkillList
              rows={skills}
              checks={check.current}
              onEdit={setEditing}
              onUpdate={setUpdating}
              onDelete={
                mayChange
                  ? (skill) => {
                      setError("");
                      setDeleting(skill);
                    }
                  : undefined
              }
            />
            {mayChange && (
              <p data-testid="skills-usage" className="mt-2 text-meta text-text-muted">
                {skills.length} of {LIBRARY_MAX_SKILLS} skills,{" "}
                {formatFileSize(skills.reduce((total, skill) => total + skill.bytes, 0))} of {formatFileSize(LIBRARY_MAX_BYTES)}
              </p>
            )}
          </>
        ) : store.failed ? (
          <LoadFailed
            testId="skills-error"
            className="py-12"
            message="Failed to load the skills."
            busy={store.refreshing}
            onRetry={store.reload}
          />
        ) : (
          <Loading label="Loading the skills" className="py-8" />
        )}
      </Section>

      {finding && (
        <GitHubSkillsDialog onClose={onCreated} onFind={store.findSkills} onReadFile={store.readFoundFile} onAdd={store.addSkills} />
      )}
      {creating && <NewSkillDialog onClose={onCreated} onCreate={store.createSkill} />}
      {editing && (
        <EditSkillDialog
          skill={editing}
          readOnly={!mayChange}
          onRead={store.readSkill}
          onSave={store.updateSkill}
          onRestore={store.restoreSkill}
          onClose={() => setEditing(null)}
        />
      )}
      {updating && (
        <UpdateSkillDialog
          skill={updating}
          onRead={store.readUpdate}
          onTake={async (id, update) => {
            const { revision } = await store.takeUpdate(id, update);
            check.record({ skillId: id, revision, commit: null, problem: null, reason: null });
          }}
          onClose={() => setUpdating(null)}
          returnFocusTo={checkButton}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => void confirmDelete()}
        title={`Delete ${deleting?.name ?? "skill"}?`}
        message="Its text cannot be brought back."
        loading={busy}
        error={error}
        returnFocusTo={returnFocusTo}
      />
    </>
  );
}
