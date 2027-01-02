import { describe, expect, it } from "vitest";
import type { RuleConflict, RuleShortfall } from "@/types";
import { missingItems, overrideFailed, refusedBecause, ruleConflictIn, runConflictIn } from "./move-refusal";

const conflict = (...missing: Partial<RuleShortfall>[]) =>
  ({ column: { id: "done", label: "Done" }, missing: missing.map((one) => ({ rule: "ci", text: "the long sentence", ...one })) }) as RuleConflict;
const refusal = (body: object, status = 409) => Object.assign(new Error("the server's own words"), { status, body });

describe("what a refused move is missing", () => {
  it.each<[RuleShortfall["reason"], Partial<RuleShortfall>, string]>([
    ["no_pull_request", {}, "No pull request"],
    ["other_repository", { pullRequest: 7 }, "Pull request in another repository"],
    ["other_branch", { pullRequest: 7 }, "Pull request #7 goes into another branch"],
    ["not_merged", { pullRequest: 7 }, "Pull request #7 not merged"],
    ["closed", { pullRequest: 7 }, "Pull request #7 closed, not merged"],
    ["ci_failed", { pullRequest: 7 }, "CI failed on #7"],
    ["ci_running", { pullRequest: 7 }, "CI still running on #7"],
    ["ci_not_reported", { pullRequest: 7 }, "Required check not reported on #7"],
    ["ci_none", { pullRequest: 7 }, "No CI on #7"],
    ["ci_not_passed", { pullRequest: 7 }, "No check passed on #7"],
    ["unread", { pullRequest: 7 }, "CI on #7 could not be read"],
    ["unread", { rule: "merged", pullRequest: 7 }, "Pull request #7 could not be read"],
    ["unread", { rule: "merged" }, "Pull requests could not be read"],
    ["unread", {}, "CI could not be read"],
    ["unticked", { rule: "checklist", open: 2 }, "2 acceptance criteria open"],
    ["unticked", { rule: "checklist", open: 1 }, "1 acceptance criterion open"],
  ])("%s %o is said as %s", (reason, more, said) => {
    expect(missingItems(conflict({ reason, ...more }))).toEqual([said]);
  });

  it("says once what two rules both miss", () => {
    expect(missingItems(conflict({ rule: "merged", reason: "no_pull_request" }, { reason: "no_pull_request" }, { rule: "checklist", reason: "unticked", open: 3 }))).toEqual([
      "No pull request",
      "3 acceptance criteria open",
    ]);
  });

  it("falls back to the server's sentence for a reason this page does not know yet", () => {
    expect(missingItems(conflict({ reason: "from_tomorrow" as never }))).toEqual(["the long sentence"]);
  });
});

describe("a refusal", () => {
  const rules = conflict({ reason: "no_pull_request" }, { rule: "checklist", reason: "unticked", open: 2 });
  const run = { workerId: "w1", workerName: "mac-mini", phase: "agent", phaseAt: null };

  it("is a question only as a 409 that says what stopped the move", () => {
    expect(ruleConflictIn(refusal({ ruleConflict: rules }))).toBe(rules);
    expect(runConflictIn(refusal({ runConflict: run }))).toBe(run);
    for (const err of [refusal({ ruleConflict: rules, runConflict: run }, 500), refusal({ error: "Conflict" }), new Error("boom"), null, undefined]) {
      expect([ruleConflictIn(err), runConflictIn(err)]).toEqual([undefined, undefined]);
    }
  });

  it("is one line for one task of a bulk move", () => {
    expect(refusedBecause(refusal({ ruleConflict: rules }))).toBe("No pull request, 2 acceptance criteria open");
    expect(refusedBecause(refusal({ runConflict: run }))).toBe("Running on mac-mini");
    expect(refusedBecause(refusal({ runConflict: { ...run, workerName: undefined } }))).toBe("Running on w1");
    expect(refusedBecause(new Error("boom"))).toBe("Could not be moved");
  });

  it("of an override says whether trying again can help", () => {
    expect(overrideFailed(refusal({}, 403), "moved")).toBe("Your role does not allow this.");
    expect(overrideFailed(new Error("boom"), "created")).toBe("Not created. Try again.");
  });
});
