import { COLUMN_RULE_KINDS } from "@/types";
import type { ColumnRuleKind, IColumnRule, ILinkedPR, IProjectColumn, RuleConflict, RuleShortfall } from "@/types";
import { ciVerdict } from "@/lib/ci-verdict";
import { columnFor, getProjectColumns, roleOf } from "@/lib/columns";
import { echo } from "@/lib/echo";
import { parseRemote, prUrlNamesProjectRepo, repositoryOfPullRequest } from "@/lib/repo-match";
import { projectRepositoryUrl, repositoryProvider, repositoryUrlCandidates, type RepositoryFields } from "@/lib/repository";
import { PROJECT_POLICY_DEFAULTS } from "@/lib/worker-policy";

/** What a board has to be read with to judge its rules */
export const RULE_PATHS = "columns columnRules repositoryUrl repositories githubRepo gitlabRepo gitlabHost worker.policy.baseBranch";

export const COLUMN_RULE_LABELS: Record<ColumnRuleKind, string> = {
  merged: "Pull Request Merged",
  ci: "CI Green",
  checklist: "Acceptance Criteria Ticked",
};

export type RuleBoard = RepositoryFields & {
  columns?: IProjectColumn[] | null;
  columnRules?: IColumnRule[] | null;
  worker?: { policy?: { baseBranch?: string } } | null;
};

type Link = Pick<ILinkedPR, "number" | "state" | "url"> &
  Partial<Pick<ILinkedPR, "provider" | "ci" | "ciLabel" | "ciNotReported" | "ciPassed" | "ciReadAt" | "baseBranch" | "updatedAt">>;

export interface RuledTask {
  category?: string;
  linkedPRs?: Link[] | null;
  checklist?: { done?: boolean }[] | null;
  /** Links GitHub has just answered for from the board's own repository, which was renamed since one of them was written */
  confirmed?: readonly string[];
  /** Links already asked about in this move, whether or not there was an answer */
  asked?: readonly string[];
  /** Links whose stored pass GitHub did not confirm in this move, because a newer run may have replaced it */
  doubted?: readonly string[];
}

export interface RuleVerdict {
  /** Whether the column has rules at all, for any category: then the filter below goes into the write */
  ruled: boolean;
  missing: RuleShortfall[];
  /** What the verdict rested on, for the write itself: a pull request read green a moment ago may be red by then */
  filter: Record<string, unknown>;
  /** The open pull request that lets the task in by what is stored about its latest commit: there may be a newer one */
  toAsk?: string;
}

export const NO_RULES: RuleVerdict = { ruled: false, missing: [], filter: {} };

export const baseBranchOf = (board: RuleBoard): string => board.worker?.policy?.baseBranch || PROJECT_POLICY_DEFAULTS.baseBranch;

export function rulesOf(board: RuleBoard | null | undefined, column: string): IColumnRule[] {
  const rules = (board?.columnRules ?? []).filter((rule) => rule.column === column);
  return rules.length > 0 && roleOf(board, column) === "done" ? rules : [];
}

/** Why a machine may not give a task this category: a done column asks something of the old one and not of the new one */
export function leavesRules(board: RuleBoard | null | undefined, before: string | undefined, after: string): string | null {
  const left = (board?.columnRules ?? []).filter(({ categories }) => categories.includes(before ?? "") && !categories.includes(after));
  if (left.length === 0) return null;
  const column = columnFor(board, left[0].column)?.label ?? left[0].column;
  const asked = left.filter((rule) => rule.column === left[0].column).map(({ rule }) => COLUMN_RULE_LABELS[rule]).join(", ");
  return `The category was not changed from "${echo(before)}" to "${echo(after)}": ${column} asks for ${asked} of the first and not of the second, so only a person may change it, in the app.`;
}

export const isOwnPullRequest = (board: RuleBoard, url: string): boolean =>
  repositoryUrlCandidates(board).length > 0 && prUrlNamesProjectRepo(url, board);

function mergedShortfall(pr: Link, base: string): Omit<RuleShortfall, "rule"> | null {
  const named = `its pull request #${pr.number}`;
  if (pr.state === "closed") return { reason: "closed", text: `${named} was closed without being merged` };
  if (!pr.baseBranch) return { reason: "unread", text: `which branch ${named} goes into is not known` };
  if (pr.baseBranch !== base) return { reason: "other_branch", text: `${named} goes into ${echo(pr.baseBranch)}, not ${base} (the base branch in Settings, Workers)`, baseBranch: base };
  return pr.state === "merged" ? null : { reason: "not_merged", text: `${named} is not merged into ${base} yet` };
}

