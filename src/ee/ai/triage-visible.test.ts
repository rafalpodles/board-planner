import { describe, it, expect } from "vitest";
import { visibleSuggestions, type TriageTaskState } from "./triage-visible";
import type { ApiTaskTriage, ApiTriageSuggestion } from "@/types";

const assignee: ApiTriageSuggestion = { _id: "a", field: "assignee", value: "member", reason: "", outcome: "open" };
const category: ApiTriageSuggestion = { _id: "c", field: "category", value: "bug", reason: "", outcome: "open" };
const component: ApiTriageSuggestion = { _id: "f", field: "custom", fieldId: "comp", value: "mobile", reason: "", outcome: "open" };
const unset: TriageTaskState = { assignee: null, category: "feature", customFieldValues: {} };

const triage = (suggestions: ApiTriageSuggestion[], mode: ApiTaskTriage["mode"] = "suggest"): ApiTaskTriage => ({ state: "ready", mode, suggestions });
const ids = (t: ApiTaskTriage, task = unset) => visibleSuggestions(t, task).map((s) => s._id);

describe("visibleSuggestions", () => {
  it("shows every open suggestion on a task that has none of those fields", () => {
    expect(ids(triage([assignee, category, component]))).toEqual(["a", "c", "f"]);
  });

  it("hides an open assignee suggestion once anybody is assigned, the suggested person or not", () => {
    expect(ids(triage([assignee]), { ...unset, assignee: "member" })).toEqual([]);
    expect(ids(triage([assignee]), { ...unset, assignee: "rpo" })).toEqual([]);
  });

  it("hides an open field suggestion once the field holds any option", () => {
    expect(ids(triage([component]), { ...unset, customFieldValues: { comp: "web" } })).toEqual([]);
    expect(ids(triage([component]), { ...unset, customFieldValues: { comp: "" } })).toEqual(["f"]);
    expect(ids(triage([component]), { ...unset, customFieldValues: { other: "web" } })).toEqual(["f"]);
  });

  it("hides a category suggestion only when the task already has that category", () => {
    expect(ids(triage([category]), { ...unset, category: "bug" })).toEqual([]);
    expect(ids(triage([category]), { ...unset, category: "doc" })).toEqual(["c"]);
  });

  it("never shows a dismissed or undone suggestion", () => {
    expect(ids(triage([{ ...assignee, outcome: "dismissed" }, { ...category, outcome: "undone" }]))).toEqual([]);
  });

  it("shows an applied suggestion only when triage applied it, whatever the board's mode", () => {
    const byTriage = { ...assignee, outcome: "applied" as const, appliedBy: "triage" as const };
    const byPerson = { ...assignee, outcome: "applied" as const, appliedBy: "person" as const };
    const set = { ...unset, assignee: "member" };
    expect(ids(triage([byTriage], "auto"), set)).toEqual(["a"]);
    expect(ids(triage([byTriage], "suggest"), set)).toEqual(["a"]);
    expect(ids(triage([byPerson], "auto"), set)).toEqual([]);
    expect(ids(triage([byPerson], "suggest"), set)).toEqual([]);
  });

  it("reads an applied row stored without appliedBy by the board's mode", () => {
    const applied = { ...assignee, outcome: "applied" as const };
    const set = { ...unset, assignee: "member" };
    expect(ids(triage([applied], "auto"), set)).toEqual(["a"]);
    expect(ids(triage([applied], "suggest"), set)).toEqual([]);
  });
});
