"use client";

import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Loading } from "@/components/ui/Spinner";
import { LIBRARY_MAX_BYTES, LIBRARY_MAX_SKILLS } from "@/lib/skill-rules";
import { formatFileSize } from "@/lib/storage-size";
import { useSkills } from "../skills-store";
import { Section, SkillList } from "./lists";
import { GitHubSkillsDialog } from "./github-skills";
import { EditSkillDialog, NewSkillDialog } from "./skill-dialogs";
import type { ApiSkillSummary } from "@/types";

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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { skills } = store;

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
            <SkillList
              rows={skills}
              onEdit={setEditing}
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
          onClose={() => setEditing(null)}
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
