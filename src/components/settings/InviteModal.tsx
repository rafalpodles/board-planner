"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useProjects } from "@/hooks/use-projects";
import { Modal } from "@/components/ui/Modal";
import { Checkbox } from "@/components/ui/Checkbox";
import { Input } from "@/components/ui/Input";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Select } from "@/components/ui/Select";
import { Button } from "@/components/ui/Button";
import { DialogActions } from "@/components/ui/DialogActions";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { InvitationLink } from "@/components/settings/InvitationLink";
import { ApiInvitation, InvitationDelivery, ProjectRole } from "@/types";
import { useRoles } from "@/hooks/use-roles";

type Sent = { invitation: ApiInvitation } & InvitationDelivery;


export function InviteModal({
  open,
  onClose,
  onInvited,
}: {
  open: boolean;
  onClose: () => void;
  onInvited: () => void;
}) {
  const api = useApi();
  const { projects, loadFailed, retrying, reload } = useProjects();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"admin" | "member">("member");
  const roles = useRoles();
  const [boards, setBoards] = useState<Record<string, ProjectRole>>({});
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [sent, setSent] = useState<Sent | null>(null);
  const doneButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (sent) doneButton.current?.focus();
  }, [sent]);

  function close() {
    setEmail("");
    setRole("member");
    setBoards({});
    setError("");
    setSent(null);
    onClose();
  }

  function toggleBoard(id: string) {
    setBoards((current) => {
      const next = { ...current };
      if (next[id]) delete next[id];
      else next[id] = "member";
      return next;
    });
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    let result: Sent;
    try {
      result = await api.post("/api/invitations", {
        email,
        role,
        boards: Object.entries(boards).map(([project, relation]) => ({ project, relation })),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "The invitation could not be sent");
      setSaving(false);
      return;
    }
    setSaving(false);
    setSent(result);
    onInvited();
  }

  return (
    <Modal open={open} onClose={close} closeDisabled={saving} title="Invite Someone" size="lg">
      {sent ? (
        <div role="status" className="space-y-4">
          {sent.delivery === "email" ? (
            <p className="text-sm">
              Invitation sent to <span className="font-medium">{sent.invitation.email}</span>.
            </p>
          ) : (
            <InvitationLink email={sent.invitation.email} link={sent.link} reason={sent.reason} />
          )}
          <DialogActions>
            <Button ref={doneButton} onClick={close}>
              Done
            </Button>
          </DialogActions>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <Input
            label="Email"
            type="email"
            autoComplete="off"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          <div>
            <p className="block text-sm font-medium mb-1">Role</p>
            <SegmentedControl
              label="Role"
              options={[
                { value: "member", label: "Member" },
                { value: "admin", label: "Admin" },
              ]}
              value={role}
              onChange={setRole}
            />
          </div>

          <fieldset className="min-w-0">
            <legend className="block text-sm font-medium mb-1">Boards</legend>
            {loadFailed ? (
              <LoadFailed message="The boards could not be loaded." onRetry={reload} busy={retrying} />
            ) : projects.length === 0 ? (
              <p className="text-sm text-text-muted">There is no board yet.</p>
            ) : (
              <ul className="max-h-64 overflow-y-auto divide-y divide-border rounded-lg border border-border">
                {projects.map((p) => {
                  const relation = boards[p._id];
                  return (
                    <li key={p._id} className="flex flex-wrap items-center gap-3 px-3 py-2">
                      <Checkbox
                        checked={!!relation}
                        onChange={() => toggleBoard(p._id)}
                        className="min-w-0 flex-1 max-sm:py-2"
                        label={
                          <span className="block truncate">
                            {p.name} <span className="text-text-muted">({p.key})</span>
                          </span>
                        }
                      />
                      {relation && (
                        <div className="w-36 shrink-0">
                          <Select
                            aria-label={`Role on ${p.name}`}
                            value={relation}
                            onChange={(e) =>
                              setBoards((current) => ({
                                ...current,
                                [p._id]: e.target.value,
                              }))
                            }
                            options={roles.options(relation)}
                          />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </fieldset>

          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}

          <DialogActions>
            <Button type="button" variant="secondary" onClick={close} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving || !email.trim()}>
              {saving ? "Sending…" : "Send Invitation"}
            </Button>
          </DialogActions>
        </form>
      )}
    </Modal>
  );
}
