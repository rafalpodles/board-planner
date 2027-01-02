import { mergeWasRefused } from "@/lib/run-outcome";
import { percentile } from "@/lib/insights";
import type { AgentRunOutcome, DeliveredPullRequest } from "@/types";

export const PERFORMANCE_PERIODS = [7, 30, 90, 365];
export const DEFAULT_PERFORMANCE_DAYS = 30;
const MAX_PERFORMANCE_DAYS = 365;

export interface FinishedRun {
  task: string;
  agent: string | null;
  agentName: string;
  outcome: AgentRunOutcome;
  refusedBy: string;
  detail: string;
  startedAt: Date;
  finishedAt: Date;
  costUsd: number;
  costReported?: boolean;
  pullRequests?: DeliveredPullRequest[];
  stoppedAtMerge?: boolean;
}

export interface LinkedPullRequest {
  url: string;
  state: string;
  headSha?: string | null;
  mergedAt?: Date | null;
}

export interface RunEnding {
  outcome: AgentRunOutcome;
  refusedBy: string;
  count: number;
}

export interface AgentPerformance {
  id: string;
  name: string;
  deleted: boolean;
  runs: number;
  delivered: number;
  mergeRefused: number;
  merged: { asDelivered: number; changedFirst: number; unknown: number };
  /** Delivered, and the board holds no link that says whether it merged */
  unlinked: number;
  questions: number;
  /** How the runs that delivered nothing ended, the most common first */
  undelivered: RunEnding[];
  medianMinutes: number;
  /** Null when no run named a price */
  costUsd: number | null;
  /** False when some of the cost was not reported, so `costUsd` is the least it can have been */
  costComplete: boolean;
}

export interface AgentPerformanceReport {
  period: { days: number; from: string; to: string };
  agents: AgentPerformance[];
}

export function daysOrRefusal(raw: string | null): { days: number } | { error: string } {
  if (raw === null || raw === "") return { days: DEFAULT_PERFORMANCE_DAYS };
  const days = Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > MAX_PERFORMANCE_DAYS) {
    return { error: `days must be a whole number from 1 to ${MAX_PERFORMANCE_DAYS}` };
  }
  return { days };
}

type Cost = { costUsd: number | null; costComplete: boolean };

/** Nothing counted is no price, even from a run that called no model and so left none out. */
function costOf(usd: number, costComplete: boolean): Cost {
  return { costUsd: usd > 0 ? usd : null, costComplete };
}

export function costOfRun(run: { costUsd: number; costReported?: boolean }): Cost {
  return costOf(run.costUsd, run.costReported === true);
}

