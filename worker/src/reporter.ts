import { ApiClient, CommentOptions, StatusIds, StatusOptions } from "./api.js";
import { Outbox, OutboxOp } from "./outbox.js";
import { QueuedMerges } from "./queued-merges.js";
import { isPlan, leaveOnTheTask } from "./plan.js";
import { AskedByStep, besideTheQuestion, literally, questionText } from "./question.js";
import { RedOnBase, redOnBaseComment } from "./red-on-base.js";
import { scrub } from "./scrub.js";
import { ClaimedTask } from "./types.js";

export const MAX_REASON_CHARS = 2000;
// A patch is not a reason and does not fit in one. This is the refused change itself, and a human
// reading it on the board is the whole point of putting it there — cutting it to a reason's length
// would leave the first file and none of the rest.
const MAX_PATCH_COMMENT_CHARS = 12_000;

export interface Reporter {
  blocked(task: ClaimedTask, reason: string): Promise<void>;
  /** `files` is the worker's own sentence on what becomes of what the run wrote. */
  asked(task: ClaimedTask, question: AskedByStep, files: string): Promise<void>;
  gateRejected(
    task: ClaimedTask,
    gate: string,
    reason: string,
    branch: string,
    /** The refused change itself, for a rejection whose branch is deliberately not pushed. */
    patch?: string,
    /** Said after the reason, and never at the cost of it: the reason is cut to fit on its own. */
    beside?: string
  ): Promise<void>;
  released(task: ClaimedTask, reason: string): Promise<void>;
  requeued(task: ClaimedTask, reason: string): Promise<void>;
  /** `repaired` is a line for each refusal the run repaired on the way. */
  merged(task: ClaimedTask, prUrl: string, summary: string, repaired?: string[]): Promise<void>;
  delivered(task: ClaimedTask, prUrl: string, summary: string, mergeQueued?: boolean, repaired?: string[]): Promise<void>;
  failed(task: ClaimedTask, reason: string, repaired?: string[]): Promise<void>;
  /** A project's own commands stopped the run before any step: not the task's doing, so no attempt is spent. */
  settingsFault(task: ClaimedTask, reason: string): Promise<void>;
  /** The repository's tests were red before the run changed anything: to a person, and no attempt is spent. */
  redOnBase(task: ClaimedTask, red: RedOnBase, baseBranch: string, where: string): Promise<void>;
  /** The commit to continue from cannot be used. Nothing ran, so no attempt is spent. */
  startUnavailable(task: ClaimedTask, reason: string): Promise<void>;
  /** A person ended the run from its task: the board moves it to review and gives the attempt back. */
  stopped(task: ClaimedTask, by: string, work: string): Promise<void>;
  noted(task: ClaimedTask, note: string): Promise<void>;
}

type Log = (message: string) => void;

/**
 * The release comment each task last received, keyed by task id.
 *
 * Held by the caller because a reporter is built per run: kept inside one, the dedupe below can
 * never fire, and a fault that recurs on every poll writes the same comment — with its webhook,
 * its Slack message and its notification — every thirty seconds for as long as it lasts.
 */
export type ReleaseMemory = Map<string, string>;

// Every agent- and gate-authored string entering a board comment goes through here. Redacted
// before the cut, not after: a secret straddling the cut would otherwise survive as a prefix too
// short for its pattern to match. The dangerous shape is the length-exact one — a ghp_ PAT that
// loses a single trailing character stops matching entirely and publishes 35 of its 36 characters,
// which is 62 guesses. (The {32,} shapes degrade gracefully; at worst half a cpw_ credential.)
function safeText(text: string): string {
  const safe = scrub(text);
  if (safe.length <= MAX_REASON_CHARS) return safe;
  return `${safe.slice(0, MAX_REASON_CHARS)}\n[truncated to ${MAX_REASON_CHARS} characters]`;
}

// Same redaction as every other agent-authored string, a different bound. Scrubbed before the cut
// for the reason safeText gives: a secret straddling the cut would survive as an unmatched prefix.
function safePatch(patch: string): string {
  const safe = scrub(patch);
  if (safe.length <= MAX_PATCH_COMMENT_CHARS) return safe;
  const cut = safe.lastIndexOf("\n", MAX_PATCH_COMMENT_CHARS);
  return `${safe.slice(0, cut > 0 ? cut : MAX_PATCH_COMMENT_CHARS)}\n[patch truncated]`;
}

