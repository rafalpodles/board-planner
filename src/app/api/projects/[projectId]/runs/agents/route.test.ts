import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PipelineStage } from "mongoose";

const aggregate = vi.fn();
const findTasks = vi.fn();
const findAgents = vi.fn();
const asked: string[] = [];

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/middleware", () => ({
  withProjectPermission: (permission: string, handler: (req: Request, ctx: unknown) => Promise<Response>) => {
    asked.push(permission);
    return (req: Request, ctx: object) =>
      handler(req, { ...ctx, db: { AgentRun: { aggregate }, Task: { find: findTasks }, Agent: { find: findAgents } } });
  },
}));

const { GET } = await import("./route");

const PROJECT = "6aa5093477594ac4be8677e6";
const get = (query = "") =>
  GET(new Request(`https://app.example.com/api/projects/x/runs/agents${query}`), { params: Promise.resolve({ projectId: PROJECT }) });

beforeEach(() => {
  vi.clearAllMocks();
  aggregate.mockResolvedValue([]);
  findTasks.mockReturnValue({ lean: async () => [] });
  findAgents.mockReturnValue({ lean: async () => [] });
});

describe("GET .../runs/agents", () => {
  it("is for everyone who can read the board, since it carries no run's detail", async () => {
    expect(asked).toEqual(["project.read"]);
    aggregate.mockResolvedValue([
      { task: "t1", agent: "a1", agentName: "Ship it", outcome: "failed", detail: "src/secret.ts", startedAt: new Date(0), finishedAt: new Date(60_000) },
    ]);

    const body = await (await get()).text();

    expect(JSON.parse(body).agents).toMatchObject([{ runs: 1, costUsd: null }]);
    expect(body).not.toContain("secret");
  });

  it("reads every run of the period, with no limit on how many", async () => {
    const body = await (await get("?days=90")).json();

    const pipeline = aggregate.mock.calls[0][0] as PipelineStage[];
    expect(pipeline.flatMap((stage) => Object.keys(stage))).toEqual(["$match", "$project"]);
    const match = (pipeline[0] as PipelineStage.Match).$match;
    expect(String(match.project)).toBe(PROJECT);
    expect(Date.parse(body.period.to) - Date.parse(body.period.from)).toBe(90 * 86_400_000);
    expect((match.finishedAt as { $gte: Date }).$gte.toISOString()).toBe(body.period.from);
  });

  // BP-1257
  it("never reads what a run pushed without a pull request, which is no delivery", async () => {
    await get();

    const { $project } = (aggregate.mock.calls[0][0] as PipelineStage[])[1] as PipelineStage.Project;
    expect(Object.keys($project)).toContain("pullRequests.commit");
    expect(JSON.stringify($project)).not.toContain("pushedCommits");
  });

  it("refuses a period it cannot count", async () => {
    const res = await get("?days=9000");

    expect(res.status).toBe(400);
    expect(aggregate).not.toHaveBeenCalled();
  });

  it("joins the runs to the pull requests of their tasks and to the agents' names now", async () => {
    const url = "https://github.com/acme/web/pull/7";
    aggregate.mockResolvedValue([
      { task: "t1", agent: "a1", agentName: "Old", outcome: "delivered", refusedBy: "", startedAt: new Date(0), finishedAt: new Date(60_000), costUsd: 1, costReported: true, pullRequests: [{ url, commit: "abc" }] },
      { task: "t1", agent: "a2", agentName: "Recorded", outcome: "blocked", refusedBy: "", startedAt: new Date(0), finishedAt: new Date(1), costUsd: 1, costReported: true },
    ]);
    findTasks.mockReturnValue({ lean: async () => [{ _id: "t1", linkedPRs: [{ url, state: "merged", headSha: "abc", mergedAt: new Date(90_000) }] }] });
    findAgents.mockReturnValue({ lean: async () => [{ _id: "a1", name: "New", scope: "project" }, { _id: "a2", name: "Renamed in private", scope: "user" }] });

    const { agents } = await (await get()).json();

    expect(agents).toMatchObject([
      { name: "New", merged: { asDelivered: 1 } },
      { name: "Recorded", questions: 1 },
    ]);
  });
});
