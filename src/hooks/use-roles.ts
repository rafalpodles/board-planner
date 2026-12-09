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
  options: (current?: string | null, described?: boolean) => { value: string; label: string }[];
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

export function rolesState(
  roles: RoleChoice[],
  { available = false, loading = false, failed = false, reload = async () => {} }: Partial<Pick<RolesState, "available" | "loading" | "failed" | "reload">> = {}
): RolesState {
  const byValue = new Map(roles.map((r) => [r.value, r]));
  return {
    roles,
    available,
    loading,
    failed,
    reload,
    labelOf: (relation) => {
      if (!relation) return "No access";
      if (isPresetRelation(relation)) return ROLE_LABELS[relation];
      return byValue.get(relation)?.label ?? (loading ? "…" : "A deleted role");
    },
    managesMembers: (relation) => !!relation && !!byValue.get(relation)?.permissions.includes("member.manage"),
    options: (current, described = false) => {
      const listed = roles.map((r) => ({
        value: r.value,
        label: described && isPresetRelation(r.value) ? `${r.label}: ${ROLE_SUMMARIES[r.value]}` : r.label,
      }));
      if (!current || current === "none" || byValue.has(current)) return listed;
      return [...listed, { value: current, label: loading ? "…" : "A deleted role" }];
    },
  };
}
