"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useApi } from "./use-api";
import { PERMISSIONS, PRESET_ROLES, ROLE_LABELS, ROLE_ORDER, ROLE_SUMMARIES, isPresetRelation, type Permission } from "@/lib/permissions";
import type { GrantRelation, ProjectRole } from "@/types";

export interface RoleUse {
  grants: number;
  invitations: number;
  mappings: number;
}

export interface RoleChoice {
  value: ProjectRole;
  label: string;
  preset: boolean;
  basedOn: GrantRelation;
  permissions: Permission[];
  use?: RoleUse;
}

export const PRESET_CHOICES: RoleChoice[] = ROLE_ORDER.map((role) => ({
  value: role,
  label: ROLE_LABELS[role],
  preset: true,
  basedOn: role,
  permissions: PERMISSIONS.filter((p) => PRESET_ROLES[role].has(p)),
}));

export interface RolesState {
  roles: RoleChoice[];
  available: boolean;
  loading: boolean;
  failed: boolean;
  reload: () => Promise<void>;
  labelOf: (relation: string | null | undefined) => string;
  managesMembers: (relation: string | null | undefined) => boolean;
  /** Whether a reader holding these permissions on the board may give this role; null holds every one */
  mayGive: (relation: string | null | undefined, held: readonly string[] | null) => boolean;
  /** Whether they may take it away: the plan does not matter, and a role that is gone or did not load is the server's to judge */
  mayTakeAway: (relation: string | null | undefined, held: readonly string[] | null) => boolean;
  /** The role a newcomer starts with: the broadest built-in role below Owner that the reader may give */
  firstGivable: (held: readonly string[] | null) => ProjectRole | null;
  options: (current?: string | null, described?: boolean, held?: readonly string[] | null) => { value: string; label: string }[];
}

export function useRoles(): RolesState {
  const api = useApi();
  const [roles, setRoles] = useState<RoleChoice[]>(PRESET_CHOICES);
  const [available, setAvailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  const reload = useCallback(async () => {
    try {
      const data: { roles?: RoleChoice[]; available?: boolean } | undefined = await api.get("/api/roles");
      if (!Array.isArray(data?.roles)) throw new Error("No roles in the answer");
      setRoles(data.roles);
      setAvailable(!!data.available);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return useMemo(() => rolesState(roles, { available, loading, failed, reload }), [roles, available, loading, failed, reload]);
}

const NEWCOMER_ROLES: readonly GrantRelation[] = ["member", "commenter", "viewer"];

export function rolesState(
  roles: RoleChoice[],
  { available = false, loading = false, failed = false, reload = async () => {} }: Partial<Pick<RolesState, "available" | "loading" | "failed" | "reload">> = {}
): RolesState {
  const byValue = new Map(roles.map((r) => [r.value, r]));
  const mayGive = (relation: string | null | undefined, held: readonly string[] | null) => {
    const role = relation ? byValue.get(relation) : undefined;
    if (!role || (!role.preset && !available)) return false;
    return held === null || role.permissions.every((p) => held.includes(p));
  };
  return {
    roles,
    available,
    loading,
    failed,
    reload,
    labelOf: (relation) => {
      if (!relation) return "No access";
      if (isPresetRelation(relation)) return ROLE_LABELS[relation];
      return byValue.get(relation)?.label ?? (loading ? "…" : failed ? "A role that did not load" : "A deleted role");
    },
    managesMembers: (relation) => !!relation && !!byValue.get(relation)?.permissions.includes("member.manage"),
    mayGive,
    mayTakeAway: (relation, held) => {
      const role = relation ? byValue.get(relation) : undefined;
      return held === null || !role || role.permissions.every((p) => held.includes(p));
    },
    firstGivable: (held) => NEWCOMER_ROLES.find((r) => mayGive(r, held)) ?? null,
    options: (current, described = false, held = null) => {
      const listed = roles.filter((r) => r.value === current || mayGive(r.value, held)).map((r) => ({
        value: r.value,
        label: described && isPresetRelation(r.value) ? `${r.label}: ${ROLE_SUMMARIES[r.value]}` : r.label,
      }));
      if (!current || current === "none" || byValue.has(current)) return listed;
      return [...listed, { value: current, label: loading ? "…" : failed ? "A role that did not load" : "A deleted role" }];
    },
  };
}
