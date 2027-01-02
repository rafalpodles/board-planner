import { describe, expect, it } from "vitest";
import type { IColumnRule } from "@/types";
import { inOrder, RULE_SETS, setLabel, switchedOn, usualCategories, withRenamed } from "./rule-sets";

const rule = (kind: IColumnRule["rule"], categories = ["bug"], column = "done"): IColumnRule => ({ column, rule: kind, categories });

describe("usualCategories", () => {
  it("leaves out what is finished without a pull request", () => {
    expect(usualCategories(["Bug", "Docs", "user-story", "Idea", "EPIC", "documentation", "docs site"])).toEqual(["Bug", "user-story", "docs site"]);
  });

  it("takes them all when nothing else is there", () => {
    expect(usualCategories(["docs", "epic"])).toEqual(["docs", "epic"]);
  });
});

it("calls a set by all it switches on", () => {
  expect(RULE_SETS.map(setLabel)).toEqual(["Merged, CI Green", "Merged, CI Green, Approved", "Criteria Ticked"]);
  expect(setLabel(["merged", "approved"])).toBe("Merged, Approved");
});

describe("switchedOn", () => {
  it("starts a rule with the categories of the column's others, else the usual ones", () => {
    expect(switchedOn([rule("merged", ["bug"])], "done", ["checklist"], ["feature"])).toEqual([rule("merged"), rule("checklist", ["bug"])]);
    expect(switchedOn([rule("merged", ["bug"], "dropped")], "done", ["checklist"], ["feature"])).toEqual([rule("merged", ["bug"], "dropped"), rule("checklist", ["feature"])]);
  });

  it("brings Merged with CI, which an open pull request passes, and leaves a Merged that is on alone", () => {
    expect(switchedOn([], "done", ["ci"], ["bug"])).toEqual([rule("merged"), rule("ci")]);
    expect(switchedOn([rule("merged", ["feature"])], "done", ["ci"], ["bug"])).toEqual([rule("merged", ["feature"]), rule("ci", ["feature"])]);
  });
});

it("puts the rules in the order of the screen, so that off and on again is no change", () => {
  expect(inOrder([rule("checklist", ["b", "a"]), rule("ci", ["a"], "shipped"), rule("merged", ["x", "a"])], ["shipped", "done"], ["a", "b"])).toEqual([
    rule("ci", ["a"], "shipped"),
    rule("merged", ["a", "x"]),
    rule("checklist", ["a", "b"]),
  ]);
});

it("renames a category in the rules by its id, two swapped names included", () => {
  const before = [{ _id: "1", name: "bug" }, { _id: "2", name: "fix" }, { _id: "3", name: "gone" }];
  expect(withRenamed([rule("merged", ["bug", "fix", "gone"])], before, [{ _id: "1", name: "fix" }, { _id: "2", name: "bug" }])).toEqual([rule("merged", ["fix", "bug", "gone"])]);
  expect(withRenamed(undefined, before, before)).toBeUndefined();
});
