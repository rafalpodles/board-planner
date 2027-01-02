import { pullRequestNumber } from "@/lib/review-row";
import type { ColumnRuleKind, RuleConflict, RuleShortfall, RuleShortfallReason, RunConflict } from "@/types";

const criteria = (open: number | undefined) => (open === undefined ? "Acceptance criteria open" : `${open} acceptance ${open === 1 ? "criterion" : "criteria"} open`);
const numbered = (before: string, { pullRequest: number, provider }: RuleShortfall) => (number === undefined ? "" : `${before}${pullRequestNumber({ number, provider })}`);
const pullRequest = (one: RuleShortfall) => `Pull request${numbered(" ", one)}`;
const onPullRequest = (one: RuleShortfall) => numbered(" on ", one);

/** What a refused move says is missing, on every screen that says it. A new reason is one more line here */
const MISSING: Record<Exclude<RuleShortfallReason, "unread">, (shortfall: RuleShortfall) => string> = {
  no_pull_request: () => "No pull request",
  other_repository: () => "Pull request in another repository",
  other_branch: (one) => `${pullRequest(one)} ${one.baseBranch ? `does not go into ${one.baseBranch}` : "goes into another branch"}`,
  not_merged: (one) => `${pullRequest(one)} not merged`,
  closed: (one) => `${pullRequest(one)} closed, not merged`,
  ci_failed: (one) => `CI failed${onPullRequest(one)}`,
  ci_running: (one) => `CI still running${onPullRequest(one)}`,
  ci_not_reported: (one) => `Required check ${one.check ? `${one.check} ` : ""}not reported${onPullRequest(one)}`,
  ci_none: (one) => `No CI${onPullRequest(one)}`,
  ci_not_passed: (one) => `No CI pass recorded${onPullRequest(one)}`,
  not_approved: (one) => `${pullRequest(one)} not approved`,
  approval_out_of_date: (one) => `Approval out of date${onPullRequest(one)}`,
  unticked: ({ open }) => criteria(open),
};

/** What a rule reads, for when the board knows nothing of it. A new rule is one more line here */
const READS: Record<ColumnRuleKind, (shortfall: RuleShortfall) => string> = {
  merged: pullRequest,
  ci: (one) => `CI${onPullRequest(one)}`,
  // Whether somebody approved it the board knows; at which commit it stands now is what its host was asked
  approved: (one) => `Latest commit${numbered(" of ", one)}`,
  checklist: () => "Acceptance criteria",
};

const reasonOf = ({ reason, known }: RuleShortfall) => known ?? reason;
const midSentence = (text: string) => (/^(CI|Git(Hub|Lab))/.test(text) ? text : text.charAt(0).toLowerCase() + text.slice(1));

function couldNotBeRead(unread: RuleShortfall[], cause?: string): string {
  const named = unread.map((one, at) => at > 0 ? midSentence(READS[one.rule]?.({ ...one, pullRequest: undefined }) ?? one.text) : (READS[one.rule]?.(one) ?? one.text));
  const all = named.length > 2 ? `${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : named.join(" and ");
  return `${all} could not be read${cause ? `: ${midSentence(cause)}` : ""}`;
}

/**
 * What a screen lists, and why it may be out of date. What the board knew before is said as it is; what
 * it knew nothing of is one item that names the cause. Two rules that miss the same thing say it once.
 * A server newer than this page may name a reason it does not know.
 */
export function missingItems({ missing, unreadShort }: RuleConflict): { items: string[]; cause?: string } {
  const unread = missing.filter((one) => reasonOf(one) === "unread");
  const items = missing.map((one) => {
    const reason = reasonOf(one);
    return reason === "unread" ? couldNotBeRead(unread, unreadShort) : (MISSING[reason]?.(one) ?? one.text);
  });
  return { items: [...new Set(items)], cause: unread.length > 0 ? undefined : unreadShort };
}

type Refused = { status?: number; body?: { runConflict?: RunConflict; ruleConflict?: RuleConflict } } | null | undefined;

const conflictsIn = (err: unknown) => {
  const refused = err as Refused;
  return refused?.status === 409 ? refused.body : undefined;
};
export const runConflictIn = (err: unknown): RunConflict | undefined => conflictsIn(err)?.runConflict;
export const ruleConflictIn = (err: unknown): RuleConflict | undefined => conflictsIn(err)?.ruleConflict;

export const workerIn = ({ workerName, workerId }: RunConflict): string => workerName || workerId || "a worker";

export function overrideFailed(err: unknown, done: "moved" | "created"): string {
  const what = done === "moved" ? "task" : "board";
  switch ((err as Refused)?.status) {
    case 403:
      return "Your role does not allow this.";
    case 404:
      return `Not ${done}: the ${what} is gone.`;
    case 409:
      return `The ${what} just changed. Try again.`;
    default:
      return `Not ${done}. Try again.`;
  }
}

/** For a toast, when the screen that would have listed it is gone */
export function notMoved({ taskKey, run, rules }: { taskKey: string; run?: RunConflict; rules?: RuleConflict }): string {
  if (run) return `${taskKey} not moved: it is running on ${workerIn(run)}`;
  if (!rules) return `${taskKey} not moved`;
  const [first, ...more] = missingItems(rules).items;
  return `${taskKey} not moved: ${midSentence(first)}${more.length > 0 ? ` and ${more.length} more` : ""}`;
}

/** One task of a bulk move, on one line */
export function refusedBecause(err: unknown): string {
  const rules = ruleConflictIn(err);
  if (rules) {
    const { items, cause } = missingItems(rules);
    return [items.join(", "), ...(cause ? [cause] : [])].join(". ");
  }
  const run = runConflictIn(err);
  return run ? `Running on ${workerIn(run)}` : "Could not be moved";
}
