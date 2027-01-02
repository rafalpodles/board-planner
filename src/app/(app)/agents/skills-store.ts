"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import type { SkillDraft } from "@/lib/skill-rules";
import type { ApiSkill, ApiSkillSummary } from "@/types";

// Apart from the catalog's own store, which the task page and Project Settings read too
export function useSkills(active: boolean) {
  const api = useApi();
  const [skills, setSkills] = useState<ApiSkillSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const started = useRef(false);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setRefreshing(true);
    try {
      const rows: ApiSkillSummary[] = await api.get("/api/skills");
      if (seq !== loadSeq.current) return;
      setSkills(rows);
      setFailed(false);
    } catch {
      if (seq === loadSeq.current) setFailed(true);
    } finally {
      if (seq === loadSeq.current) setRefreshing(false);
    }
  }, [api]);

  useEffect(() => {
    if (!active || started.current) return;
    started.current = true;
    void load();
  }, [active, load]);

  const readSkill = useCallback(
    async (id: string): Promise<ApiSkill> => {
      try {
        return await api.get(`/api/skills/${id}`);
      } catch (error) {
        void load();
        throw error;
      }
    },
    [api, load]
  );

  // A refused write reloads too: what refused it is usually a change somebody else made
  const write = async (request: Promise<unknown>) => {
    try {
      await request;
    } finally {
      await load();
    }
  };

  return {
    skills,
    failed,
    refreshing,
    reload: load,
    readSkill,
    createSkill: (draft: SkillDraft) => write(api.post("/api/skills", draft)),
    updateSkill: (id: string, draft: SkillDraft, revision: number) => write(api.put(`/api/skills/${id}`, { ...draft, revision })),
    deleteSkill: (id: string, revision: number) => write(api.del(`/api/skills/${id}`, { revision })),
  };
}
