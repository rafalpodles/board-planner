import { describe, expect, it } from "vitest";
import { Types } from "mongoose";
import { AgentRun } from "./agentRun";

const built = (over: Record<string, unknown>) =>
  new AgentRun({ project: new Types.ObjectId(), task: new Types.ObjectId(), taskKey: "BP-1", outcome: "delivered", startedAt: new Date(), finishedAt: new Date(), ...over }).toObject();

describe("what a run was told around its task, on its record", () => {
  it("is stored as sent, zeros included, and absent when nobody said", () => {
    const taskContext = { epic: false, links: 0, fields: 0, cut: false, characters: 0 };

    expect(built({ taskContext }).taskContext).toEqual(taskContext);
    expect(built({}).taskContext).toBeUndefined();
    expect(built({ pictures: 2 }).pictures).toBe(2);
    expect(built({}).pictures).toBeUndefined();

    const checks = [{ name: "build", result: "passed" }];
    const kept = built({ taskContext, pullRequests: [{ url: "https://x/pull/7", commit: "c", checks }], pushedCommits: [{ commit: "d", checks }] });
    expect(kept).toMatchObject({ taskContext, pullRequests: [{ commit: "c", checks }], pushedCommits: [{ commit: "d", checks }] });
  });
});
