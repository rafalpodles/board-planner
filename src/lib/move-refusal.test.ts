import { describe, expect, it } from "vitest";
import type { RuleConflict, RuleShortfall } from "@/types";
import { missingItems, notMoved, overrideFailed, refusedBecause, ruleConflictIn, runConflictIn } from "./move-refusal";

const conflict = (...missing: Partial<RuleShortfall>[]) =>
  ({ column: { id: "done", label: "Done" }, missing: missing.map((one) => ({ rule: "ci", text: "the long sentence", ...one })) }) as RuleConflict;
const refusal = (body: object, status = 409) => Object.assign(new Error("the server's own words"), { status, body });

describe("what a refused move is missing", () => {
  it.each<[RuleShortfall["reason"], Partial<RuleShortfall>, string]>([
    ["no_pull_request", {}, "No pull request"],
    ["other_repository", { pullRequest: 7 }, "Pull request in another repository"],
    ["not_approved", { pullRequest: 12, provider: "gitlab" }, "Pull request !12 not approved"],
    ["approval_out_of_date", { pullRequest: 12, provider: "gitlab" }, "Approval out of date on !12"],
    ["other_branch", { pullRequest: 7, baseBranch: "main" }, "Pull request #7 does not go into main"],
    ["other_branch", { pullRequest: 7 }, "Pull request #7 goes into another branch"],
    ["not_merged", { pullRequest: 7 }, "Pull request #7 not merged"],
    ["closed", { pullRequest: 7 }, "Pull request #7 closed, not merged"],
    ["ci_failed", { pullRequest: 7 }, "CI failed on #7"],
    ["ci_running", { pullRequest: 7 }, "CI still running on #7"],
    ["ci_not_reported", { pullRequest: 7, check: "gate" }, "Required check gate not reported on #7"],
    ["ci_not_reported", { pullRequest: 7 }, "Required check not reported on #7"],
    ["ci_none", { pullRequest: 7 }, "No CI on #7"],
    ["ci_not_passed", { pullRequest: 7 }, "No CI pass recorded on #7"],
    ["not_approved", { rule: "approved", pullRequest: 7 }, "Pull request #7 not approved"],
    ["approval_out_of_date", { rule: "approved", pullRequest: 7 }, "Approval out of date on #7"],
    ["unread", { rule: "approved", pullRequest: 7 }, "Latest commit of #7 could not be read"],
    ["unread", { pullRequest: 7 }, "CI on #7 could not be read"],
    ["unread", { rule: "merged", pullRequest: 7 }, "Pull request #7 could not be read"],
    ["unread", { rule: "merged" }, "Pull request could not be read"],
    ["unread", {}, "CI could not be read"],
    ["unticked", { rule: "checklist", open: 2 }, "2 acceptance criteria open"],
    ["unticked", { rule: "checklist", open: 1 }, "1 acceptance criterion open"],
  ])("%s %o is said as %s", (reason, more, said) => {
    expect(missingItems(conflict({ reason, ...more }))).toEqual({ items: [said], cause: undefined });
  });

  it("says once what two rules both miss", () => {
    expect(missingItems(conflict({ rule: "merged", reason: "no_pull_request" }, { reason: "no_pull_request" }, { rule: "checklist", reason: "unticked", open: 3 })).items).toEqual([
      "No pull request",
      "3 acceptance criteria open",
    ]);
  });

  it("falls back to the server's sentence for a reason this page does not know yet", () => {
    expect(missingItems(conflict({ reason: "from_tomorrow" as never })).items).toEqual(["the long sentence"]);
  });

  describe("when its pull request could not be read again", () => {
    const unread = (short: string, ...missing: Partial<RuleShortfall>[]) => ({ ...conflict(...missing), unread: "the long cause", unreadShort: short });

    it("says what the board knew before, and the cause once beside it", () => {
      const both = [{ rule: "merged", reason: "unread", known: "not_merged", pullRequest: 7 }, { reason: "unread", known: "ci_failed", pullRequest: 7 }] as const;
      expect(missingItems(unread("GitHub did not answer", ...both))).toEqual({ items: ["Pull request #7 not merged", "CI failed on #7"], cause: "GitHub did not answer" });
      expect(missingItems(unread("No GitHub token", { rule: "merged", reason: "unread", known: "no_pull_request" }, { reason: "unread", known: "no_pull_request" }))).toEqual({
        items: ["No pull request"],
        cause: "No GitHub token",
      });
    });

    it.each([
      ["GitHub did not answer", "Pull request #7 and CI could not be read: GitHub did not answer"],
      ["Sync the board", "Pull request #7 and CI could not be read: sync the board"],
    ])("is one thing with the cause in it when the board knew nothing: %s", (short, said) => {
      const nothing = [{ rule: "merged", reason: "unread", known: "unread", pullRequest: 7 }, { reason: "unread", known: "unread", pullRequest: 7 }] as const;
      expect(missingItems(unread(short, ...nothing, { rule: "checklist", reason: "unticked", open: 1 }))).toEqual({ items: [said, "1 acceptance criterion open"], cause: undefined });
    });

    it("is the latest commit for an approval, which the board itself knows", () => {
      const both = [{ rule: "merged", reason: "unread", known: "unread", pullRequest: 7 }, { rule: "approved", reason: "unread", known: "unread", pullRequest: 7 }] as const;
      expect(missingItems(unread("GitHub did not answer", ...both)).items).toEqual(["Pull request #7 and latest commit could not be read: GitHub did not answer"]);
      const ci = { reason: "unread", known: "unread", pullRequest: 7 } as const;
      expect(missingItems(unread("GitHub did not answer", both[0], ci, both[1])).items).toEqual(["Pull request #7, CI and latest commit could not be read: GitHub did not answer"]);
      expect(missingItems(unread("GitHub did not answer", both[1])).items).toEqual(["Latest commit of #7 could not be read: GitHub did not answer"]);
      expect(missingItems(unread("GitHub did not answer", { ...both[1], known: "approval_out_of_date" }))).toEqual({ items: ["Approval out of date on #7"], cause: "GitHub did not answer" });
    });

    it("is on the one line of a bulk move too", () => {
      expect(refusedBecause(refusal({ ruleConflict: unread("GitHub asked too often, try in 4 min", { rule: "merged", reason: "unread", known: "not_merged", pullRequest: 7 }) }))).toBe(
        "Pull request #7 not merged. GitHub asked too often, try in 4 min"
      );
    });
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

  it("is one sentence for a toast", () => {
    expect(notMoved({ taskKey: "TP-1", run })).toBe("TP-1 not moved: it is running on mac-mini");
    const merged = { rule: "merged", reason: "not_merged", pullRequest: 7 } as const;
    const failed = { reason: "ci_failed", pullRequest: 7 } as const;
    expect(notMoved({ taskKey: "TP-1", rules: conflict(merged, failed, { rule: "checklist", reason: "unticked", open: 2 }) })).toBe("TP-1 not moved: pull request #7 not merged and 2 more");
    expect(notMoved({ taskKey: "TP-1", rules: conflict(failed) })).toBe("TP-1 not moved: CI failed on #7");
  });

  it("of an override says whether trying again can help", () => {
    expect(overrideFailed(refusal({}, 403), "moved")).toBe("Your role does not allow this.");
    expect(overrideFailed(refusal({}, 404), "moved")).toBe("Not moved: the task is gone.");
    expect(overrideFailed(refusal({}, 409), "moved")).toBe("The task just changed. Try again.");
    expect(overrideFailed(refusal({}, 409), "created")).toBe("The board just changed. Try again.");
    expect(overrideFailed(refusal({}, 404), "created")).toBe("Not created: the board is gone.");
    expect(overrideFailed(new Error("boom"), "created")).toBe("Not created. Try again.");
  });
});
