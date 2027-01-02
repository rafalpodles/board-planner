import { describe, it, expect } from "vitest";
import {
  agentProblems,
  brokenProblems,
  isRunnable,
  keysOf,
  mergesWithoutAPerson,
  normaliseComposition,
  sequenceOf,
} from "./agent-rules";
import { AgentComposition, ApiAgentBlock, StoredComposition } from "@/types";

function block(over: Partial<ApiAgentBlock> & Pick<ApiAgentBlock, "key">): ApiAgentBlock {
  return {
    _id: over.key,
    kind: "gate",
    name: over.key,
    description: "",
    builtIn: true,
    gateKind: "",
    params: {},
    prompt: "",
    capability: "read-only",
    model: "",
    fallbackModel: "",
    deterministic: false,
    ...over,
  } as ApiAgentBlock;
}

const BLOCKS: ApiAgentBlock[] = [
  block({ key: "implement", kind: "step", capability: "edit" }),
  block({ key: "analyse", kind: "step", capability: "read-only" }),
  block({ key: "plan", kind: "step", capability: "plan" }),
  block({ key: "plan-again", kind: "step", capability: "plan" }),
  block({ key: "push", kind: "step", deterministic: true }),
  block({ key: "pull-request", kind: "step", deterministic: true }),
  block({ key: "merge", kind: "step", deterministic: true }),
  block({ key: "review", gateKind: "review" }),
  block({ key: "security-review", gateKind: "review" }),
  block({ key: "diff-size", gateKind: "diff-size" }),
  block({ key: "protected-paths", gateKind: "protected-paths" }),
  // A second block of the same kind, as POST /api/agent-blocks would create it: the key comes from
  // the name, so nothing keyed on the literal "protected-paths" would recognise this one
  block({ key: "protected-files-strict", gateKind: "protected-paths" }),
  block({ key: "polish", kind: "step", capability: "edit" }),
  block({ key: "build", gateKind: "build" }),
  block({ key: "test-run", gateKind: "test-run" }),
  // The only block here whose display name differs from its key. `block()` defaults `name` to the
  // key, so every other one is a fixture in which "speaks in keys" and "speaks in names" produce
  // the same string — and an assertion over them could not tell the two apart.
  block({ key: "tests-pass", gateKind: "test-run", name: "Tests pass" }),
];

const lookup = (key: string) => BLOCKS.find((b) => b.key === key);

// Written as bare keys on purpose: that is the shape stored before entries existed, so every
// assertion below also exercises the coercion that reads it.
function composition(over: StoredComposition = {}): AgentComposition {
  return normaliseComposition(over);
}

describe("sequenceOf", () => {
  it("reads the buckets in order, so a rule spanning two of them sees them as one list", () => {
    const seq = keysOf(
      composition({ implementation: ["implement"], verification: ["review"], delivery: ["push"] })
    );
    expect(seq).toEqual(["implement", "review", "push"]);
  });

  // An agent stored before a bucket existed comes back without it, and every rule indexes by bucket
  it("survives a bucket the stored agent does not have", () => {
    expect(keysOf(composition({ implementation: ["implement"] }))).toEqual(["implement"]);
  });
});

describe("agentProblems", () => {
  it("passes the composition the worker runs today", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["diff-size", "review"],
        delivery: ["push", "pull-request"],
      }),
      lookup
    );
    expect(problems).toEqual([]);
  });

  it("refuses a merge that nothing reviewed", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["diff-size"],
        delivery: ["push", "pull-request", "merge"],
      }),
      lookup
    );
    expect(problems).toHaveLength(1);
    expect(problems[0].message).toMatch(/nothing having reviewed/);
    expect(problems[0].severity).toBe("risky");
  });

  // The gate is recognised by what it does, not by the key somebody gave it
  it("accepts any review-kind gate as the reviewer, not just the one named review", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["security-review"],
        delivery: ["push", "pull-request", "merge"],
      }),
      lookup
    );
    expect(problems).toEqual([]);
  });

  it("refuses a review that only happens after the merge", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        delivery: ["push", "pull-request", "merge", "review"],
      }),
      lookup
    );
    expect(problems.some((p) => /nothing having reviewed/.test(p.message))).toBe(true);
  });

  it("refuses a merge with no pull request to merge", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["review"],
        delivery: ["push", "merge"],
      }),
      lookup
    );
    expect(problems).toContainEqual({
      severity: "broken",
      message: "Merge runs without a pull request to merge. Put Pull request before it.",
    });
  });

  it("refuses a pull request on a branch nobody pushed", () => {
    const problems = agentProblems(
      composition({ implementation: ["implement"], delivery: ["pull-request"] }),
      lookup
    );
    expect(problems.some((p) => /never pushed/.test(p.message))).toBe(true);
  });

  it("refuses work that nothing sends anywhere", () => {
    const problems = agentProblems(
      composition({ implementation: ["implement"], verification: ["diff-size"] }),
      lookup
    );
    expect(problems).toHaveLength(1);
    expect(problems[0].message).toMatch(/stays in a worktree/);
    expect(problems[0].severity).toBe("broken");
  });

  // The point of the rule is the writing, not the pushing: an agent that only reads has nothing
  // to send and must not be nagged for it
  it("says nothing about push when the agent never writes", () => {
    const problems = agentProblems(
      composition({ analysis: ["analyse"], verification: ["diff-size", "review"] }),
      lookup
    );
    expect(problems).toEqual([]);
  });

  it("refuses a push that runs before the last step that writes", () => {
    const problems = agentProblems(
      composition({ implementation: ["push", "implement"] }),
      lookup
    );
    expect(problems).toHaveLength(1);
    expect(problems[0].message).toMatch(/before the last step that changes files/);
  });

  it("names every problem at once rather than stopping at the first", () => {
    const problems = agentProblems(
      composition({ implementation: ["implement"], delivery: ["merge"] }),
      lookup
    );
    expect(problems).toHaveLength(3);
  });
});

