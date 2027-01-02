import type { ScopedDb } from "@/lib/db-scope";
import { editorCommentsSince, editorsAmong, namesOf, type EditorComment, type EditorComments } from "@/lib/editor-comments";
import { lastDoneAt } from "@/lib/status-history";
import { lastAcceptedDelivery } from "@/lib/task-decisions";
import { answerAsText, questionAsText } from "@/lib/task-question-record";
import type { ITaskQuestion } from "@/types";

export interface LastQuestion extends EditorComments {
  outcome: "blocked" | "refused";
  text: string;
  askedAt: Date;
  /** The stop was a plan to approve, which a reviewer is not told of */
  isPlan?: boolean;
  /** The question was answered on the task by somebody who may not edit it any more */
  answerNoLongerCounts?: boolean;
  /** The run that stopped, which is how a machine knows the work it kept (BP-1268) */
  runId?: string;
  workKept?: boolean;
}

const QUESTIONS = ["blocked", "refused"] as const;
const SETTLED = ["delivered", "merged"] as const;
const RUNS_READ = 50;

interface Stop extends Pick<LastQuestion, "outcome" | "text" | "askedAt" | "isPlan" | "runId" | "workKept"> {
  /** The answer given on the question itself, where the stop was one */
  answer?: NonNullable<ITaskQuestion["answer"]>;
  /** Kept apart from `answer`: a plan's verdict travels with the plan (claimedPlanOf) */
  verdict?: NonNullable<ITaskQuestion["answer"]>;
}

interface Ended {
  runId?: string;
  /** This server's clock, never finishedAt, which is the machine's and may be wrong */
  at: Date;
  /** Null where the run delivered, which settles what was asked before */
  stop: Omit<Stop, "askedAt" | "runId"> | null;
}

export const STOPPED_WITH_A_PLAN = "An agent wrote a plan for this task and stopped for a person to read it.";

/** What a person wrote when they judged a plan, in words that stand without the plan */
export const remarksOnAPlan = (rejected: boolean, remarks: string): string =>
  `${rejected ? "I rejected the plan an agent wrote for this task:" : "I wrote this about an earlier plan for this task, which no longer counts:"}\n\n${remarks}`;

const workKeptBy = ({ askedBy }: ITaskQuestion): boolean => askedBy.workKept === true;

function stopOf(question: ITaskQuestion): Ended["stop"] {
  const { kind, answer } = question;
  if (kind === "plan") return { outcome: "blocked", text: STOPPED_WITH_A_PLAN, isPlan: true, workKept: false, ...(answer ? { verdict: answer } : {}) };
  return answer ? { outcome: "blocked", text: questionAsText(question), workKept: workKeptBy(question), answer } : null;
}

/** The task's questions among its runs, each in the place of the run that asked it. */
function withQuestions(runs: Ended[], questions: ITaskQuestion[]): Ended[] {
  const ended = [...runs];
  for (const question of questions) {
    const stop = stopOf(question);
    const own = ended.findIndex(({ runId }) => runId === question.askedBy.runId);
    // Answered in comments, so the run's own record says what it stopped with
    if (!stop && ended[own]?.stop) ended[own] = { ...ended[own], stop: { ...ended[own].stop, workKept: workKeptBy(question) } };
    if (!stop) continue;
    // The run's own record may never have arrived
    const recordedBefore = ended.findLastIndex(({ at }) => at < question.askedAt);
    const after = Math.max(own, recordedBefore);
    ended.splice(after + 1, 0, { runId: question.askedBy.runId, at: question.askedAt, stop });
    if (own >= 0) ended.splice(own, 1);
  }
  return ended;
}

/** An older worker's record has only the time it arrived, and its run ended before what followed it. */
function noneLaterThanTheNext(ended: Ended[]): Ended[] {
  return ended.reduceRight<Ended[]>((later, { at, ...rest }) => [{ ...rest, at: later[0] && later[0].at < at ? later[0].at : at }, ...later], []);
}

export interface Stops {
  /** Oldest first */
  stops: Stop[];
  /** When the task was last done: of the answers before the newest stop, only later ones still count */
  doneAt: Date | null;
}

/** All that stopped this task for a person since its work was last delivered. Only a worker's own records count. */
export async function stopsSinceDelivery(db: ScopedDb, projectId: string, taskId: string): Promise<Stops> {
  const [newestFirst, task] = await Promise.all([
    db.AgentRun.find(
      { task: taskId, worker: { $ne: null }, outcome: { $in: [...QUESTIONS, ...SETTLED] } },
      "outcome detail runId endedAt createdAt"
    )
      .sort({ createdAt: -1, _id: -1 })
      .limit(RUNS_READ)
      .lean(),
    db.Task.findOne({ _id: taskId, project: projectId })
      .select("question earlierQuestions decision.state decision.decidedAt decision.deliveredAt")
      .lean(),
  ]);

  const runs = [...newestFirst].reverse().map((run): Ended => {
    const outcome = QUESTIONS.find((question) => question === run.outcome);
    return { runId: run.runId, at: run.endedAt ?? run.createdAt, stop: outcome ? { outcome, text: run.detail, workKept: false } : null };
  }).sort((a, b) => Number(a.at) - Number(b.at));
  // What an agent session asked is no stop of a run
  const asked = [...(task?.earlierQuestions ?? []), ...(task?.question ? [task.question] : [])].filter(({ askedBy }) => askedBy.kind === "worker");
  const ended = noneLaterThanTheNext(withQuestions(runs, asked));

  const deliveredAt = lastAcceptedDelivery(task?.decision);
  const settled = ended.findLastIndex(({ stop, at }) => !stop || (deliveredAt && at < deliveredAt));
  const stops = ended.slice(settled + 1).flatMap(({ runId = "", stop, at }) => (stop ? { ...stop, runId, askedAt: at } : []));
  return { stops, doneAt: stops.length > 1 ? await lastDoneAt(db, projectId, taskId) : null };
}

