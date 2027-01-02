import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withProjectAccessOrWorker } from "@/lib/middleware";
import { check } from "@/lib/grants";
import { toApiRun } from "@/lib/agent-service";
import { runEndedAt } from "@/lib/run-end";
import { projectRepositories } from "@/lib/repositories";
import { Types } from "mongoose";
import { AGENT_RUN_OUTCOMES, AgentRunOutcome, DeliveredPullRequest, IAgentRun, PullRequestGone, PushedCommit, RUN_CHECK_RESULTS, RUN_SKILL_SOURCES, RunCheck, RunSkill, SentTaskContext } from "@/types";

const MAX_DETAIL = 2000;
// A key and an agent's name, both of which a member can post directly. Far past anything the
// worker sends, and short enough that a record cannot be made a sink.
const MAX_NAME = 200;

const MAX_URL = 500;
const MAX_PULL_REQUESTS = 50;
const COMMIT = /^[0-9a-f]{40,64}$/i;
// Over everything one record names
const MAX_CHECKS = 200;
// As many as a worker hands to one run, the repository's own among them
const MAX_SKILLS = 50;
const CHECK_NAME = /^[\w.-]{1,100}$/;

// All of them or none: with one left out, what remains could read as everything having passed
function checksIn(value: unknown): RunCheck[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const checks = value.flatMap((entry) => {
    const { name, result: said } = (entry ?? {}) as Record<string, unknown>;
    const result = RUN_CHECK_RESULTS.find((known) => known === said);
    return result && typeof name === "string" && CHECK_NAME.test(name) ? [{ name, result }] : [];
  });
  return checks.length === value.length ? checks : undefined;
}

// An empty list says there were none, which a list with nothing readable in it does not
const orNotReported = <T>(kept: T[], sent: unknown[]) => (kept.length === 0 && sent.length > 0 ? undefined : kept);

