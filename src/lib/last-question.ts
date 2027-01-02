import type { ScopedDb } from "@/lib/db-scope";
import { editorCommentsSince, editorsAmong, namesOf, type EditorComment, type EditorComments } from "@/lib/editor-comments";
import { lastDoneAt } from "@/lib/status-history";
import { lastAcceptedDelivery } from "@/lib/task-decisions";
import { answerAsText, questionAsText } from "@/lib/task-question-record";
import type { ITaskQuestion, ITaskSentBack, PickedComment } from "@/types";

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
  /** Nobody asked: delivered work was sent back to be corrected, and the answer is what to change (BP-1269) */
  sentBack?: boolean;
}

const QUESTIONS = ["blocked", "refused"] as const;
const SETTLED = ["delivered", "merged"] as const;
const RUNS_READ = 50;

type Answered = NonNullable<ITaskQuestion["answer"]> & { picked?: PickedComment[] };

interface Stop extends Pick<LastQuestion, "outcome" | "text" | "askedAt" | "isPlan" | "runId" | "workKept" | "sentBack"> {
  /** The answer given on the question itself, where the stop was one */
  answer?: Answered;
  /** Kept apart from `answer`: a plan's verdict travels with the plan (claimedPlanOf) */
  verdict?: NonNullable<ITaskQuestion["answer"]>;
  /** Kept apart too, since a run is told which pull request on its own */
  record?: ITaskSentBack;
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

export const SENT_BACK = "The work on this task was delivered, and it was sent back to be corrected.";
export const SENT_BACK_BY_CI = "The work on this task was delivered, and CI failed on its pull request.";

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

/** Each in the place of the run it followed, or after all that had been recorded by then. */
function withSentBack(runs: Ended[], sent: ITaskSentBack[]): Ended[] {
  const ended = [...runs];
  let newest = -1;
  for (const record of sent) {
    const followed = record.afterRun ? ended.findLastIndex(({ runId }) => runId === record.afterRun) : -1;
    // Two with no run between them followed the same one
    newest = Math.max(newest, followed >= 0 ? followed : ended.findLastIndex(({ at }) => at < record.at)) + 1;
    const answer = { option: "", text: record.remarks, by: record.by, at: record.at, ...(record.comments?.length ? { picked: record.comments } : {}) };
    const said = record.round ? { text: SENT_BACK_BY_CI } : { text: SENT_BACK, answer };
    ended.splice(newest, 0, { at: record.at, stop: { outcome: "blocked", workKept: false, sentBack: true, ...said, record } });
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
  /** The pull requests that runs found merged or closed when they were to correct them */
  gone: { url: string; at: Date }[];
}

/** All that stopped this task for a person since its work was last delivered. Only a worker's own records count. */
export async function stopsSinceDelivery(db: ScopedDb, projectId: string, taskId: string): Promise<Stops> {
  const [newestFirst, task] = await Promise.all([
    db.AgentRun.find(
      {
        task: taskId,
        worker: { $ne: null },
        $or: [{ outcome: { $in: [...QUESTIONS, ...SETTLED] } }, { "pullRequestGone.url": { $exists: true } }],
      },
      "outcome detail runId endedAt createdAt held pullRequestGone"
    )
      .sort({ createdAt: -1, _id: -1 })
      .limit(RUNS_READ)
      .lean(),
    db.Task.findOne({ _id: taskId, project: projectId })
      .select("question earlierQuestions sentBack decision.state decision.decidedAt decision.deliveredAt")
      .lean(),
  ]);

  const gone = newestFirst.flatMap(({ pullRequestGone, createdAt }) => (pullRequestGone ? [{ url: pullRequestGone.url, at: createdAt }] : []));
  const ofStops = newestFirst.filter(({ outcome, held }) => QUESTIONS.some((known) => known === outcome) || (held !== false && SETTLED.some((known) => known === outcome)));
  const runs = ofStops.reverse().map((run): Ended => {
    const outcome = QUESTIONS.find((question) => question === run.outcome);
    return { runId: run.runId, at: run.endedAt ?? run.createdAt, stop: outcome ? { outcome, text: run.detail, workKept: false } : null };
  }).sort((a, b) => Number(a.at) - Number(b.at));
  // What an agent session asked is no stop of a run
  const questions = [...(task?.earlierQuestions ?? []), ...(task?.question ? [task.question] : [])].filter(({ askedBy }) => askedBy.kind === "worker");
  const ended = noneLaterThanTheNext(withSentBack(withQuestions(runs, questions), task?.sentBack ?? []));

  const deliveredAt = lastAcceptedDelivery(task?.decision);
  let from = 0;
  for (const [index, { runId, stop, at }] of ended.entries()) {
    // A worker that corrects names its run, so a delivery without one is never of a correction
    const counts = !stop && (runId || !ended.slice(from, index).some((earlier) => earlier.stop?.sentBack));
    // Nobody accepted a delivery that CI sent back, so what people asked for before it still holds
    const sentBackByCi = !!ended[index + 1]?.stop?.record?.round;
    if ((counts && !sentBackByCi) || (deliveredAt && at < deliveredAt)) from = index + 1;
  }
  const stops = ended.slice(from).flatMap(({ runId = "", stop, at }) => (stop ? { ...stop, runId, askedAt: at } : []));
  const sentBack = stops.some((stop) => stop.sentBack);
  const doneAt = stops.length > 1 || sentBack ? await lastDoneAt(db, projectId, taskId) : null;
  // Done since, the work was accepted after all
  const standing = stops.filter((stop) => !stop.sentBack || !doneAt || stop.askedAt > doneAt);
  return { stops: standing, doneAt: standing.length > 1 || sentBack ? doneAt : null, gone };
}

/** The send-back whose pull request the next run is to correct, or null where it would start from base. */
export function openSendBack({ stops, gone }: Stops): ({ id: string } & Pick<ITaskSentBack, "pullRequest" | "round">) | null {
  const record = stops.findLast(({ sentBack }) => sentBack)?.record;
  if (!record || gone.some(({ url, at }) => url === record.pullRequest && at > record.at)) return null;
  return { id: String(record._id), pullRequest: record.pullRequest, ...(record.round ? { round: record.round } : {}) };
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
  const { answer, verdict: _verdict, record: _record, ...asked } = last;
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
export function remarksStillTold({ stops, doneAt }: Pick<Stops, "stops" | "doneAt">): NonNullable<ITaskQuestion["answer"]>[] {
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
    earlier.map(async ({ answer, verdict, record: _record, runId: _runId, workKept: _workKept, ...asked }, index) => {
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
async function answerAsComment(db: ScopedDb, task: OfTask, answer: Answered): Promise<EditorComment | null> {
  const by = String(answer.by);
  const said = { body: answerAsText(answer), createdAt: answer.at, ...(answer.picked ? { picked: answer.picked } : {}) };
  if (answer.verdict) return { ...(await whoJudged(db, by)), ...said };
  const editor = (await editorsAmong(db, { ...task, people: [by] })).get(by);
  return editor ? { ...namesOf(editor), ...said } : null;
}
