import { describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { AgentRun } from "./agentRun";

const url = "https://github.com/acme/web/pull/7";
const commit = "a".repeat(40);

const built = (pullRequests: unknown, pushedCommits?: unknown) =>
  new AgentRun({
    organisation: new Types.ObjectId(),
    project: new Types.ObjectId(),
    task: new Types.ObjectId(),
    taskKey: "BP-1",
    outcome: "delivered",
    startedAt: new Date(),
    finishedAt: new Date(),
    pullRequests,
    pushedCommits,
  });

describe("the checks stored on a run record", () => {
  it("keeps none having run apart from nobody having said", () => {
    const stored = built([{ url, commit, checks: [] }, { url, commit }]).toObject().pullRequests;

    expect(stored).toEqual([{ url, commit, checks: [] }, { url, commit }]);
    expect(stored?.[1].checks).toBeUndefined();
  });

  it("keeps a pushed commit beside the pull requests, and its absence", () => {
    const pushed = [{ commit, repository: "https://github.com/acme/web", checks: [{ name: "review", result: "refused" }] }, { commit }];

    expect(built([], pushed).toObject()).toMatchObject({ pullRequests: [], pushedCommits: pushed });
    expect(built([]).toObject().pushedCommits).toBeUndefined();
  });

  it("refuses a result outside the set", async () => {
    const run = (result: string) => built([{ url, commit, checks: [{ name: "build", result }] }]);

    await expect(run("refused").validate()).resolves.toBeUndefined();
    await expect(run("skipped").validate()).rejects.toThrow(/`skipped` is not a valid enum value/);
  });
});

it("keeps what the run went without, and its absence", () => {
  const without = { skillsUnsupported: true, skillsLeftOut: ["beta"], rulesUnsupported: true, rulesLeftOut: 2 };
  expect(new AgentRun(without).toObject()).toMatchObject(without);
  const silent = built([]).toObject();
  expect([silent.skillsUnsupported, silent.skillsLeftOut]).toEqual([undefined, undefined]);
});
