import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { costLabel, endState, endedBadly, mergeWasRefused, repairsLabel, skillsLabel } from "./run-outcome";
import { AGENT_RUN_OUTCOMES, AgentRunOutcome } from "@/types";

const ended = (outcome: AgentRunOutcome, refusedBy = "") => ({ outcome, refusedBy });

describe("how a finished run reads", () => {
  // Both views read this one definition, so a missing label is a blank cell on the fleet history
  // and on the project's recent runs at once.
  it("has a sentence for every outcome the server records", () => {
    for (const outcome of AGENT_RUN_OUTCOMES) {
      expect(endState(ended(outcome)), outcome).toBeTruthy();
    }
  });

  /**
   * BP-609. A machine fault and a usage-limit release are the same board action — the task goes
   * back to the queue, attempt refunded — and the outcome is the only thing that separates them.
   * Read as "Released", an operator is never told which of their machines has stopped working.
   */
  it("says a machine fault apart from a release, and colours it as a bad end", () => {
    expect(endState(ended("machineFault"))).toBe("Machine fault");
    expect(endState(ended("released"))).toBe("Released");
    expect(endedBadly(ended("machineFault"))).toBe(true);
    expect(endedBadly(ended("released"))).toBe(false);
  });

  // BP-1278
  it("names a run a person stopped for what it was, which is no failure", () => {
    expect(endState(ended("stopped"))).toBe("Stopped by a person");
    expect(endState(ended("stopped"), "project")).toBe("Stopped by a person");
    expect(endedBadly(ended("stopped"))).toBe(false);
  });

  // The gate's key still wins over the outcome's label, for the outcome that has one
  it("names the block that refused when there was one", () => {
    expect(endState(ended("refused", "size-strict"))).toBe("Refused: size-strict");
    expect(endState(ended("refused", "size-strict"), "project")).toBe("Refused: size-strict");
  });

  /**
   * BP-614. The project's recent runs has no Machine column and nothing to fill one with, so a
   * label naming a machine names a thing that screen withholds. The fleet's does have one.
   */
  it("tells a project reader what happened to the task, not to a machine it cannot name", () => {
    expect(endState(ended("machineFault"), "project")).toBe("Didn't finish");
    expect(endState(ended("machineFault"), "fleet")).toBe("Machine fault");
  });

  it("still colours it as a bad end for both readers", () => {
    expect(endedBadly(ended("machineFault"))).toBe(true);
  });

  it("says every other outcome the same way to both", () => {
    for (const outcome of AGENT_RUN_OUTCOMES.filter((o) => o !== "machineFault")) {
      expect(endState(ended(outcome), "project"), outcome).toBe(endState(ended(outcome), "fleet"));
    }
  });

  it("has a sentence for every outcome on the project's view too", () => {
    for (const outcome of AGENT_RUN_OUTCOMES) {
      expect(endState(ended(outcome), "project"), outcome).toBeTruthy();
    }
  });
});

describe("a run that stopped only at its merge", () => {
  const failed = (detail: string, stoppedAtMerge?: boolean) => ({ outcome: "failed" as const, detail, stoppedAtMerge });

  it.each([
    "Error: gh pr merge failed (exit 1): not mergeable",
    "Error: gh pr merge timed out after 120000ms",
    "web: Error: gh pr merge failed (exit 1): not mergeable",
    "Error: refusing to merge https://x/pull/7: no pushed commit was named",
  ])("is told from what an older worker wrote: %s", (detail) => {
    expect(mergeWasRefused(failed(detail))).toBe(true);
  });

  it("is told by a newer worker, whatever the detail says", () => {
    expect(mergeWasRefused(failed("anything", true))).toBe(true);
    expect(mergeWasRefused(failed("Error: gh pr merge failed (exit 1)", false))).toBe(false);
  });

  it("is not guessed from a pull request alone", () => {
    const run = { ...failed("web: Error: gh pr create failed (exit 1)"), pullRequests: [{ url: "https://x/pull/3", commit: "" }] };
    expect(mergeWasRefused(run)).toBe(false);
  });

  it("is not any other failure, nor one that only mentions a merge", () => {
    expect(mergeWasRefused(failed("Error: gh pr create failed (exit 1)"))).toBe(false);
    expect(mergeWasRefused(failed("build failed\nError: gh pr merge failed"))).toBe(false);
    expect(mergeWasRefused({ outcome: "requeued", detail: "Error: gh pr merge failed" })).toBe(false);
  });

  it("matches the words the worker still writes", () => {
    const delivery = readFileSync(join(process.cwd(), "worker/src/delivery.ts"), "utf8");
    expect(delivery).toContain('"gh pr merge"');
    expect(delivery).toContain("`refusing to merge ");
    expect(delivery).toContain("`${label} failed (exit");
    expect(delivery).toContain("`${label} timed out after");
  });

  it("reads as an open pull request and not as a failure", () => {
    const run = { ...ended("failed"), mergeRefused: true };
    expect(endState(run, "project")).toBe("Pull request open, not merged");
    expect(endedBadly(run)).toBe(false);
  });
});

