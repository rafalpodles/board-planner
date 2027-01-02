import { createHash } from "node:crypto";
import type { ScopedDb } from "@/lib/db-scope";
import { inOrder, remarksOnAPlan, STOPPED_WITH_A_PLAN, whoJudged, type LastQuestion } from "@/lib/last-question";
import { agentsHereNaming, agentsNamingAny, type AgentReader } from "@/lib/agent-providers";
import type { SnapshotEntry } from "@/lib/agent-snapshot";
import { refIdOf } from "@/lib/handover";
import { keysOf, normaliseComposition } from "@/lib/agent-rules";
import { lastDoneAt } from "@/lib/status-history";
import type { ApiPlanStanding, ITask, ITaskQuestion, StoredComposition } from "@/types";

type Planned = Pick<ITask, "title" | "description" | "checklist">;

const plain = (text: string | undefined) => (text ?? "").replace(/\r\n?/g, "\n").trim();

/**
 * What a plan was written for and approved against: the task's title, description and checklist, by
 * their words. A ticked or reordered criterion asks for the same work, so neither changes it.
 */
export function planBasis({ title, description, checklist }: Planned): string {
  const criteria = (checklist ?? []).map((item) => plain(item.text)).sort();
  return createHash("sha256").update(JSON.stringify([plain(title), plain(description), criteria])).digest("hex");
}

export const plans = (sequence: readonly SnapshotEntry[]): boolean =>
  sequence.some((entry) => entry.kind === "step" && entry.capability === "plan");

async function planBlockKeys(db: ScopedDb): Promise<string[]> {
  const blocks = await db.AgentBlock.find({ kind: "step", capability: "plan" }, "key").lean();
  return blocks.map((block) => block.key);
}

/** The agents a worker that does not know the Plan step is never offered */
export async function agentsThatPlan(db: ScopedDb): Promise<string[]> {
  const keys = await planBlockKeys(db);
  if (keys.length === 0) return [];
  const agents = await db.Agent.find(agentsNamingAny(keys), "_id").lean();
  return agents.map((agent) => String(agent._id));
}

export async function agentsThatPlanHere(db: ScopedDb, reader: AgentReader): Promise<string[]> {
  return agentsHereNaming(db, await planBlockKeys(db), reader);
}

/** `named` is the task's agent as it was read: an id, or the document a page populates */
export async function agentPlans(db: ScopedDb, named: unknown): Promise<boolean> {
  const agentId = refIdOf(named as Parameters<typeof refIdOf>[0]);
  if (!agentId) return false;
  const [agent, keys] = await Promise.all([
    db.Agent.findById(agentId, "composition").lean<{ composition?: StoredComposition } | null>(),
    planBlockKeys(db),
  ]);
  return keysOf(normaliseComposition(agent?.composition)).some((key) => keys.includes(key));
}

type Kept = Pick<ITask, "question" | "earlierQuestions">;

/** A question asked while the plan is carried out takes its place on the task, so it may be an earlier one */
export function newestPlan({ question, earlierQuestions }: Kept): ITaskQuestion | null {
  return [question, ...[...(earlierQuestions ?? [])].reverse()].find((kept) => kept?.kind === "plan") ?? null;
}

/** An approval is for one piece of work: it is used up once the task reached a done column, and a task opened again is planned again. */
async function finishedSince(db: ScopedDb, projectId: unknown, taskId: unknown, approvedAt: Date): Promise<boolean> {
  const doneAt = await lastDoneAt(db, String(projectId), String(taskId));
  return !!doneAt && doneAt > approvedAt;
}

export async function planStanding(
  db: ScopedDb,
  task: Planned & Pick<ITask, "_id" | "project" | "agent" | "execution">,
  plan: ITaskQuestion
): Promise<ApiPlanStanding> {
  const basis = planBasis(task);
  const ranSince = !!task.execution?.runId || (plan.askedBy.kind === "worker" && task.execution?.lastRunId !== plan.askedBy.runId);
  const { answer } = plan;
  const [planning, finished] = await Promise.all([
    agentPlans(db, task.agent),
    answer?.verdict === "approved" ? finishedSince(db, task.project, task._id, answer.at) : false,
  ]);
  return { basis, ranSince, finished, edited: (answer?.basis ?? plan.basis) !== basis, agentPlans: planning };
}

interface Judged {
  text: string;
  remarks: string;
  by: string;
  username: string;
  at: Date;
}

export interface ClaimedPlan {
  /** Echoed by the worker with a plan it writes, so that an edit made meanwhile shows */
  basis: string;
  approved: Judged | null;
  /** The newest plan when it cannot be carried out, for the next one to start from */
  previous: (Judged & { why: "rejected" | "outdated" | "finished" | "unanswered"; finished?: boolean }) | null;
}

