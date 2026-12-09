// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import type { ApiTaskTriage, ApiTriageSuggestion } from "@/types";

export interface TriageTaskState {
  assignee: string | null;
  category: string;
  customFieldValues: Record<string, unknown>;
}

function settled(s: ApiTriageSuggestion, task: TriageTaskState): boolean {
  if (s.field === "assignee") return !!task.assignee;
  // A task always has a category, so only the very one suggested settles it
  if (s.field === "category") return task.category === s.value;
  const value = task.customFieldValues[s.fieldId ?? ""];
  return value !== undefined && value !== null && value !== "";
}

export function visibleSuggestions(triage: ApiTaskTriage, task: TriageTaskState): ApiTriageSuggestion[] {
  return triage.suggestions.filter((s) => {
    if (s.outcome === "open") return !settled(s, task);
    if (s.outcome !== "applied") return false;
    // Rows applied before appliedBy was stored say who only through the board's mode
    return s.appliedBy ? s.appliedBy === "triage" : triage.mode === "auto";
  });
}