function ciShortfall(pr: Link, base: string): Omit<RuleShortfall, "rule"> | null {
  const where = mergedShortfall(pr, base);
  if (where && where.reason !== "not_merged") return where;
  const named = `its pull request #${pr.number}`;
  const check = pr.ciLabel ? ` (${echo(pr.ciLabel)})` : "";
  switch (ciVerdict(pr)) {
    case "passed":
      return null;
    case "notReported":
      return { reason: "ci_not_reported", text: `a check that ${base} requires has not reported on ${named}${check}`, ...(pr.ciLabel ? { check: echo(pr.ciLabel) } : {}) };
    case "failed":
      return { reason: "ci_failed", text: `CI failed on ${named}${check}` };
    case "running":
      return { reason: "ci_running", text: `CI is still running on ${named}${check}` };
    case "nothingRan":
      return { reason: "ci_not_passed", text: `nothing ran in CI on ${named}: every check was skipped` };
    case "incomplete":
      return { reason: "ci_not_passed", text: `CI gave no full pass on ${named}: a check that counts was skipped or did not finish` };
    case "passNotRecorded":
      return { reason: "ci_not_passed", text: `which checks passed on ${named} was not recorded` };
    case "unread":
      return { reason: "unread", text: `what CI says about ${named} is not known` };
    case "none":
      return { reason: "ci_none", text: `no CI has run on ${named}` };
  }
}

interface PullRequestRule {
  shortfall: (pr: Link, base: string) => Omit<RuleShortfall, "rule"> | null;
  /** Met by one commit, so a push undoes it until the pull request is merged */
  restsOnCommit: boolean;
  /** What the write is pinned to, of the links that meet every rule */
  pins: (met: Link[]) => Record<string, unknown>;
}

const PULL_REQUEST_RULE = {
  merged: { shortfall: mergedShortfall, restsOnCommit: false, pins: () => ({ state: "merged" }) },
  ci: { shortfall: ciShortfall, restsOnCommit: true, pins: () => ({ ciPassed: true, ciNotReported: { $ne: true } }) },
} satisfies Partial<Record<ColumnRuleKind, PullRequestRule>>;
type PullRequestRuleKind = keyof typeof PULL_REQUEST_RULE;
const ruleFor = (kind: PullRequestRuleKind): PullRequestRule => PULL_REQUEST_RULE[kind];

export const PULL_REQUEST_RULES = Object.keys(PULL_REQUEST_RULE) as PullRequestRuleKind[];
const isAboutPullRequest = (rule: ColumnRuleKind) => rule in PULL_REQUEST_RULE;
export const needsPullRequest = (missing: RuleShortfall[]): boolean => missing.some(({ rule }) => isAboutPullRequest(rule));

const newestFirst = (one: Link, other: Link) => new Date(other.updatedAt ?? 0).getTime() - new Date(one.updatedAt ?? 0).getTime();

/**
 * An address as it may be stored in a history nobody can edit: somebody may have typed a user name, a
 * password or a token into it. Empty when it cannot be told where such a part ends.
 */
