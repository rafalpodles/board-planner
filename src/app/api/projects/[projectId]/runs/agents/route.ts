import { NextResponse } from "next/server";
import { Types } from "mongoose";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import {
  agentPerformance,
  daysOrRefusal,
  type AgentPerformanceReport,
  type FinishedRun,
  type LinkedPullRequest,
} from "@/lib/agent-performance";

const DAY_MS = 86_400_000;

// Only an older worker's record needs its free text read: for the address it delivered, or for the merge it failed at
const DETAIL_SAYS_WHAT_NO_FIELD_DOES = {
  $or: [
    { $and: [{ $eq: ["$outcome", "delivered"] }, { $eq: [{ $ifNull: ["$pullRequests", null] }, null] }] },
    { $and: [{ $eq: ["$outcome", "failed"] }, { $eq: [{ $ifNull: ["$stoppedAtMerge", null] }, null] }] },
  ],
};

type StoredRun = Omit<FinishedRun, "task" | "agent"> & { task: Types.ObjectId; agent?: Types.ObjectId | null };

export const GET = withProjectPermission("project.read", async (request, { params, db }) => {
  const { projectId } = await params;
  const asked = daysOrRefusal(new URL(request.url).searchParams.get("days"));
  if ("error" in asked) return NextResponse.json({ error: asked.error }, { status: 400 });

  await connectDB();
  const to = new Date();
  const from = new Date(to.getTime() - asked.days * DAY_MS);

  const stored = await db.AgentRun.aggregate<StoredRun>([
    { $match: { project: new Types.ObjectId(projectId), finishedAt: { $gte: from } } },
    {
      $project: {
        _id: 0,
        task: 1,
        agent: 1,
        agentName: 1,
        outcome: 1,
        refusedBy: 1,
        startedAt: 1,
        finishedAt: 1,
        costUsd: 1,
        costReported: 1,
        "pullRequests.url": 1,
        "pullRequests.commit": 1,
        stoppedAtMerge: 1,
        detail: { $cond: [DETAIL_SAYS_WHAT_NO_FIELD_DOES, "$detail", ""] },
      },
    },
  ]);
  const runs: FinishedRun[] = stored.map((run) => ({
    ...run,
    task: String(run.task),
    agent: run.agent ? String(run.agent) : null,
    agentName: run.agentName ?? "",
    refusedBy: run.refusedBy ?? "",
    detail: run.detail ?? "",
    costUsd: run.costUsd ?? 0,
  }));

  const distinct = (ids: (string | null)[]) => [...new Set(ids.filter((id) => id !== null))];
  const [tasks, agents] = await Promise.all([
    db.Task.find(
      { project: projectId, _id: { $in: distinct(runs.map((run) => run.task)) }, "linkedPRs.0": { $exists: true } },
      "linkedPRs.url linkedPRs.state linkedPRs.headSha linkedPRs.mergedAt"
    ).lean(),
    db.Agent.find({ _id: { $in: distinct(runs.map((run) => run.agent)) } }, "name scope").lean(),
  ]);

  const report: AgentPerformanceReport = {
    period: { days: asked.days, from: from.toISOString(), to: to.toISOString() },
    agents: agentPerformance(
      runs,
      new Map(tasks.map((task) => [String(task._id), (task.linkedPRs ?? []) as LinkedPullRequest[]])),
      new Map(agents.map((agent) => [String(agent._id), agent.scope === "user" ? null : agent.name]))
    ),
  };
  return NextResponse.json(report);
});