function pullRequestsIn(value: unknown): DeliveredPullRequest[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const pullRequests = value.slice(0, MAX_PULL_REQUESTS).flatMap((entry): DeliveredPullRequest[] => {
    const { url, commit, checks: sent } = (entry ?? {}) as Record<string, unknown>;
    if (typeof url !== "string" || url.length > MAX_URL || !/^https?:\/\//.test(url)) return [];
    if (typeof commit !== "string" || !COMMIT.test(commit)) return [{ url, commit: "" }];
    const checks = checksIn(sent);
    return [{ url, commit, ...(checks ? { checks } : {}) }];
  });
  return orNotReported(pullRequests, value);
}

function pushedCommitsIn(value: unknown, addressOf: Map<string, string>): PushedCommit[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const commits = value.slice(0, MAX_PULL_REQUESTS).flatMap((entry): PushedCommit[] => {
    const { commit, repositoryId, checks: sent } = (entry ?? {}) as Record<string, unknown>;
    if (typeof commit !== "string" || !COMMIT.test(commit)) return [];
    const repository = typeof repositoryId === "string" ? addressOf.get(repositoryId) : undefined;
    const checks = checksIn(sent);
    return [{ commit, ...(repository ? { repository } : {}), ...(checks ? { checks } : {}) }];
  });
  return orNotReported(commits, value);
}

const withoutChecks = <T extends { checks?: RunCheck[] }>({ checks: _checks, ...rest }: T) => rest;

// An entry that makes no sense is dropped and the record kept: the worker has nothing else to tell.
// The checks of the others go with it, since it may be the one a check refused
function reachedRemoteIn(body: Record<string, unknown>, addressOf: Map<string, string>) {
  const pullRequests = pullRequestsIn(body.pullRequests);
  const pushedCommits = pushedCommitsIn(body.pushedCommits, addressOf);
  const kept = [...(pullRequests ?? []), ...(pushedCommits ?? [])];
  const sent = [body.pullRequests, body.pushedCommits].reduce<number>((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0);
  const checks = kept.reduce((sum, entry) => sum + (entry.checks?.length ?? 0), 0);
  return kept.length < sent || checks > MAX_CHECKS
    ? { pullRequests: pullRequests?.map(withoutChecks), pushedCommits: pushedCommits?.map(withoutChecks) }
    : { pullRequests, pushedCommits };
}

const amountIn = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function taskContextIn(value: unknown): SentTaskContext | undefined {
  const { epic, links, fields, cut, characters } = (value ?? {}) as Record<string, unknown>;
  const counts = [links, fields, characters];
  if (typeof epic !== "boolean" || typeof cut !== "boolean") return undefined;
  if (!counts.every(isCount)) return undefined;
  return { epic, cut, links: links as number, fields: fields as number, characters: characters as number };
}

function skillsIn(value: unknown): RunSkill[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const skills = value.slice(0, MAX_SKILLS).flatMap((entry): RunSkill[] => {
    const { name, source, revision } = (entry ?? {}) as Record<string, unknown>;
    const from = (source ?? {}) as Record<string, unknown>;
    const kind = RUN_SKILL_SOURCES.find((known) => known === from.kind);
    if (!kind || typeof name !== "string" || !name.trim()) return [];
    const text = (field: unknown) => (typeof field === "string" ? field.slice(0, MAX_URL) : "");
    return [
      {
        name: name.slice(0, MAX_NAME),
        source: {
          kind,
          address: text(from.address),
          ...(text(from.ref) ? { ref: text(from.ref) } : {}),
          ...(text(from.path) ? { path: text(from.path) } : {}),
          commit: COMMIT.test(text(from.commit)) ? text(from.commit) : "",
        },
        ...(Number.isSafeInteger(revision) && (revision as number) > 0 ? { revision: revision as number } : {}),
      },
    ];
  });
  return orNotReported(skills, value);
}

function goneIn(value: unknown): PullRequestGone | undefined {
  const { url, state } = (value ?? {}) as Record<string, unknown>;
  if (typeof url !== "string" || url.length > MAX_URL || !/^https?:\/\//.test(url)) return undefined;
  return state === "merged" || state === "closed" ? { url, state } : undefined;
}

export const GET = withProjectAccessOrWorker("project.read", async (request, { params, user, workerId, db }) => {
  const { projectId } = await params;
  await connectDB();

  const url = new URL(request.url);
  // Number("") is 0 and Mongoose reads .limit(0) as no limit at all, so a blank parameter used to
  // return every run in the project.
  const asked = Number(url.searchParams.get("limit"));
  const limit = Number.isInteger(asked) && asked > 0 ? Math.min(asked, 100) : 20;

  const runs = await db.AgentRun.find({ project: projectId })
    .sort({ finishedAt: -1 })
    .limit(limit)
    .lean();

  const withDetail = !workerId && (await check(db, user, projectId, "worker.manage"));
  return NextResponse.json(runs.map((run) => toApiRun(run, { withDetail })));
});

export const POST = withProjectAccessOrWorker("run.manage", async (request, { params, user, workerId: caller, db }) => {
  const { projectId } = await params;
  await connectDB();

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.value;
  const outcome = AGENT_RUN_OUTCOMES.find((o) => o === body.outcome) as AgentRunOutcome | undefined;
  if (!outcome) return NextResponse.json({ error: "Unknown outcome" }, { status: 400 });
  if (typeof body.taskId !== "string" || typeof body.taskKey !== "string") {
    return NextResponse.json({ error: "taskId and taskKey are required" }, { status: 400 });
  }

  // The same cross-project reference BP-314 closed for sprints: a member of one board could
  // otherwise write history naming another board's task or agent.
  if (!Types.ObjectId.isValid(body.taskId)) {
    return NextResponse.json({ error: "taskId is not an id" }, { status: 400 });
  }
  const task = await db.Task.findOne({ _id: body.taskId, project: projectId }, "execution.withheld").lean();
  if (!task) {
    return NextResponse.json({ error: "That task is not on this project" }, { status: 400 });
  }

  let agentId: string | null = null;
  if (typeof body.agentId === "string" && Types.ObjectId.isValid(body.agentId)) {
    const agent = await db.Agent.findById(body.agentId, "scope project").lean();
    const usable = agent && (agent.scope !== "project" || String(agent.project) === String(projectId));
    if (usable) agentId = body.agentId;
  }

  // The machine's own clock, for people to read; what a claim is told goes by endedAt
  const now = new Date();
  const notAfterNow = (value: unknown) => {
    const date = new Date((value as string | number | undefined) ?? now);
    return Number.isNaN(date.valueOf()) || date > now ? now : date;
  };

  // The reason a gate gave carries build output and model prose, and this is a durable sink; it
  // gets the same length bound the board path already applies.
  const detail = typeof body.detail === "string" ? body.detail.slice(0, MAX_DETAIL) : "";

  // The caller the middleware verified, never `body.workerId`: that field is whatever the sender
  // typed, and on the person branch there is no machine behind it at all. A member of the board
  // could attribute a run to any machine on the instance, and `toFleetRun` carries the machine —
  // so a forged machineFault arrived on an instance admin's fleet screen as that machine's
  // (found in review). The worker still sends the field and it is still the same id; it is simply
  // not the source any more.
  const workerId = caller && Types.ObjectId.isValid(caller) ? caller : null;
  // A machine's only; a person's record carries none. Keyed with the machine too, so one machine
  // naming another's run cannot take the place of that machine's own record.
  const runId = workerId && typeof body.runId === "string" ? body.runId : undefined;
  const recorded = () =>
    db.AgentRun.findOne({ task: body.taskId, runId, worker: workerId }).lean<IAgentRun>();

  if (runId) {
    const existing = await recorded();
    if (existing) return NextResponse.json(toApiRun(existing), { status: 200 });
  }

  const addressOf = new Map<string, string>();
  if (Array.isArray(body.pushedCommits) && body.pushedCommits.length > 0) {
    const project = await db.Project.findById(projectId, "repositories").lean();
    for (const { id, url } of projectRepositories(project ?? {})) addressOf.set(id, url);
  }

  const withheld = runId ? task.execution?.withheld?.find((each) => each.runId === runId) : undefined;

  const gone = runId ? goneIn(body.pullRequestGone) : undefined;
  // A delivery or a settled pull request ends what a person asked for, so it counts only from the run the task was given to
  const held = workerId
    ? !!(await db.Task.exists({ _id: body.taskId, project: projectId, "execution.workerId": workerId, ...(runId ? { "execution.lastRunId": runId } : {}) }))
    : undefined;

  const record = {
    project: projectId,
    task: body.taskId,
    taskKey: body.taskKey.slice(0, MAX_NAME),
    worker: workerId,
    ...(runId ? { runId } : {}),
    agent: agentId,
    agentName: typeof body.agentName === "string" ? body.agentName.slice(0, MAX_NAME) : "",
    outcome,
    refusedBy: typeof body.refusedBy === "string" ? body.refusedBy.slice(0, MAX_DETAIL) : "",
    detail,
    startedAt: notAfterNow(body.startedAt),
    finishedAt: notAfterNow(body.finishedAt),
    endedAt: runId ? await runEndedAt(db, { projectId, taskId: body.taskId, runId, machine: user._id }, now, body) : undefined,
    costUsd: typeof body.costUsd === "number" && body.costUsd >= 0 ? body.costUsd : 0,
    costReported: typeof body.costReported === "boolean" ? body.costReported : undefined,
    ...reachedRemoteIn(body, addressOf),
    stoppedAtMerge: typeof body.stoppedAtMerge === "boolean" ? body.stoppedAtMerge : undefined,
    repairs: Number.isInteger(body.repairs) ? amountIn(body.repairs) : undefined,
    repairCostUsd: amountIn(body.repairCostUsd),
    taskContext: taskContextIn(body.taskContext),
    pictures: isCount(body.pictures) ? body.pictures : undefined,
    skills: skillsIn(body.skills),
    skillsUnsupported: withheld?.skillsUnsupported,
    skillsLeftOut: withheld?.skillsLeftOut,
    rulesUnsupported: withheld?.rulesUnsupported,
    rulesLeftOut: withheld?.rulesLeftOut,
    held,
    pullRequestGone: held ? gone : undefined,
  };

  try {
    const run = await db.AgentRun.create(record);
    return NextResponse.json(toApiRun(run.toObject()), { status: 201 });
  } catch (error) {
    const duplicate = (error as { code?: number }).code === 11000;
    const existing = duplicate && runId ? await recorded() : null;
    if (!existing) throw error;
    return NextResponse.json(toApiRun(existing), { status: 200 });
  }
}, { reach: "runRecord" });