function withoutSecrets(url: string): string {
  if (/[?#][\s\S]*@/.test(url)) return "";
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(url)?.[0] ?? "";
  const address = url.slice(Math.max(scheme.length, url.lastIndexOf("@") + 1)).replace(/[?#][\s\S]*$/, "");
  return scheme || !/^[^/:]+:/.test(address) ? scheme + address : `git@${address}`;
}

function otherRepository(board: RuleBoard, link: Link): string {
  const theirs = parseRemote(repositoryOfPullRequest(withoutSecrets(link.url)));
  const ours = repositoryUrlCandidates(board).map((url) => parseRemote(withoutSecrets(url)));
  const sameHost = ours.every(({ host }) => host === theirs.host);
  const named = ({ host, repo }: ReturnType<typeof parseRemote>) => echo((sameHost || !host ? repo : `${host}/${repo}`) || "an address that cannot be shown");
  const shown = ours.slice(0, 3).map(named).join(", ") + (ours.length > 3 ? ` and ${ours.length - 3} more` : "");
  const where = "(Settings, Integrations)";
  if (ours.length === 0) return `its pull request is in ${named(theirs)}, and this board names no repository ${where}`;
  return `its pull request is in ${named(theirs)}, and this board's ${ours.length === 1 ? "repository is" : "repositories are"} ${shown} ${where}: if it was renamed, update it there${link.provider === "gitlab" ? ", then sync the board" : ""}`;
}

/** One pull request has to meet every rule about one: a merged one beside a green one proves neither */
function judgePullRequests(
  board: RuleBoard,
  { linkedPRs, confirmed = [], asked = [], doubted = [] }: RuledTask,
  rules: PullRequestRuleKind[]
): RuleVerdict["missing"] | { met: Link[]; toAsk?: string } {
  const base = baseBranchOf(board);
  const links = linkedPRs ?? [];
  const own = links.filter((link) => confirmed.includes(link.url) || isOwnPullRequest(board, link.url));
  if (own.length === 0) {
    const shortfall = links.length > 0
      ? { reason: "other_repository" as const, text: otherRepository(board, [...links].sort(newestFirst)[0]) }
      : { reason: "no_pull_request" as const, text: "no pull request is linked to it" };
    return rules.map((rule) => ({ rule, ...shortfall }));
  }
  const judged = [...own].sort(newestFirst).map((link) => ({
    link,
    closed: link.state === "closed",
    missing: rules.flatMap((rule): RuleShortfall[] => {
      const inDoubt = doubted.includes(link.url) && ciVerdict(link) === "passed";
      const shortfall = ruleFor(rule).shortfall(inDoubt ? { ...link, ci: "unknown" } : link, base);
      return shortfall ? [{ rule, ...shortfall }] : [];
    }),
  }));
  const met = judged.filter(({ missing }) => missing.length === 0).map(({ link }) => link);
  if (met.length > 0) {
    const sure = rules.some((rule) => ruleFor(rule).restsOnCommit)
      ? met.filter(({ state, url }) => state === "merged" || asked.includes(url))
      : met;
    return sure.length > 0 ? { met: sure } : { met, toAsk: met[0].url };
  }
  const nearest = judged.reduce((best, next) => {
    if (best.closed !== next.closed) return best.closed ? next : best;
    return next.missing.length < best.missing.length ? next : best;
  });
  return nearest.missing.map((shortfall) => ({ ...shortfall, pullRequest: nearest.link.number }));
}

/**
 * Whether a task may enter a column, by what it will be once the write lands. Only a column with the
 * role done has rules, and only entering it is judged: a task already there stays.
 */
export function judgeRules(board: RuleBoard | null | undefined, column: string, task: RuledTask): RuleVerdict {
  const all = rulesOf(board, column);
  if (!board || all.length === 0) return NO_RULES;
  const wanted = new Set(all.filter(({ categories }) => categories.includes(task.category ?? "")).map(({ rule }) => rule));
  const missing: RuleShortfall[] = [];
  const filter: Record<string, unknown> = { category: task.category ?? null };

  let toAsk: string | undefined;
  const aboutPullRequests = PULL_REQUEST_RULES.filter((rule) => wanted.has(rule));
  if (aboutPullRequests.length > 0) {
    const verdict = judgePullRequests(board, task, aboutPullRequests);
    if ("met" in verdict) {
      toAsk = verdict.toAsk;
      filter.linkedPRs = {
        $elemMatch: {
          url: { $in: verdict.met.map(({ url }) => url) },
          baseBranch: baseBranchOf(board),
          state: { $in: ["open", "merged"] },
          ...Object.assign({}, ...aboutPullRequests.map((rule) => ruleFor(rule).pins(verdict.met))),
        },
      };
    } else missing.push(...verdict);
  }

  if (wanted.has("checklist")) {
    const criteria = task.checklist ?? [];
    const open = criteria.filter(({ done }) => !done).length;
    if (open > 0) {
      const of = criteria.length === 1 ? "its one acceptance criterion is" : `${open} of its ${criteria.length} acceptance criteria ${open === 1 ? "is" : "are"}`;
      missing.push({ rule: "checklist", reason: "unticked", text: `${of} not ticked`, open });
    }
    filter.checklist = { $not: { $elemMatch: { done: { $ne: true } } } };
  }

  return { ruled: true, missing, filter, ...(toAsk && missing.length === 0 ? { toAsk } : {}) };
}

/** What could not be read again just now, and why */
export interface Unread {
  why: string;
  /** `why` in a few words, for a screen */
  short: string;
  /** When moving the task again would read it: now, or once `why` is fixed. Absent when a move reads nothing */
  again?: "now" | "fixed";
  rules: readonly ColumnRuleKind[];
}

/** `why` only when something missing is among what could not be read */
export function asUnread(missing: RuleShortfall[], unread: Unread | null): { missing: RuleShortfall[]; why?: string; short?: string; again?: Unread["again"] } {
  if (!unread || !missing.some(({ rule }) => unread.rules.includes(rule))) return { missing };
  return {
    missing: missing.map((shortfall) => (unread.rules.includes(shortfall.rule) ? { ...shortfall, reason: "unread", known: shortfall.reason } : shortfall)),
    why: unread.why,
    short: unread.short,
    again: unread.again,
  };
}

export const missingText = (missing: RuleShortfall[], unread?: string): string => {
  const said = [...new Set(missing.map(({ text }) => text))];
  const all = said.length > 1 ? `${said.slice(0, -1).join(", ")}, and ${said.at(-1)}` : (said[0] ?? "");
  return unread ? `${all}. This is what the board knew before, and it could not be read again now: ${unread}` : all;
};

export const ruleConflictOf = (board: RuleBoard | null | undefined, column: string, missing: RuleShortfall[]): RuleConflict => ({
  column: { id: column, label: columnFor(board, column)?.label ?? column },
  missing,
});

export const MAX_OVERRIDE_REASON = 500;

const sameRule = (one: IColumnRule, other: IColumnRule) => one.column === other.column && one.rule === other.rule;

type RuleSettingsBoard = RuleBoard & {
  categories?: { name: string }[] | null;
  githubToken?: string | null;
  gitlabToken?: string | null;
};

function cannotBeJudged(board: RuleSettingsBoard, rule: ColumnRuleKind): string | null {
  if (rule === "checklist") return null;
  const urls = repositoryUrlCandidates(board);
  if (urls.length === 0) return "needs a repository: name the board's repository first";
  const providers = urls.map((url) => repositoryProvider({ repositoryUrl: url, gitlabHost: board.gitlabHost }));
  if (providers.includes("github")) return board.githubToken ? null : "needs the board's GitHub token: without one its pull requests cannot be read";
  if (rule === "ci") return "needs a GitHub repository: what CI says about a GitLab merge request is not read";
  if (!providers.includes("gitlab")) return `needs a repository on GitHub or GitLab, and ${echo(projectRepositoryUrl(board))} is on neither`;
  return board.gitlabToken ? null : "needs the board's GitLab token: without one its merge requests cannot be read";
}

/**
 * The whole list of a board's rules, as the settings send it. Whether the board can judge a rule is
 * asked only of one it does not have yet: a token taken away since must not stop every later save.
 */
export function parseColumnRules(input: unknown, board: RuleSettingsBoard): { rules: IColumnRule[] } | { error: string } {
  if (!Array.isArray(input)) return { error: "columnRules must be an array of { column, rule, categories }" };
  const names = (board.categories ?? []).map(({ name }) => name);
  const rules: IColumnRule[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "columnRules entries must be objects" };
    const { column, rule, categories } = raw as Record<string, unknown>;
    const found = typeof column === "string" ? getProjectColumns(board).find(({ id }) => id === column) : undefined;
    if (!found) return { error: `columnRules names a column this board does not have: "${echo(column)}"` };
    if (found.role !== "done") return { error: `"${found.label}" is not a done column, and only a done column has rules` };
    if (!(COLUMN_RULE_KINDS as readonly unknown[]).includes(rule)) {
      return { error: `A column rule must be one of: ${COLUMN_RULE_KINDS.join(", ")}` };
    }
    if (!Array.isArray(categories) || categories.length === 0) {
      return { error: `The rule "${rule}" of "${found.label}" must name at least one category` };
    }
    const unknown = categories.find((name) => !names.includes(name as string));
    if (unknown !== undefined) return { error: `columnRules names a category this board does not have: "${echo(unknown)}"` };
    const next: IColumnRule = { column: found.id, rule: rule as ColumnRuleKind, categories: [...new Set(categories as string[])] };
    if (rules.some((one) => sameRule(one, next))) return { error: `"${found.label}" has the rule "${next.rule}" twice: put its categories in one` };
    if (!(board.columnRules ?? []).some((one) => sameRule(one, next))) {
      const problem = cannotBeJudged(board, next.rule);
      if (problem) return { error: `The rule "${next.rule}" ${problem}` };
    }
    rules.push(next);
  }
  return { rules };
}

/** Whether something a rule asked for before is no longer asked for */
export function weakensRules(before: IColumnRule[] | null | undefined, after: IColumnRule[]): boolean {
  return (before ?? []).some((rule) => {
    const kept = after.find((one) => sameRule(one, rule));
    return !kept || rule.categories.some((name) => !kept.categories.includes(name));
  });
}

export function describeRuleChanges(board: RuleBoard, before: IColumnRule[] | null | undefined, after: IColumnRule[]): string[] {
  const was = before ?? [];
  const shown = (rule?: IColumnRule) => (rule ? rule.categories.join(", ") : "none");
  return [...was, ...after.filter((rule) => !was.some((one) => sameRule(one, rule)))].flatMap((rule) => {
    const [then, now] = [shown(was.find((one) => sameRule(one, rule))), shown(after.find((one) => sameRule(one, rule)))];
    return then === now ? [] : [`${columnFor(board, rule.column)?.label ?? rule.column} · ${COLUMN_RULE_LABELS[rule.rule]}: ${then} → ${now}`];
  });
}
