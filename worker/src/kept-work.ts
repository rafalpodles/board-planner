import { createHash } from "crypto";
import { Store } from "./outbox.js";
import { planIsApproved } from "./plan.js";
import { ClaimedTask, JudgedCheck } from "./types.js";

/** What a run that ended with a question had done, for the run that gets the answer (BP-1268). */
export interface KeptWork {
  taskId: string;
  /** The run that asked. */
  runId: string;
  /** `agentHash` of the agent it ran. */
  agent: string;
  /** Where the asking step stands in the sequence, which is where the next run begins. */
  position: number;
  /** The run's newest commit, or empty where no step had committed. */
  commit: string;
  pushedCommit: string;
  /** What the pull request held when a run that corrects it began. */
  startedFrom?: string;
  /** The commits a person had accepted on the task by then. */
  accepted?: string[];
  /** Whether the run was told remarks on delivered work. What is not known to be no counts as yes. */
  afterSendBack?: boolean;
  prUrl: string;
  summary: string;
  /** Each with the commit it judged. */
  checks: JudgedCheck[];
  /** A line for each refusal the run had repaired. */
  repaired: string[];
  keptAt: number;
  /** Why a later run gave it up: only this is read of it then, for the comment that says so. */
  givenUp?: string;
}

export interface KeptWorks {
  of(taskId: string): KeptWork | null;
  /** False where it could not be written, so that nobody is promised it. */
  keep(work: KeptWork): boolean;
  /** Gives up what an earlier run of the task kept, never what this one did. */
  giveUpEarlier(task: Pick<ClaimedTask, "taskId" | "runId">, why: string): void;
  /** Why the work of the run that asked was given up, or empty where this machine knows of none that was. */
  whyGivenUp(askedByRun: string | undefined): string;
}

export const KEPT_DAYS = 7;
const KEPT_MS = KEPT_DAYS * 24 * 60 * 60_000;
const MAX_ENTRIES = 500;

type Log = (message: string) => void;

const TEXTS = ["taskId", "runId", "agent", "commit", "pushedCommit", "prUrl", "summary"] as const;

function isKeptWork(value: unknown): value is KeptWork {
  if (typeof value !== "object" || value === null) return false;
  const raw = value as Record<string, unknown>;
  return (
    TEXTS.every((field) => typeof raw[field] === "string") &&
    Number.isSafeInteger(raw.position) &&
    typeof raw.keptAt === "number" &&
    Array.isArray(raw.checks) &&
    Array.isArray(raw.repaired) &&
    (raw.startedFrom === undefined || typeof raw.startedFrom === "string") &&
    (raw.accepted === undefined || (Array.isArray(raw.accepted) && raw.accepted.every((each) => typeof each === "string"))) &&
    (raw.givenUp === undefined || typeof raw.givenUp === "string")
  );
}

export function createKeptWorks(store: Store, log: Log = (m) => console.error(m)): KeptWorks {
  function list(): KeptWork[] {
    try {
      const parsed: unknown = JSON.parse(store.read() || "[]");
      return Array.isArray(parsed) ? parsed.filter(isKeptWork) : [];
    } catch {
      return [];
    }
  }

  function write(works: KeptWork[]): boolean {
    try {
      store.write(JSON.stringify(works.slice(-MAX_ENTRIES)));
      return true;
    } catch (error) {
      log(`could not record the work of a run that asked a question: ${String(error)}`);
      return false;
    }
  }

  return {
    of: (taskId) => list().find((work) => work.taskId === taskId && !work.givenUp) ?? null,
    keep: (work) => write([...list().filter((other) => other.taskId !== work.taskId && work.keptAt - other.keptAt <= KEPT_MS), work]),
    giveUpEarlier: ({ taskId, runId }, why) => {
      const all = list();
      const theirs = all.find((work) => work.taskId === taskId && work.runId !== runId && !work.givenUp);
      if (theirs) write(all.map((work) => (work === theirs ? { ...work, givenUp: why } : work)));
    },
    whyGivenUp: (askedByRun) => list().find((work) => work.runId === askedByRun)?.givenUp ?? "",
  };
}

export function agentHash({ agentId, sequence }: ClaimedTask["agent"]): string {
  return createHash("sha256").update(JSON.stringify([agentId, sequence])).digest("hex");
}

/** The work the run goes on from, or why it starts over; neither where no work was kept for it. */
export function workFor(task: ClaimedTask, kept: KeptWork | null, now: number, whyGivenUp = ""): { work: KeptWork | null; why: string } {
  const question = task.lastQuestion;
  if (!question?.runId || question.refused) return { work: null, why: "" };
  if (kept?.runId !== question.runId) {
    return { work: null, why: question.workKept ? whyGivenUp || "this machine has no record of that work any more" : "" };
  }
  if (kept.agent !== agentHash(task.agent)) return { work: null, why: "its agent was changed after the question was asked" };
  // The steps behind the question would not run again, and one of them waits for a person's approval
  if (task.agent.sequence.slice(0, kept.position).some((entry) => entry.capability === "plan" && !planIsApproved(entry, task))) {
    return { work: null, why: "the plan it followed is no longer approved" };
  }
  if (now - kept.keptAt > KEPT_MS) return { work: null, why: `the question was asked more than ${KEPT_DAYS} days ago` };
  return { work: kept, why: "" };
}

/** The task as its run is judged: work of a run that was told remarks stays that, though the board tells of them no more. */
export function withKeptWork(task: ClaimedTask, kept: KeptWork | null, now: number): ClaimedTask {
  const { work } = workFor(task, kept, now);
  return work && work.afterSendBack !== false ? { ...task, goesOnFromSentBack: true } : task;
}

export const startedOver = (why: string, from = "the base branch"): string => `This run started over from ${from} instead of going on from the question: ${why}.`;
