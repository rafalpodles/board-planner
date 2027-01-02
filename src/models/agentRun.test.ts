import { describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { AgentRun } from "./agentRun";

const url = "https://github.com/acme/web/pull/7";
const commit = "a".repeat(40);

const built = (pullRequests: unknown) =>
  new AgentRun({
    organisation: new Types.ObjectId(),
    project: new Types.ObjectId(),
    task: new Types.ObjectId(),
    taskKey: "BP-1",
    outcome: "delivered",
    startedAt: new Date(),
    finishedAt: new Date(),
    pullRequests,
  });

describe("the checks stored on a run record", () => {
  it("keeps none having run apart from nobody having said", () => {
    const stored = built([{ url, commit, checks: [] }, { url, commit }]).toObject().pullRequests;

    expect(stored).toEqual([{ url, commit, checks: [] }, { url, commit }]);
    expect(stored?.[1].checks).toBeUndefined();
  });

  it("refuses a result outside the set", async () => {
    const run = (result: string) => built([{ url, commit, checks: [{ name: "build", result }] }]);

    await expect(run("refused").validate()).resolves.toBeUndefined();
    await expect(run("skipped").validate()).rejects.toThrow(/`skipped` is not a valid enum value/);
  });
});
