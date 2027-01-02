"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import type { SkillDraft } from "@/lib/skill-rules";
import type { AgentScope, ApiSkill, ApiSkillSummary, FoundSkills, OutdatedWorkers, SkillAddResult, SkillCheck, SkillUpdate } from "@/types";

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
  const write = async <T = unknown>(request: Promise<T>): Promise<T> => {
    try {
      return await request;
    } finally {
      await load();
    }
  };

  const findSkills = (address: string): Promise<FoundSkills> => api.post("/api/skills/github", { address }, { relayed: true });

  const readFoundFile = useCallback(
    async ({ address, commit }: FoundSkills, path: string, sha: string): Promise<string> => {
      const query = new URLSearchParams({ address, commit, path, sha });
      return ((await api.get(`/api/skills/github/file?${query}`, { relayed: true })) as { text: string }).text;
    },
    [api]
  );

  const addSkills = async ({ address, ref, folder, commit }: FoundSkills, paths: string[]): Promise<SkillAddResult[]> => {
    const request = api.post("/api/skills/github/add", { address, ref, folder, commit, paths }, { relayed: true });
    return ((await write(request)) as { results: SkillAddResult[] }).results;
  };

  // The list is read after it, so that an answer is never held against an older version than it was given for
  const checkSkills = async (): Promise<SkillCheck[]> =>
    ((await write(api.post("/api/skills/updates", {}, { relayed: true }))) as { checks: SkillCheck[] }).checks;

  const readUpdate = useCallback((id: string): Promise<SkillUpdate> => api.get(`/api/skills/${id}/update`, { relayed: true }), [api]);

  return {
    checkSkills,
    readUpdate,
    takeUpdate: (id: string, { revision, commit, files }: SkillUpdate): Promise<ApiSkill> =>
      write(api.post(`/api/skills/${id}/update`, { revision, commit, files }, { relayed: true })),
    restoreSkill: (id: string, revision: number) => write(api.post(`/api/skills/${id}/restore`, { revision })),
    findSkills,
    readFoundFile,
    addSkills,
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

/** A personal agent runs on its owner's machines only; with no agent yet, nothing is asked */
export function useOutdatedWorkers(scope?: AgentScope): OutdatedWorkers {
  const api = useApi();
  const [outdated, setOutdated] = useState<OutdatedWorkers>(null);

  useEffect(() => {
    if (!scope) return;
    let current = true;
    void (async () => {
      try {
        const answer: { outdatedWorkers: OutdatedWorkers } = await api.get(`/api/skills/workers${scope === "user" ? "?own=1" : ""}`);
        if (current) setOutdated(answer.outdatedWorkers);
      } catch {}
    })();
    return () => {
      current = false;
    };
  }, [api, scope]);

  return outdated;
}
