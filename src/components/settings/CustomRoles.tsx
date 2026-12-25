"use client";

import { FormEvent, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useRoles, type RoleChoice, type RoleUse } from "@/hooks/use-roles";
import { useToast } from "@/components/ui/Toast";
import { Button } from "@/components/ui/Button";
import { DialogActions } from "@/components/ui/DialogActions";
import { Checkbox } from "@/components/ui/Checkbox";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { Select } from "@/components/ui/Select";
import { ProUpsell } from "@/components/ui/ProUpsell";
import { SettingsCard, EmptyState } from "@/components/settings/SettingsCard";
import {
  ADMINISTRATION_PERMISSIONS,
  PERMISSION_LABELS,
  largestPresetWithin,
  PRESET_ROLES,
  ROLE_LABELS,
  ROLE_NAME_MAX,
  ROLE_ORDER,
  WORK_PERMISSIONS,
  type Permission,
} from "@/lib/permissions";
import type { GrantRelation } from "@/types";

const ALWAYS_HELD: Permission = "project.read";

interface Draft {
  id: string | null;
  name: string;
  basedOn: GrantRelation;
  permissions: Set<Permission>;
}

function presetPermissions(role: GrantRelation): Set<Permission> {
  return new Set(PRESET_ROLES[role]);
}