describe("brokenProblems", () => {
  // The operator chose to allow this one; refusing it on save would take the choice back
  it("leaves an unreviewed merge to the operator", () => {
    const broken = brokenProblems(
      composition({
        implementation: ["implement"],
        delivery: ["push", "pull-request", "merge"],
      }),
      lookup
    );
    expect(broken).toEqual([]);
  });

  it("keeps the ones that cannot run at all", () => {
    const broken = brokenProblems(
      composition({ implementation: ["implement"], delivery: ["merge"] }),
      lookup
    );
    expect(broken.map((p) => p.severity)).toEqual(["broken", "broken"]);
  });
});

describe("rules the shape of the old pipeline used to guarantee", () => {
  // worker/src/gates/index.ts said it outright: the static gates run first because build runs npm
  // on a tree the agent just wrote, executing its content before any gate has read it
  it("refuses a build that runs on written code before protected-paths has read it", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["build", "protected-paths", "review"],
        delivery: ["push", "pull-request"],
      }),
      lookup
    );
    expect(problems.some((p) => /before .*protected/i.test(p.message))).toBe(true);
    expect(problems.find((p) => /before .*protected/i.test(p.message))?.severity).toBe("broken");
  });

  // build was the only executing gate any composition here used, so dropping test-run from the set
  // was undetectable — and a Tests pass gate runs the suite over files the agent just wrote
  it("refuses a test-run that comes before protected-paths, exactly as it refuses a build", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["test-run", "protected-paths"],
        delivery: ["push"],
      }),
      lookup
    );
    expect(problems.some((p) => p.severity === "broken" && /protected/i.test(p.message))).toBe(true);
  });

  // One gate standing after one write is not the property. The second write is unread.
  it("refuses a second write that no protected-paths gate stands between and the build", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["protected-paths", "polish", "build"],
        delivery: ["push"],
      }),
      lookup
    );
    expect(problems.some((p) => p.severity === "broken" && /protected/i.test(p.message))).toBe(true);
  });

  // BP-1127: the shipped agents leave the gate out, and the sandbox confines the build
  it("asks nothing of an agent that carries no protected-paths gate at all", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["build", "test-run", "review"],
        delivery: ["push", "pull-request", "merge"],
      }),
      lookup
    );
    expect(problems).toEqual([]);
  });

  it("accepts a second protected-paths gate after the second write", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["protected-paths", "polish", "protected-files-strict", "build"],
        delivery: ["push"],
      }),
      lookup
    );
    expect(problems).toEqual([]);
  });

  // Keyed on the kind, like the worker: a block created from the catalog gets a key from its name
  it("accepts any protected-paths-kind gate as the guard, not just the one named protected-paths", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["protected-files-strict", "build"],
        delivery: ["push"],
      }),
      lookup
    );
    expect(problems).toEqual([]);
  });

  // Anything after a merge judges a change that has already landed: it cannot stop it, and the
  // board would say the merge was blocked for work that is on the base branch
  it("refuses a gate placed after Merge", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["protected-paths"],
        delivery: ["push", "pull-request", "merge", "review"],
      }),
      lookup
    );
    expect(problems.some((p) => p.severity === "broken" && /not last/i.test(p.message))).toBe(true);
  });

  // BP-459: it listed the raw keys, so the banner read "…: protected-paths, test-run runs after…"
  // beside blocks the rest of the product calls Protected files and Tests pass.
  it("names the blocks after Merge the way the rest of the product does", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["protected-paths"],
        delivery: ["push", "pull-request", "merge", "tests-pass"],
      }),
      lookup
    );
    const notLast = problems.find((p) => /not last/i.test(p.message))!;
    expect(notLast).toBeTruthy();
    expect(notLast.message).toContain("Tests pass");
    expect(notLast.message).not.toContain("tests-pass");
  });

  it("accepts the same agent with Merge at the end", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["protected-paths", "review"],
        delivery: ["push", "pull-request", "merge"],
      }),
      lookup
    );
    expect(problems).toEqual([]);
  });

  it("accepts the same gates in the order the worker used to hardcode", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["protected-paths", "build", "review"],
        delivery: ["push", "pull-request"],
      }),
      lookup
    );
    expect(problems).toEqual([]);
  });

  // Nothing was written, so there is nothing whose content the build could execute
  it("says nothing about ordering when no step writes", () => {
    const problems = agentProblems(
      composition({ verification: ["build", "protected-paths"] }),
      lookup
    );
    expect(problems).toEqual([]);
  });

  // The review has to judge the finished work, not an empty tree in an earlier bucket
  it("refuses a review that ran before the last thing that wrote", () => {
    const problems = agentProblems(
      composition({
        analysis: ["review"],
        implementation: ["implement"],
        verification: ["protected-paths"],
        delivery: ["push", "pull-request", "merge"],
      }),
      lookup
    );
    expect(problems.some((p) => /nothing having reviewed/.test(p.message))).toBe(true);
  });

  it("accepts a review that comes after the writing", () => {
    const problems = agentProblems(
      composition({
        implementation: ["implement"],
        verification: ["protected-paths", "review"],
        delivery: ["push", "pull-request", "merge"],
      }),
      lookup
    );
    expect(problems).toEqual([]);
  });

  // A composition can carry the same block twice, so a rule reading the first occurrence is wrong
  it("reads the last push, not the first, when the agent pushes twice", () => {
    const problems = agentProblems(
      composition({
        implementation: ["push", "implement"],
        delivery: ["push", "pull-request"],
      }),
      lookup
    );
    expect(problems).toEqual([]);
  });

  // Every agent is empty between "New agent" and the first block dragged in, so an empty one is a
  // draft. isRunnable is what the project-default route asks before pointing a worker at it.
  it("treats an empty agent as a draft rather than a broken composition", () => {
    expect(agentProblems(composition(), lookup)).toEqual([]);
    expect(isRunnable(composition())).toBe(false);
    expect(isRunnable(composition({ implementation: ["implement"], delivery: ["push"] }))).toBe(true);
  });
});