const repairedNote = (repaired: string[]): string =>
  repaired.length ? `\n\nRefused earlier in this run, and repaired:\n\n${repaired.map((line) => `- ${scrub(line)}`).join("\n")}` : "";

export function createReporter(
  api: ApiClient,
  statusIds: StatusIds,
  log: Log = (message) => console.error(message),
  outbox?: Outbox,
  lastRelease: ReleaseMemory = new Map(),
  queuedMerges?: QueuedMerges
): Reporter {

  // Losing a report strands the task: the work is merged but the board still shows it active,
  // and claimNextTask only ever looks at the approved column
  function queue(task: ClaimedTask, op: OutboxOp, what: string, error: unknown): void {
    log(`${task.taskKey}: could not ${what}: ${String(error)}`);
    if (outbox) outbox.add(op);
  }

  async function comment(task: ClaimedTask, body: string, options?: CommentOptions): Promise<boolean> {
    try {
      await (options
        ? api.comment(task.projectId, task.taskId, body, options)
        : api.comment(task.projectId, task.taskId, body));
      return true;
    } catch (error) {
      queue(
        task,
        { kind: "comment", projectId: task.projectId, taskId: task.taskId, body, ...options },
        "post the board comment",
        error
      );
      return false;
    }
  }

  async function move(task: ClaimedTask, status: string, options?: StatusOptions): Promise<void> {
    try {
      await (options
        ? api.setStatus(task.projectId, task.taskId, status, options)
        : api.setStatus(task.projectId, task.taskId, status));
    } catch (error) {
      queue(
        task,
        { kind: "status", projectId: task.projectId, taskId: task.taskId, status, ...options },
        `move the task to ${status}`,
        error
      );
    }
  }

  async function release(task: ClaimedTask, options?: { refund?: boolean; stoppedRun?: string }): Promise<void> {
    try {
      await (options
        ? api.release(task.projectId, task.taskId, options)
        : api.release(task.projectId, task.taskId));
    } catch (error) {
      queue(
        task,
        {
          kind: "release",
          projectId: task.projectId,
          taskId: task.taskId,
          refund: options?.refund !== false,
          ...(options?.stoppedRun ? { stoppedRun: options.stoppedRun } : {}),
        },
        "return the task to the queue",
        error
      );
    }
  }

  async function report(task: ClaimedTask, status: string, body: string, options?: StatusOptions): Promise<void> {
    lastRelease.delete(task.taskId);
    await comment(task, body);
    await move(task, status, options);
  }

  return {
    async blocked(task, reason) {
      await report(
        task,
        statusIds.review,
        `The execution worker stopped: the agent reported it could not finish.\n\n${safeText(reason)}`,
        { endedWithQuestion: true }
      );
    },

    // The comment stays with a board that keeps the question too: it says what becomes of the files,
    // the PM reads it, and it is all there is on a board from before the record. A plan gets none: the
    // board that handed out a Plan step keeps the plan, and nothing was written
    async asked(task, question, files) {
      lastRelease.delete(task.taskId);
      const commented = !isPlan(question) && await comment(
        task,
        `The execution worker stopped: the agent needs an answer before it can finish.\n\n${literally(questionText(question))}\n\n${safeText(besideTheQuestion(question, files))}`,
        { repeatsQuestion: true }
      );
      const op = { projectId: task.projectId, taskId: task.taskId, runId: task.runId, review: statusIds.review, question, commented };
      try {
        await leaveOnTheTask(api, op);
      } catch (error) {
        queue(task, { kind: "question", ...op }, isPlan(question) ? "leave the plan on the task" : "leave the question on the task", error);
      }
    },

    async gateRejected(task, gate, reason, branch, patch, beside) {
      // Conditional: a protected-paths refusal deliberately does not push, and the reason already
      // says where the work is. Promising a branch that is not on the remote sends a human looking.
      const where = branch ? `\n\nThe work is pushed to \`${branch}\` for inspection.` : "";
      // Without a branch, the refused change existed only in a worktree on one machine — and this
      // gate's entire demand is that a human read it. A patch in a comment executes nothing, so
      // the review can happen where the task is rather than requiring a shell on that laptop.
      const proposed = !branch && patch?.trim() ? `\n\nThe change it refused:\n\n\`\`\`diff\n${safePatch(patch)}\n\`\`\`` : "";
      await report(
        task,
        statusIds.review,
        `The execution worker blocked the merge at the **${gate}** gate.\n\n${safeText(reason)}${beside ? `\n\n${safeText(beside)}` : ""}${where}${proposed}`
      );
    },

    async released(task, reason) {
      const text = safeText(reason);
      if (lastRelease.get(task.taskId) !== text && (await comment(task, `The worker stopped working on the task: ${text}`))) {
        lastRelease.set(task.taskId, text);
      }
      await release(task);
    },

    // Charges the attempt, unlike released — a crash that repeats has to run out of retries
    // instead of coming back forever
    async requeued(task, reason) {
      lastRelease.delete(task.taskId);
      const attempt = task.attempts > 0 ? ` on attempt ${task.attempts}` : "";
      await comment(task, `The run failed${attempt}.\n\n${safeText(reason)}`);
      await release(task, { refund: false });
    },

    async merged(task, prUrl, summary, repaired = []) {
      // The url is built by delivery.ts from gh output and its regex admits userinfo, so a
      // credential-bearing remote would otherwise publish its token as a permanent comment
      await report(task, statusIds.done, `Merged ${scrub(prUrl)}\n\n${safeText(summary)}${repairedNote(repaired)}`);
    },

    // No Merge step, or one that left GitHub's auto-merge armed: either way nothing has landed on
    // the base branch yet, so review, not done. A queued one is watched until GitHub settles it.
    async delivered(task, prUrl, summary, mergeQueued = false, repaired = []) {
      const what = mergeQueued
        ? `Opened ${scrub(prUrl)} with auto-merge armed: GitHub merges what is still open once the base branch's required checks and reviews pass. This worker moves the task to done when it does.`
        : `Opened ${scrub(prUrl)} for review. The worker did not merge it.`;
      // Before the report, so a stop while the board is slow cannot lose the watch the comment promises
      if (mergeQueued) {
        queuedMerges?.add({
          projectId: task.projectId,
          taskId: task.taskId,
          taskKey: task.taskKey,
          runId: task.runId,
          // pipeline-several.ts reports every repository's pull request in one string
          prUrls: prUrl.split(", ").filter(Boolean),
          review: statusIds.review,
          done: statusIds.done,
          queuedAt: new Date().toISOString(),
        });
      }
      await report(task, statusIds.review, `${what}\n\n${safeText(summary)}${repairedNote(repaired)}`);
    },

    async failed(task, reason, repaired = []) {
      const attempt = task.attempts > 0 ? ` on attempt ${task.attempts}` : "";
      await report(task, statusIds.review, `The execution worker gave up${attempt}.\n\n${safeText(reason)}${repairedNote(repaired)}`);
    },

    async settingsFault(task, reason) {
      await report(
        task,
        statusIds.review,
        `The execution worker stopped before any step, and this run did not spend an attempt.\n\n${safeText(reason)}\n\n` +
          `This machine now leaves the project's other tasks on this agent in their column, because each would stop the same way. ` +
          `It takes them again once the project's commands, repositories or base branch change, or the agent's gates do. ` +
          `A fix in the repository itself is picked up within a day, or at once if the worker is restarted.`,
        { refundAttempt: true }
      );
    },

    async redOnBase(task, red, baseBranch, where) {
      await report(task, statusIds.review, safeText(redOnBaseComment(red, baseBranch, where)), { refundAttempt: true });
    },

    async startUnavailable(task, reason) {
      await report(
        task,
        statusIds.review,
        `The execution worker stopped before any step, and this run did not spend an attempt.\n\n${safeText(reason)}`,
        { refundAttempt: true }
      );
    },

    async stopped(task, by, work) {
      lastRelease.delete(task.taskId);
      await comment(task, `The run was stopped by ${by}.\n\n${safeText(work)}`);
      await release(task, { stoppedRun: task.runId });
    },

    async noted(task, note) {
      await comment(task, safeText(note));
    },
  };
}
