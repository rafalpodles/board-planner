import { normaliseRemote } from "@/lib/repo-match";
import { AgentRunOutcome, RunSkill, Withheld } from "@/types";

// One definition for every view that reads a finished run: the project's recent runs and the
// fleet's run history.
const OUTCOME_LABELS: Record<AgentRunOutcome, string> = {
  delivered: "Pull request open",
  merged: "Merged",
  refused: "Refused",
  blocked: "Went to a human",
  failed: "Failed",
  requeued: "Back in the queue",
  released: "Released",
  machineFault: "Machine fault",
  stopped: "Stopped by a person",
  unchanged: "Changed nothing",
};

// `machineFault` is here and `released` is not, and that difference is the point of recording the
// two apart: a release is the account waiting for a clock and repairs itself, a fault is a machine
// somebody has to go and look at (BP-609).
const FAILED_OUTCOMES = new Set<AgentRunOutcome>(["refused", "blocked", "failed", "machineFault", "unchanged"]);

interface Ended {
  outcome: AgentRunOutcome;
  refusedBy: string;
  mergeRefused?: boolean;
}

// What the worker's merge step says when it fails, after the repository's name on a run in several
const MERGE_REFUSED = /^(?:[^\n]{1,120}: )?(?:Error: )?(?:gh pr merge (?:failed|timed out)|refusing to merge)\b/;

/**
 * Recorded as failed by the worker, though it opened its pull request and stopped only at the merge.
 * An older worker says so nowhere but in the message its merge step failed with.
 */
export function mergeWasRefused(run: { outcome: AgentRunOutcome; detail: string; stoppedAtMerge?: boolean }): boolean {
  return run.outcome === "failed" && (run.stoppedAtMerge ?? MERGE_REFUSED.test(run.detail));
}

export const COST_PLUS_NOTE = "A plus after a cost: the real one may be higher.";

export function costLabel({ costUsd, costComplete }: { costUsd: number | null; costComplete?: boolean }): string {
  if (costUsd === null) return "Not reported";
  return `$${Math.max(costUsd, 0.01).toFixed(2)}${costComplete === false ? "+" : ""}`;
}

/** How often the run repaired what its own checks refused, or null when it never did. */
export function repairsLabel(run: { repairs?: number; repairCostUsd?: number | null; costComplete?: boolean }): string | null {
  if (!run.repairs) return null;
  const count = `${run.repairs} ${run.repairs === 1 ? "repair" : "repairs"}`;
  return run.repairCostUsd ? `${count}, ${costLabel({ costUsd: run.repairCostUsd, costComplete: run.costComplete })} of the cost` : count;
}

const SKILL_ORIGINS: Record<RunSkill["source"]["kind"], string> = { manual: "", github: "from GitHub", repository: "from the repository" };

// A run in several repositories may have had a skill of one name from each
function repositorySkillOrigins(skills: readonly RunSkill[]): (source: RunSkill["source"]) => string {
  const repositories = new Set(skills.filter(({ source }) => source.kind === "repository").map(({ source }) => normaliseRemote(source.address)));
  return ({ kind, address }) => (kind === "repository" && repositories.size > 1 && normaliseRemote(address) ? `from ${normaliseRemote(address)}` : SKILL_ORIGINS[kind]);
}

/** The skills a run was given, each with its version and where it came from, and what it went without; empty when there is nothing to say */
export function skillsLabel({ skills = [], skillsUnsupported, skillsLeftOut = [], rulesUnsupported, rulesLeftOut = 0 }: { skills?: RunSkill[] } & Withheld): string {
  const originOf = repositorySkillOrigins(skills);
  const named = skills.map(({ name, source, revision }) => [name, revision ? `v${revision}` : "", originOf(source)].filter(Boolean).join(" "));
  const lacking = [skillsUnsupported && "the agent's skills", rulesUnsupported && "the board's rules"].filter(Boolean);
  const missing = lacking.length > 0 ? `Without ${lacking.join(" and ")}: this machine is too old for them.` : "";
  const unusable = [...skillsLeftOut, ...(rulesLeftOut > 0 ? [`${rulesLeftOut} board ${rulesLeftOut === 1 ? "rule" : "rules"}`] : [])];
  const leftOut = unusable.length > 0 ? `Left out: ${unusable.join(", ")}` : "";
  return [named.length > 0 ? `Skills: ${named.join(", ")}` : "", leftOut, missing].filter(Boolean).join(". ");
}

/**
 * Who is reading, which changes exactly one label.
 *
 * The fleet's run history has a Machine column and fills it; a project's recent runs has neither
 * the column nor the name behind it, since `toApiRun` does not carry the worker. The page of one task
 * does name its machine and that machine's owner to every member (BP-1291), beside this label.
 *
 * So the project's view says what happened to the task rather than what happened to a machine. "Didn't finish" and the neighbouring "Back in the queue" are different words for
 * different outcomes, which is the distinction BP-609 recorded them apart for.
 *
 * Not "Didn't run", which the same row contradicts: a fault is not only a machine that failed
 * preflight. A gate that cannot confine the command it was asked to run reports the fault after
 * the agent has worked (BP-608), and the row then shows the minutes and the cost of a run this
 * label would be claiming never happened.
 */
export type RunAudience = "fleet" | "project";

const PROJECT_LABELS: Partial<Record<AgentRunOutcome, string>> = {
  machineFault: "Didn't finish",
};

/** Which gate refused is the difference between raising a limit and rewriting the change. */
export function endState(run: Ended, audience: RunAudience = "fleet"): string {
  if (run.refusedBy) return `Refused: ${run.refusedBy}`;
  if (run.mergeRefused) return "Pull request open, not merged";
  const forAudience = audience === "project" ? PROJECT_LABELS[run.outcome] : undefined;
  return forAudience ?? OUTCOME_LABELS[run.outcome];
}

export function endedBadly(run: Ended): boolean {
  return !run.mergeRefused && FAILED_OUTCOMES.has(run.outcome);
}
