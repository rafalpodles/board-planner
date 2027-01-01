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
  /** Null when no run said what it cost */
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

/** What one run cost as far as it said: a record that names no cost and does not vouch for it has none to show. */
export function costOfRun(run: { costUsd: number; costReported?: boolean }): { costUsd: number | null; costComplete: boolean } {
  const costComplete = run.costReported === true;
  return { costUsd: run.costUsd > 0 || costComplete ? run.costUsd : null, costComplete };
}

const PULL_REQUEST_URL = /https?:\/\/[^\s"'<>,]+\/pull\/\d+/g;

// A worker from before the field put the addresses of what it delivered in the detail, and no commit anywhere
function pullRequestsOf(run: FinishedRun): DeliveredPullRequest[] {
  if (run.pullRequests?.length) return run.pullRequests;
  if (run.outcome !== "delivered") return [];
  return (run.detail.match(PULL_REQUEST_URL) ?? []).map((url) => ({ url, commit: "" }));
}

const delivers = (run: FinishedRun) =>
  run.outcome === "delivered" || run.outcome === "merged" || mergeWasRefused(run);

type MergeVerdict = "asDelivered" | "changedFirst" | "unknown";
type Fate = MergeVerdict | "unlinked" | "notMerged";

const sameUrl = (url: string) => url.toLowerCase();

/** What became of each delivered run, asked of the pull requests the board links to its task. */
function fatesOf(runs: FinishedRun[], linksByTask: Map<string, LinkedPullRequest[]>): Map<FinishedRun, Fate> {
  const newestFirst = [...runs].sort((a, b) => b.finishedAt.getTime() - a.finishedAt.getTime());
  const lastToDeliver = new Map<string, FinishedRun>();
  const runsOfTask = new Map<string, FinishedRun[]>();
  for (const run of newestFirst) {
    const held = runsOfTask.get(run.task);
    if (held) held.push(run);
    else runsOfTask.set(run.task, [run]);
    if (!delivers(run)) continue;
    for (const { url } of pullRequestsOf(run)) {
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

  const fateOf = (run: FinishedRun): Fate => {
    const all = pullRequestsOf(run);
    if (all.length === 0) {
      if (run.outcome === "merged") return "unknown";
      return mergeWasRefused(run) ? "unlinked" : "notMerged";
    }
    // A pull request a later run delivered again is that run's
    const own = all.filter(({ url }) => lastToDeliver.get(sameUrl(url)) === run);
    if (own.length === 0) return "notMerged";

    const links = linksByTask.get(run.task) ?? [];
    const found = own.map(({ url, commit }) => ({ commit, link: links.find((link) => sameUrl(link.url) === sameUrl(url)) }));
    const merged = found.map(({ commit, link }) => (link?.state === "merged" ? verdictOn(run, commit, link) : null));
    if (run.outcome !== "merged") {
      if (found.some(({ link }) => !link)) return "unlinked";
      if (merged.includes(null)) return "notMerged";
    }
    if (merged.includes("changedFirst")) return "changedFirst";
    return merged.every((verdict) => verdict === "asDelivered") ? "asDelivered" : "unknown";
  };

  return new Map(runs.filter(delivers).map((run) => [run, fateOf(run)]));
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
    const reported = costs.flatMap(({ costUsd }) => (costUsd === null ? [] : [costUsd]));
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
      costUsd: reported.length ? reported.reduce((sum, cost) => sum + cost, 0) : null,
      costComplete: costs.every(({ costComplete }) => costComplete),
    };
  });
  return performances.sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
}
