"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { BoardRuleDialog } from "@/components/settings/BoardRuleDialog";
import { EmptyState, ListRow, SettingsCard } from "@/components/settings/SettingsCard";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Loading } from "@/components/ui/Spinner";
import { useToast } from "@/components/ui/Toast";
import { timeAgo } from "@/lib/time";
import { rulesNotFollowed } from "@/lib/outdated-workers-text";
import type { ApiBoardRule, ApiBoardRules, OutdatedWorkers } from "@/types";

const nameOf = (person: ApiBoardRule["author"]) => person?.fullName || person?.username || "Deleted user";

const byline = ({ author, createdAt, editedBy, editedAt }: ApiBoardRule) =>
  [`${nameOf(author)}, ${timeAgo(createdAt)}`, editedAt && `changed by ${nameOf(editedBy)}, ${timeAgo(editedAt)}`].filter(Boolean).join(" · ");

export function BoardRulesSection({ projectId, active }: { projectId: string; active: boolean }) {
  const api = useApi();
  const { toast } = useToast();
  const [rules, setRules] = useState<ApiBoardRule[] | null>(null);
  const [outdatedWorkers, setOutdatedWorkers] = useState<OutdatedWorkers>(null);
  const [failed, setFailed] = useState(false);
  const [reading, setReading] = useState(false);
  const [editing, setEditing] = useState<ApiBoardRule | "new" | null>(null);
  const [deleting, setDeleting] = useState<ApiBoardRule | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const addRef = useRef<HTMLButtonElement>(null);
  const latest = useRef(0);

  const show = useCallback((next: ApiBoardRules) => {
    latest.current++;
    setRules(next.rules);
    setOutdatedWorkers(next.outdatedWorkers);
    setFailed(false);
  }, []);

  const load = useCallback(async () => {
    const mine = ++latest.current;
    setReading(true);
    try {
      const read = await api.get(`/api/projects/${projectId}/board-rules`);
      if (mine === latest.current) show(read);
    } catch {
      if (mine === latest.current) setFailed(true);
    } finally {
      setReading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, show]);

  useEffect(() => {
    if (active) load();
  }, [active, load]);

  async function remove(rule: ApiBoardRule) {
    setDeletePending(true);
    setDeleteError("");
    try {
      show(await api.del(`/api/projects/${projectId}/board-rules/${rule._id}`, { was: rule.text }));
      setDeleting(null);
      toast("Rule deleted", "success");
    } catch (reason) {
      setDeleteError(reason instanceof Error && reason.message ? reason.message : "The rule was not deleted. Try again.");
      load();
    } finally {
      setDeletePending(false);
    }
  }

  return (
    <SettingsCard title="Rules">
      {failed && (
        <LoadFailed testId="board-rules-error" variant={rules ? "row" : "block"} message="Failed to load the rules." busy={reading} onRetry={load} />
      )}
      {!rules && !failed && <Loading label="Loading the rules" />}
      {rules?.length === 0 && <EmptyState>No rules yet.</EmptyState>}
      {rules && rules.length > 0 && (
        <ul className="space-y-2">
          {rules.map((rule) => (
            <li key={rule._id}>
              <ListRow align="start">
                <div className="min-w-0 flex-1 basis-56">
                  <p className="text-body wrap-anywhere">{rule.text}</p>
                  {rule.unusable && <p className="mt-0.5 text-meta text-danger wrap-anywhere">{`Cannot be used: ${rule.unusable}`}</p>}
                  <p className="mt-0.5 text-meta text-text-muted wrap-anywhere">{byline(rule)}</p>
                </div>
                <div className="ml-auto flex gap-4">
                  <Button type="button" variant="linkMuted" size="sm" aria-label={`Edit ${rule.text}`} onClick={() => setEditing(rule)}>
                    Edit
                  </Button>
                  <Button
                    type="button"
                    variant="linkDanger"
                    size="sm"
                    aria-label={`Delete ${rule.text}`}
                    onClick={() => {
                      setDeleteError("");
                      setDeleting(rule);
                    }}
                  >
                    Delete
                  </Button>
                </div>
              </ListRow>
            </li>
          ))}
        </ul>
      )}
      {rules && rules.length > 0 && outdatedWorkers && (
        <p role="status" className="text-meta text-warning">
          {rulesNotFollowed(outdatedWorkers)}
        </p>
      )}
      {rules && (
        <Button ref={addRef} type="button" variant="secondary" size="sm" onClick={() => setEditing("new")}>
          Add Rule
        </Button>
      )}

      {editing && (
        <BoardRuleDialog
          projectId={projectId}
          title={editing === "new" ? "Add Rule" : "Edit Rule"}
          rule={editing === "new" ? undefined : editing}
          onSaved={show}
          onRefused={load}
          onClose={() => setEditing(null)}
          returnFocusTo={addRef}
        />
      )}
      <ConfirmDialog
        open={deleting !== null}
        title="Delete Rule?"
        message="Agents on this board stop following it."
        loading={deletePending}
        error={deleteError}
        returnFocusTo={addRef}
        onConfirm={() => deleting && remove(deleting)}
        onClose={() => setDeleting(null)}
      />
    </SettingsCard>
  );
}