const laterOf = (one: Date, other: Date | null) => (other && other > one ? other : one);

/** Since when what people write on this task answers a stop that still counts. */
export function answersSince({ stops, doneAt }: Stops): Date | null {
  const last = stops.at(-1);
  if (!last) return null;
  const since = laterOf(stops[0].askedAt, doneAt);
  return since < last.askedAt ? since : last.askedAt;
}

type OfTask = { projectId: string; taskId: string };

/**
 * What last stopped this task for a person and what they answered, on the question itself or in comments,
 * looking past runs that ended any other way. Null once the work was delivered.
 */
export async function lastQuestionOf(db: ScopedDb, task: OfTask, { stops }: Stops): Promise<LastQuestion | null> {
  const last = stops.at(-1);
  if (!last) return null;
  const { answer, verdict: _verdict, ...asked } = last;
  const [{ comments, olderLeftOut }, given] = await Promise.all([
    editorCommentsSince(db, { ...task, since: asked.askedAt }),
    answer ? answerAsComment(db, task, answer) : null,
  ]);
  // The plan and its verdict travel on their own (claimedPlanOf), so only what people wrote beside them is left to say
  if (asked.isPlan && comments.length === 0) return null;
  return {
    ...asked,
    comments: given ? inOrder([...comments, given]) : comments,
    olderLeftOut,
    ...(answer && !given ? { answerNoLongerCounts: true } : {}),
  };
}

/**
 * The verdicts on a plan whose remarks are still told beside the newest plan's, which go with it (claimedPlanOf).
 * An approval settles what was said of the plans before it.
 */
export function remarksStillTold({ stops, doneAt }: Stops): NonNullable<ITaskQuestion["answer"]>[] {
  const newestPlan = stops.findLastIndex(({ isPlan }) => isPlan);
  const newestApproval = stops.findLastIndex(({ verdict }) => verdict?.verdict === "approved");
  return stops.flatMap(({ verdict }, index) =>
    verdict?.text && index !== newestPlan && index >= newestApproval && (!doneAt || verdict.at > doneAt) ? [verdict] : []
  );
}

/**
 * The stops before the newest one that somebody answered, each with what people wrote before the next, oldest first.
 * A run that followed an answer and was refused leaves the answer standing.
 */
export async function answeredBeforeOf(db: ScopedDb, task: OfTask, { stops, doneAt }: Stops): Promise<LastQuestion[]> {
  const earlier = stops.slice(0, -1);
  if (earlier.length === 0) return [];

  const { comments, olderLeftOut } = await editorCommentsSince(db, {
    ...task,
    since: laterOf(earlier[0].askedAt, doneAt),
    until: stops[stops.length - 1].askedAt,
  });
  const remarks = remarksStillTold({ stops, doneAt });
  const stopAnsweredBy = ({ createdAt }: EditorComment) => earlier.findLastIndex(({ askedAt }) => askedAt < createdAt);

  const told = await Promise.all(
    earlier.map(async ({ answer, verdict, runId: _runId, workKept: _workKept, ...asked }, index) => {
      const said = answer ?? (verdict && remarks.includes(verdict) ? { ...verdict, text: remarksOnAPlan(verdict.verdict === "rejected", verdict.text) } : null);
      const given = said && (!doneAt || said.at > doneAt) ? await answerAsComment(db, task, said) : null;
      const written = comments.filter((comment) => stopAnsweredBy(comment) === index);
      return { ...asked, comments: inOrder(given ? [...written, given] : written), olderLeftOut: false };
    })
  );
  const answered = told.filter((stop) => stop.comments.length > 0);
  return answered.map((stop, index) => (index === 0 ? { ...stop, olderLeftOut } : stop));
}

export const inOrder = (comments: EditorComment[]) => [...comments].sort((a, b) => Number(a.createdAt) - Number(b.createdAt));

/** The name on a verdict, which stands whatever became of the account */
export async function whoJudged(db: ScopedDb, by: unknown): Promise<Pick<EditorComment, "author" | "username">> {
  return namesOf((await db.User.findById(by).select("username fullName").lean()) ?? { username: "deleted-account" });
}

/** An answer counts as its writer's comments do. What was said with a verdict on a plan counts as long as the verdict. */
async function answerAsComment(db: ScopedDb, task: OfTask, answer: NonNullable<ITaskQuestion["answer"]>): Promise<EditorComment | null> {
  const by = String(answer.by);
  const said = { body: answerAsText(answer), createdAt: answer.at };
  if (answer.verdict) return { ...(await whoJudged(db, by)), ...said };
  const editor = (await editorsAmong(db, { ...task, people: [by] })).get(by);
  return editor ? { ...namesOf(editor), ...said } : null;
}