describe("composition entries", () => {
  // The shape change that makes per-position configuration possible at all
  it("carries parameters set on a position, not only on the block", () => {
    const composed = normaliseComposition({
      verification: [{ key: "diff-size", params: { maxLines: "50" } }, "review"],
    });
    expect(sequenceOf(composed)).toEqual([
      { key: "diff-size", params: { maxLines: "50" } },
      { key: "review", params: undefined },
    ]);
  });

  it("reads a composition stored as bare keys, so nothing needs migrating", () => {
    expect(keysOf(normaliseComposition({ delivery: ["push", "pull-request"] }))).toEqual([
      "push",
      "pull-request",
    ]);
  });
});

// BP-731. Derived from the sequence, not stored: an agent composed to merge is marked as such
describe("mergesWithoutAPerson", () => {
  it("is true for an agent whose sequence contains a Merge step", () => {
    expect(
      mergesWithoutAPerson({ delivery: [{ key: "push" }, { key: "pull-request" }, { key: "merge" }] })
    ).toBe(true);
  });

  it("is false for one that stops at the pull request", () => {
    expect(mergesWithoutAPerson({ delivery: [{ key: "push" }, { key: "pull-request" }] })).toBe(false);
  });

  // Stored before entries existed, and in any bucket: it is the sequence that merges, not delivery
  it("reads the legacy bare-key shape too", () => {
    expect(mergesWithoutAPerson({ verification: ["merge"] } as StoredComposition)).toBe(true);
  });

  it("is false for an absent composition", () => {
    expect(mergesWithoutAPerson(undefined)).toBe(false);
  });
});

describe("a Plan step", () => {
  const broken = (over: StoredComposition) => brokenProblems(composition(over), lookup).map((p) => p.message);
  const delivery = ["push", "pull-request"];

  it("is fine as the first thing, with a step that writes after it", () => {
    expect(broken({ analysis: ["plan"], implementation: ["implement"], delivery })).toEqual([]);
  });

  it.each([
    ["a step", { analysis: ["analyse", "plan"], implementation: ["implement"] }],
    ["a gate", { analysis: ["diff-size", "plan"], implementation: ["implement"] }],
    ["the step that writes", { implementation: ["implement", "plan", "polish"] }],
    ["the only step that writes, which then needs no other", { implementation: ["implement", "plan"] }],
  ])("is broken behind %s", (_, over) => {
    expect(broken({ ...over, delivery })).toEqual([expect.stringMatching(/^Put the Plan step first\.$/)]);
  });

  it("is broken twice in one agent, whichever blocks they are", () => {
    expect(broken({ analysis: ["plan", "plan-again"], implementation: ["implement"], delivery })).toEqual([expect.stringMatching(/^Only one Plan step is allowed\.$/)]);
  });

  it("is broken with nothing after it to carry the plan out", () => {
    expect(broken({ analysis: ["plan", "analyse"] })).toEqual([expect.stringMatching(/^Add a step that carries out the plan/)]);
    expect(broken({ analysis: ["analyse", "plan"] })).toHaveLength(2);
  });
});