const PULL_REQUEST_URL = /https?:\/\/[^\s"'<>,]+\/pull\/\d+/g;

interface Delivery {
  pullRequests: DeliveredPullRequest[];
  /** Read off the task's links, because the record names no address: any one of them may be the run's */
  guessed: boolean;
}

// A worker from before the field put a delivered address in the detail, and named none for a run that
// merged or stopped at its merge. An empty list is an answer, a run that opened nothing, and not a gap.
function deliveryOf(run: FinishedRun, links: LinkedPullRequest[]): Delivery {
  if (run.pullRequests) return { pullRequests: run.pullRequests, guessed: false };
  if (run.outcome === "delivered") {
    const named = run.detail.match(PULL_REQUEST_URL) ?? [];
    return { pullRequests: named.map((url) => ({ url, commit: "" })), guessed: false };
  }
  const possible = links.filter((link) => !link.mergedAt || link.mergedAt >= run.startedAt);
  return { pullRequests: possible.map(({ url }) => ({ url, commit: "" })), guessed: true };
}

const delivers = (run: FinishedRun) =>
  run.outcome === "delivered" || run.outcome === "merged" || mergeWasRefused(run);

type MergeVerdict = "asDelivered" | "changedFirst" | "unknown";
type Fate = MergeVerdict | "unlinked" | "notMerged";

const sameUrl = (url: string) => url.toLowerCase();

/** What became of each delivered run, asked of the pull requests the board links to its task. */
function fatesOf(runs: FinishedRun[], linksByTask: Map<string, LinkedPullRequest[]>): Map<FinishedRun, Fate> {
  const newestFirst = [...runs].sort((a, b) => b.finishedAt.getTime() - a.finishedAt.getTime());
  const deliveries = new Map<FinishedRun, Delivery>();
  const lastToDeliver = new Map<string, FinishedRun>();
  const runsOfTask = new Map<string, FinishedRun[]>();
  for (const run of newestFirst) {
    const held = runsOfTask.get(run.task);
    if (held) held.push(run);
    else runsOfTask.set(run.task, [run]);
    if (!delivers(run)) continue;
    const delivery = deliveryOf(run, linksByTask.get(run.task) ?? []);
    deliveries.set(run, delivery);
    for (const { url } of delivery.pullRequests) {
      if (!lastToDeliver.has(sameUrl(url))) lastToDeliver.set(sameUrl(url), run);
    }
  }

  const verdictOn = (run: FinishedRun, commit: string, link: LinkedPullRequest): MergeVerdict => {
    if (!commit || !link.headSha) return "unknown";
    if (link.headSha.toLowerCase() === commit.toLowerCase()) return "asDelivered";
    // Another run of the task pushes to the same branch, so the difference need not be a person's
    const mergedAt = link.mergedAt?.getTime() ?? Infinity;
    const ranSince = (runsOfTask.get(run.task) ?? []).some(
      (other) => other.finishedAt > run.finishedAt && other.startedAt.getTime() < mergedAt
    );
    return ranSince ? "unknown" : "changedFirst";
  };

  const fateOf = (run: FinishedRun, { pullRequests, guessed }: Delivery): Fate => {
    const unmerged = run.outcome === "merged" ? "unknown" : "notMerged";
    if (pullRequests.length === 0) return guessed && unmerged === "notMerged" ? "unlinked" : unmerged;
    // A pull request a later run delivered again is that run's
    const own = pullRequests.filter(({ url }) => lastToDeliver.get(sameUrl(url)) === run);
    if (own.length === 0) return unmerged;

    const links = linksByTask.get(run.task) ?? [];
    if (guessed) {
      const anyMerged = own.some(({ url }) => links.some((link) => link.url === url && link.state === "merged"));
      return anyMerged ? "unknown" : unmerged;
    }
    const found = own.map(({ url, commit }) => ({ commit, link: links.find((link) => sameUrl(link.url) === sameUrl(url)) }));
    const merged = found.map(({ commit, link }) => (link?.state === "merged" ? verdictOn(run, commit, link) : null));
    if (run.outcome !== "merged") {
      if (found.some(({ link }) => !link)) return "unlinked";
      if (merged.includes(null)) return "notMerged";
    }
    if (merged.includes("changedFirst")) return "changedFirst";
    return merged.every((verdict) => verdict === "asDelivered") ? "asDelivered" : "unknown";
  };

  return new Map([...deliveries].map(([run, delivery]) => [run, fateOf(run, delivery)]));
}

function endingsOf(runs: FinishedRun[]): RunEnding[] {
  const endings = new Map<string, RunEnding>();
  for (const { outcome, refusedBy } of runs) {
    const key = `${outcome} ${refusedBy}`;
    const ending = endings.get(key) ?? { outcome, refusedBy, count: 0 };
    ending.count++;
    endings.set(key, ending);
  }
  return [...endings.values()].sort((a, b) => b.count - a.count);
}

/**
 * Each agent's runs, counted. An agent is its id, so a rename keeps one row; one that is gone keeps the
 * name its last run recorded. `currentNames` holds the agents that still exist, null for one whose
 * current name is its owner's business.
 */
export function agentPerformance(
  runs: FinishedRun[],
  linksByTask: Map<string, LinkedPullRequest[]>,
  currentNames: Map<string, string | null>
): AgentPerformance[] {
  const fates = fatesOf(runs, linksByTask);
  const groups = new Map<string, FinishedRun[]>();
  for (const run of runs) {
    const id = run.agent ?? `name:${run.agentName}`;
    const held = groups.get(id);
    if (held) held.push(run);
    else groups.set(id, [run]);
  }

  const performances = [...groups].map(([id, own]): AgentPerformance => {
    const newest = own.reduce((a, b) => (b.finishedAt > a.finishedAt ? b : a));
    const delivered = own.filter(delivers);
    const fated = (fate: Fate) => delivered.filter((run) => fates.get(run) === fate).length;
    const costs = own.map(costOfRun);
    const tookMs = own.map((run) => Math.max(0, run.finishedAt.getTime() - run.startedAt.getTime())).sort((a, b) => a - b);
    return {
      id,
      name: currentNames.get(id) ?? newest.agentName,
      deleted: newest.agent !== null && !currentNames.has(id),
      runs: own.length,
      delivered: delivered.length,
      mergeRefused: own.filter(mergeWasRefused).length,
      merged: { asDelivered: fated("asDelivered"), changedFirst: fated("changedFirst"), unknown: fated("unknown") },
      unlinked: fated("unlinked"),
      questions: own.filter((run) => run.outcome === "blocked").length,
      undelivered: endingsOf(own.filter((run) => !delivers(run))),
      medianMinutes: Math.round(percentile(tookMs, 50) / 60_000),
      ...costOf(
        costs.reduce((sum, { costUsd }) => sum + (costUsd ?? 0), 0),
        costs.every(({ costComplete }) => costComplete)
      ),
    };
  });
  return performances.sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
}