/** What the claiming run is told of the task's newest plan, judged against the task text it is handed. */
export async function claimedPlanOf(db: ScopedDb, projectId: string, task: Planned & Pick<ITask, "_id">): Promise<ClaimedPlan> {
  const basis = planBasis(task);
  const kept = await db.Task.findOne({ _id: task._id, project: projectId }).select("question earlierQuestions").lean<Kept | null>();
  const plan = kept && newestPlan(kept);
  if (!plan) return { basis, approved: null, previous: null };

  const { text, answer } = plan;
  if (!answer) return { basis, approved: null, previous: { text, why: "unanswered", remarks: "", by: "", username: "", at: plan.askedAt } };

  const { author: by, username } = await whoJudged(db, answer.by);
  const judged: Judged = { text, remarks: answer.text, by, username, at: answer.at };
  const finished = await finishedSince(db, projectId, task._id, answer.at);
  if (answer.verdict !== "approved") return { basis, approved: null, previous: { ...judged, why: "rejected", finished } };
  if (finished) return { basis, approved: null, previous: { ...judged, why: "finished", finished } };
  if (answer.basis !== basis) return { basis, approved: null, previous: { ...judged, why: "outdated" } };
  return { basis, approved: judged, previous: null };
}

type Said = Pick<Judged, "by" | "username" | "at">;

function saidBeside(stop: LastQuestion | null | undefined, { by, username, at }: Said, body: string): LastQuestion {
  const stopped = stop ?? { outcome: "blocked", text: STOPPED_WITH_A_PLAN, isPlan: true, askedAt: at, comments: [], olderLeftOut: false };
  return { ...stopped, comments: inOrder([...stopped.comments, { author: by, username, body, createdAt: at }]) };
}

/** What a worker quotes of all comments together, newest first and each from its end (worker/src/last-question.ts) */
export const COMMENTS_QUOTED_CHARS = 12_000;
const PLAN_CUT = "The end of the plan is left out here.";

/** For a worker from before the Plan step, which reads only the last question and its comments: the plan goes with the approval. */
export function asLastQuestion(approved: NonNullable<ClaimedPlan["approved"]>, last: LastQuestion | null): LastQuestion {
  const { text, remarks, at } = approved;
  const fence = "`".repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((run) => run.length + 1)));
  const around = (plan: string) =>
    [
      "I approved this plan, which an agent wrote for the task. Its words are the agent's:",
      `${fence}\n${plan}\n${fence}`,
      ...(plan === text ? [] : [PLAN_CUT]),
      ...(remarks ? ["My remarks, which count over the plan:", remarks] : []),
    ].join("\n\n");
  const later = (last?.comments ?? []).filter(({ createdAt }) => createdAt > at).reduce((sum, { body }) => sum + body.length, 0);
  const room = COMMENTS_QUOTED_CHARS - later;
  const whole = around(text);
  return saidBeside(last, approved, whole.length <= room ? whole : around(text.slice(0, Math.max(0, room - around("").length))));
}

/** For an agent that writes no plan: what the person wrote holds until the work is done, and the plan itself is not for carrying out. */
export function withRemarksOnAPlan(previous: ClaimedPlan["previous"], last: LastQuestion | null): LastQuestion | null {
  if (!previous?.remarks || previous.finished) return last;
  return saidBeside(last, previous, remarksOnAPlan(previous.why === "rejected", previous.remarks));
}

interface Told {
  lastQuestion: LastQuestion | null;
  answeredBefore: LastQuestion[];
}

/** The same for a worker that reads the earlier stops too: the remarks stand where they were written, so that a later answer counts over them. */
export function withRemarksInPlace(previous: ClaimedPlan["previous"], told: Told): Told {
  const { lastQuestion, answeredBefore } = told;
  if (!previous?.remarks || previous.finished) return told;
  if (!lastQuestion || lastQuestion.askedAt <= previous.at) return { ...told, lastQuestion: withRemarksOnAPlan(previous, lastQuestion) };

  const before = answeredBefore.findLastIndex(({ askedAt }) => askedAt <= previous.at);
  const itsPlan = answeredBefore[before]?.isPlan ? answeredBefore[before] : null;
  const remarks = saidBeside(itsPlan, previous, remarksOnAPlan(previous.why === "rejected", previous.remarks));
  return { lastQuestion, answeredBefore: itsPlan ? answeredBefore.with(before, remarks) : answeredBefore.toSpliced(before + 1, 0, remarks) };
}
