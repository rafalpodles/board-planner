import { COLUMN_RULE_KINDS, type ColumnRuleKind, type IColumnRule, type RuleShortfallReason } from "@/types";
import type { RuleObstacle } from "@/lib/column-rules";

/** What to start a done column from; a rule the board cannot judge is left out of it */
export const RULE_SETS: ColumnRuleKind[][] = [["merged", "ci"], ["merged", "ci", "approved"], ["checklist"]];

const IN_A_SET: Record<ColumnRuleKind, string> = { merged: "Merged", ci: "CI Green", approved: "Approved", checklist: "Criteria Ticked" };
/** Names all it switches on */
export const setLabel = (rules: ColumnRuleKind[]): string => rules.map((rule) => IN_A_SET[rule]).join(", ");

/** In the settings: why a rule is not offered */
export const OBSTACLE_TEXT: Record<RuleObstacle, string> = {
  repository: "Needs a repository.",
  known_host: "Needs a repository on GitHub or GitLab.",
  github: "Needs a GitHub repository.",
  github_token: "Needs the GitHub token.",
  gitlab_token: "Needs the GitLab token.",
};

/** In the preview: what the tasks counted on one line have in common */
export const STOPPED_BY: Record<RuleShortfallReason, string> = {
  no_pull_request: "No pull request",
  other_repository: "Pull request in another repository",
  other_branch: "Pull request into another branch",
  not_merged: "Not merged",
  closed: "Closed without merging",
  ci_failed: "CI failed",
  ci_running: "CI still running",
  ci_not_reported: "Required check not reported",
  ci_none: "No CI",
  ci_not_passed: "No CI pass recorded",
  not_approved: "Not approved",
  approval_out_of_date: "Approval out of date",
  unread: "Not read yet",
  unticked: "Acceptance criteria open",
};

type Named = { _id?: string; name: string };

const WITHOUT_CODE = /^(docs?|documentation|ideas?|epics?)$/i;

/** Documents, ideas and epics are finished without a pull request */
export function usualCategories(names: string[]): string[] {
  const withCode = names.filter((name) => !WITHOUT_CODE.test(name.trim()));
  return withCode.length > 0 ? withCode : names;
}

const place = <T>(list: readonly T[], item: T) => (list.includes(item) ? list.indexOf(item) : list.length);

/** In the order the screen shows them, so that the same rules are the same value */
export const inOrder = (rules: IColumnRule[], columns: string[], categories: string[]): IColumnRule[] =>
  rules
    .map(({ column, rule, categories: named }) => ({ column, rule, categories: [...named].sort((one, other) => place(categories, one) - place(categories, other)) }))
    .sort((one, other) => place(columns, one.column) - place(columns, other.column) || COLUMN_RULE_KINDS.indexOf(one.rule) - COLUMN_RULE_KINDS.indexOf(other.rule));

const ruleAt = (rules: IColumnRule[], column: string, rule: ColumnRuleKind) => rules.find((one) => one.column === column && one.rule === rule);

/** Switched on, a rule starts with the categories of the column's other rules; CI comes with Merged, since it passes on an open pull request */
export function switchedOn(rules: IColumnRule[], column: string, kinds: ColumnRuleKind[], usual: string[]): IColumnRule[] {
  const like = rules.find((one) => one.column === column && one.categories.length > 0)?.categories ?? usual;
  const wanted = kinds.includes("ci") ? [...new Set<ColumnRuleKind>(["merged", ...kinds])] : kinds;
  return [...rules, ...wanted.filter((rule) => !ruleAt(rules, column, rule)).map((rule) => ({ column, rule, categories: like }))];
}

/** After a category was renamed the board's rules name it by its new name; the page holds the old ones until it reads the board again */
export function withRenamed(rules: IColumnRule[] | undefined, before: Named[], after: Named[]): IColumnRule[] | undefined {
  const now = new Map(before.map(({ _id, name }) => [name, after.find((one) => one._id === _id)?.name ?? name]));
  return rules?.map((rule) => ({ ...rule, categories: rule.categories.map((name) => now.get(name) ?? name) }));
}
