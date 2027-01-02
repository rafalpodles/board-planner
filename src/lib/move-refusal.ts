import type { RuleConflict, RuleShortfall, RuleShortfallReason, RunConflict } from "@/types";

const criteria = (open: number | undefined) => (open === undefined ? "Acceptance criteria open" : `${open} acceptance ${open === 1 ? "criterion" : "criteria"} open`);
const pullRequest = ({ pullRequest: number }: RuleShortfall) => (number === undefined ? "Pull request" : `Pull request #${number}`);
const onPullRequest = ({ pullRequest: number }: RuleShortfall) => (number === undefined ? "" : ` on #${number}`);

/** What a refused move says is missing, on every screen that says it. A new reason is one more line here */
const MISSING: Record<RuleShortfallReason, (shortfall: RuleShortfall) => string> = {
  no_pull_request: () => "No pull request",
  other_repository: () => "Pull request in another repository",
  other_branch: (one) => `${pullRequest(one)} goes into another branch`,
  not_merged: (one) => `${pullRequest(one)} not merged`,
  closed: (one) => `${pullRequest(one)} closed, not merged`,
  ci_failed: (one) => `CI failed${onPullRequest(one)}`,
  ci_running: (one) => `CI still running${onPullRequest(one)}`,
  ci_not_reported: (one) => `Required check not reported${onPullRequest(one)}`,
  ci_none: (one) => `No CI${onPullRequest(one)}`,
  ci_not_passed: (one) => `No check passed${onPullRequest(one)}`,
  unread: (one) => `${one.rule === "ci" ? `CI${onPullRequest(one)}` : one.pullRequest === undefined ? "Pull requests" : pullRequest(one)} could not be read`,
  unticked: ({ open }) => criteria(open),
};

/** Two rules that miss the same thing say it once. A server newer than this page may name a reason it does not know */
export const missingItems = ({ missing }: RuleConflict): string[] => [...new Set(missing.map((one) => MISSING[one.reason]?.(one) ?? one.text))];

type Refused = { status?: number; body?: { runConflict?: RunConflict; ruleConflict?: RuleConflict } } | null | undefined;

const conflictsIn = (err: unknown) => {
  const refused = err as Refused;
  return refused?.status === 409 ? refused.body : undefined;
};
export const runConflictIn = (err: unknown): RunConflict | undefined => conflictsIn(err)?.runConflict;
export const ruleConflictIn = (err: unknown): RuleConflict | undefined => conflictsIn(err)?.ruleConflict;

export const workerIn = ({ workerName, workerId }: RunConflict): string => workerName || workerId || "a worker";

export const overrideFailed = (err: unknown, done: "moved" | "created"): string =>
  (err as Refused)?.status === 403 ? "Your role does not allow this." : `Not ${done}. Try again.`;

/** One task of a bulk move, on one line */
export function refusedBecause(err: unknown): string {
  const rules = ruleConflictIn(err);
  if (rules) return missingItems(rules).join(", ");
  const run = runConflictIn(err);
  return run ? `Running on ${workerIn(run)}` : "Could not be moved";
}