it("never says a cost nobody reported was zero", () => {
  expect(costLabel({ costUsd: null, costComplete: false })).toBe("Not reported");
  expect(costLabel({ costUsd: 0.001, costComplete: true })).toBe("$0.01");
  expect(costLabel({ costUsd: 1.2, costComplete: false })).toBe("$1.20+");
});

it("says how often a run repaired its change, and what part of the cost that was", () => {
  expect(repairsLabel({})).toBeNull();
  expect(repairsLabel({ repairs: 0, repairCostUsd: null })).toBeNull();
  expect(repairsLabel({ repairs: 1, repairCostUsd: 0.4, costComplete: true })).toBe("1 repair, $0.40 of the cost");
  expect(repairsLabel({ repairs: 2, repairCostUsd: 0.4, costComplete: false })).toBe("2 repairs, $0.40+ of the cost");
  expect(repairsLabel({ repairs: 2, repairCostUsd: null })).toBe("2 repairs");
});

describe("the skills of a run", () => {
  it("are named with version and source, or said to be out of the machine's reach, or not mentioned", () => {
    const from = (kind: "manual" | "github" | "repository") => ({ kind, address: "", commit: "" });
    expect(
      skillsLabel({
        skills: [
          { name: "notes", source: from("manual"), revision: 2 },
          { name: "review", source: from("github"), revision: 7 },
          { name: "review", source: from("repository") },
        ],
      })
    ).toBe("Skills: notes v2, review v7 from GitHub, review from the repository");
    expect(skillsLabel({ skillsUnsupported: true })).toBe("Without the agent's skills: this machine is too old for them.");
    expect([skillsLabel({}), skillsLabel({ skills: [] })]).toEqual(["", ""]);
  });

  it("name the repository they are from only where a run had them from several", () => {
    const from = (address: string) => ({ name: "deploy", source: { kind: "repository", address, commit: "c" } }) as const;
    const [api, web] = ["git@github.com:acme/api.git", "https://github.com/acme/web"].map(from);

    expect(skillsLabel({ skills: [api, web] })).toBe("Skills: deploy from acme/api, deploy from acme/web");
    expect(skillsLabel({ skills: [api, { ...api, name: "test" }] })).toBe("Skills: deploy from the repository, test from the repository");
    expect(skillsLabel({ skills: [api, from("")] })).toBe("Skills: deploy from acme/api, deploy from the repository");
  });

  it("name what was left out, also when nothing else is left", () => {
    expect(skillsLabel({ skills: [], skillsLeftOut: ["beta"] })).toBe("Left out: beta");
    const notes = { name: "notes", source: { kind: "manual", address: "", commit: "" }, revision: 2 } as const;
    expect(skillsLabel({ rulesLeftOut: 1 })).toBe("Left out: 1 board rule");
    expect(skillsLabel({ skillsLeftOut: ["beta"], rulesLeftOut: 2 })).toBe("Left out: beta, 2 board rules");
    expect(skillsLabel({ rulesUnsupported: true })).toBe("Without the board's rules: this machine is too old for them.");
    expect(skillsLabel({ skillsUnsupported: true, rulesUnsupported: true })).toBe("Without the agent's skills and the board's rules: this machine is too old for them.");
    expect(skillsLabel({ skills: [notes], skillsLeftOut: ["beta", "gamma"] })).toBe("Skills: notes v2. Left out: beta, gamma");
  });
});