function useCount(use: RoleUse | undefined): string {
  if (!use) return "";
  const parts = [
    use.grants ? `${use.grants} on boards` : "",
    use.invitations ? `${use.invitations} invited` : "",
    use.mappings ? `${use.mappings} group ${use.mappings === 1 ? "mapping" : "mappings"}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "Not in use";
}

function PermissionGroup({
  title,
  permissions,
  draft,
  toggle,
}: {
  title: string;
  permissions: readonly Permission[];
  draft: Draft;
  toggle: (p: Permission) => void;
}) {
  return (
    <fieldset className="space-y-1.5">
      <legend className="mb-1 text-label-caps uppercase text-text-muted">{title}</legend>
      {permissions.map((p) => (
        <Checkbox
          key={p}
          className="max-sm:py-2.5"
          checked={draft.permissions.has(p)}
          disabled={p === ALWAYS_HELD}
          onChange={() => toggle(p)}
          label={
            <>
              {PERMISSION_LABELS[p]}
              {p === ALWAYS_HELD && <span className="text-text-muted"> (every role)</span>}
            </>
          }
        />
      ))}
    </fieldset>
  );
}

function RoleEditor({
  draft,
  setDraft,
  onClose,
  onSaved,
}: {
  draft: Draft;
  setDraft: (d: Draft) => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const api = useApi();
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  function toggle(p: Permission) {
    const next = new Set(draft.permissions);
    if (next.has(p)) next.delete(p);
    else next.add(p);
    setDraft({ ...draft, permissions: next });
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError("");
    const body = { name: draft.name.trim(), permissions: [...draft.permissions] };
    try {
      if (draft.id) await api.put(`/api/roles/${draft.id}`, body);
      else await api.post("/api/roles", { ...body, basedOn: draft.basedOn });
      toast(draft.id ? "Role saved" : "Role created", "success");
      onSaved();
    } catch (err) {
      setError((err as Error).message || "Could not save the role.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open onClose={onClose} title={draft.id ? "Edit Role" : "New Role"} size="lg" closeDisabled={saving}>
      <form onSubmit={save} className="space-y-4">
        <Input
          label="Name"
          value={draft.name}
          maxLength={ROLE_NAME_MAX}
          required
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
        />
        {!draft.id && (
          <Select
            label="Start From"
            value={draft.basedOn}
            options={ROLE_ORDER.map((r) => ({ value: r, label: ROLE_LABELS[r] }))}
            onChange={(e) => {
              const basedOn = e.target.value as GrantRelation;
              setDraft({ ...draft, basedOn, permissions: presetPermissions(basedOn) });
            }}
          />
        )}
        <div className="grid gap-4 sm:grid-cols-2">
          <PermissionGroup title="Work" permissions={WORK_PERMISSIONS} draft={draft} toggle={toggle} />
          <PermissionGroup title="Administration" permissions={ADMINISTRATION_PERMISSIONS} draft={draft} toggle={toggle} />
        </div>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <DialogActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" disabled={saving || !draft.name.trim()}>
            {saving ? "Saving…" : draft.id ? "Save Role" : "Create Role"}
          </Button>
        </DialogActions>
      </form>
    </Modal>
  );
}

function DeleteRole({
  role,
  roles,
  onClose,
  onDeleted,
  onStale,
}: {
  role: RoleChoice;
  roles: RoleChoice[];
  onClose: () => void;
  onDeleted: () => void;
  onStale: () => void;
}) {
  const api = useApi();
  const { toast } = useToast();
  const [moveTo, setMoveTo] = useState<string>(largestPresetWithin(role.permissions));
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const [use, setUse] = useState(role.use);
  const used = !!use && use.grants + use.invitations + use.mappings > 0;

  async function remove() {
    setDeleting(true);
    setError("");
    try {
      await api.del(`/api/roles/${role.value}${used ? `?moveTo=${encodeURIComponent(moveTo)}` : ""}`);
      toast(`${role.label} deleted`, "success");
      onDeleted();
    } catch (err) {
      const { body } = err as { body?: { use?: RoleChoice["use"] } };
      // Given to somebody after this list was read: now there are holders to move
      if (!used && body?.use) setUse(body.use);
      setError((err as Error).message || "Could not delete the role.");
      onStale();
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Modal open onClose={onClose} title={`Delete ${role.label}?`} closeDisabled={deleting}>
      <div className="space-y-4">
        {used ? (
          <>
            <p className="text-sm">{role.label} is in use: {useCount(use)}. Everyone who holds it moves to the role you choose.</p>
            <Select
              label="Move Them To"
              value={moveTo}
              options={roles.filter((r) => r.value !== role.value).map((r) => ({ value: r.value, label: r.label }))}
              onChange={(e) => setMoveTo(e.target.value)}
            />
          </>
        ) : (
          <p className="text-sm">Nobody holds {role.label}.</p>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        <DialogActions>
          <Button type="button" variant="secondary" onClick={onClose} disabled={deleting}>
            Cancel
          </Button>
          <Button type="button" variant="danger" onClick={remove} disabled={deleting}>
            {deleting ? "Deleting…" : "Delete Role"}
          </Button>
        </DialogActions>
      </div>
    </Modal>
  );
}

export function CustomRoles() {
  const roles = useRoles();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleting, setDeleting] = useState<RoleChoice | null>(null);
  const custom = roles.roles.filter((r) => !r.preset);

  if (roles.loading) return null;
  if (roles.failed) {
    return (
      <SettingsCard title="Board Roles">
        <p role="alert" className="text-sm text-danger">
          Could not load the roles.{" "}
          <Button type="button" variant="linkDanger" className="underline" onClick={() => void roles.reload()}>
            Retry
          </Button>
        </p>
      </SettingsCard>
    );
  }

  return (
    <SettingsCard
      title="Board Roles"
      instanceScoped
      description="Owner, Member, Commenter and Viewer are built in. A role of your own picks exactly the permissions it holds, and is offered wherever a board role is chosen."
    >
      {!roles.available && custom.length === 0 ? (
        <ProUpsell title="Roles of Your Own">Choose exactly what a role on a board may do.</ProUpsell>
      ) : (
        <>
          {custom.length === 0 ? (
            <EmptyState>No roles of your own yet.</EmptyState>
          ) : (
            <ul className="divide-y divide-border">
              {custom.map((role) => (
                <li key={role.value} className="flex flex-wrap items-center gap-2 py-2.5 first:pt-0 last:pb-0">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-title-xs">{role.label}</p>
                    <p className="text-xs text-text-muted">
                      {role.permissions.length} permissions · {useCount(role.use)}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!roles.available}
                    aria-label={`Edit ${role.label}`}
                    onClick={() =>
                      setDraft({ id: role.value, name: role.label, basedOn: role.basedOn, permissions: new Set(role.permissions) })
                    }
                  >
                    Edit
                  </Button>
                  <Button size="sm" variant="dangerSecondary" aria-label={`Delete ${role.label}`} onClick={() => setDeleting(role)}>
                    Delete
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {roles.available ? (
            <Button
              onClick={() => setDraft({ id: null, name: "", basedOn: "member", permissions: presetPermissions("member") })}
            >
              New Role
            </Button>
          ) : (
            <ProUpsell title="Roles of Your Own">Your plan no longer includes them: they can be deleted, not created or changed.</ProUpsell>
          )}
        </>
      )}
      {draft && (
        <RoleEditor
          draft={draft}
          setDraft={setDraft}
          onClose={() => setDraft(null)}
          onSaved={() => {
            setDraft(null);
            void roles.reload();
          }}
        />
      )}
      {deleting && (
        <DeleteRole
          role={deleting}
          roles={roles.roles.filter((r) => r.preset || roles.available)}
          onStale={() => void roles.reload()}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setDeleting(null);
            void roles.reload();
          }}
        />
      )}
    </SettingsCard>
  );
}
