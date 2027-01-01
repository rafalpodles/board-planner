import { describe, expect, it } from "vitest";
import { judge, nextBaseline, type FieldState } from "./merge";

const BASE = { remote: "r0", local: "l0" };
const state = (remote: string, local: string, incoming: string | undefined = `in:${remote}`): FieldState => ({ remote, local, incoming, agree: incoming === local });

describe("judging one field against what both sides last agreed on", () => {
  it.each([
    ["nothing changed", state("r0", "l0"), true, "settled"],
    ["only the other side changed", state("r1", "l0"), false, "take"],
    ["only this board changed", state("r0", "l1"), true, "keep"],
    ["both changed, the other side last", state("r1", "l1"), true, "take"],
    ["both changed, this board last", state("r1", "l1"), false, "keep"],
    ["both changed to the same", state("r1", "in:r1"), false, "settled"],
    ["the other side changed to what this board cannot hold", { remote: "r1", local: "l0", incoming: undefined, agree: false }, true, "settled"],
    ["the same, with a change here", { remote: "r1", local: "l1", incoming: undefined, agree: false }, true, "keep"],
  ])("%s", (_case, field, newer, verdict) => {
    expect(judge(BASE, field, newer)).toBe(verdict);
  });

  it("takes a difference for a change on both sides when the two never agreed", () => {
    expect(judge(undefined, state("r1", "l1"), true)).toBe("take");
    expect(judge(undefined, state("r1", "l1"), false)).toBe("keep");
    expect(judge(undefined, state("r1", "in:r1"), true)).toBe("settled");
    expect(judge(undefined, { remote: null, local: "medium", incoming: undefined, agree: false }, false)).toBe("settled");
  });
});

describe("what is remembered after the verdict", () => {
  it("is both values once settled", () => {
    expect(nextBaseline(BASE, state("r1", "in:r1"), "settled")).toEqual({ remote: "r1", local: "in:r1" });
  });

  it("still differs from a kept value, so the next look finds it again, and the same way", () => {
    for (const [before, field] of [[BASE, state("r0", "l1")], [BASE, state("r1", "l1")], [undefined, state("r1", "l1")]] as const) {
      const after = nextBaseline(before, field, "keep");
      expect(after.remote).toBe(field.remote);
      expect(judge(after, field, true)).toBe("keep");
    }
  });
});
