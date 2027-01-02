import { COLUMN_RULE_KINDS } from "@/types";
import type { ColumnRuleKind, IColumnRule, ILinkedPR, RuleConflict, RuleShortfall } from "@/types";
import { approvalOf, isCurrent, type GivenApproval } from "@/lib/approval";
import { ciVerdict, type CiResult } from "@/lib/ci-verdict";
import { columnFor, getProjectColumns, roleOf, type AnyColumn } from "@/lib/columns";
import { echo } from "@/lib/echo";
import { parseRemote, prUrlNamesProjectRepo, repositoryOfPullRequest } from "@/lib/repo-match";
import { pullRequestNumber } from "@/lib/review-row";
import { projectRepositoryUrl, repositoryProvider, repositoryUrlCandidates, type RepositoryFields } from "@/lib/repository";
import { PROJECT_POLICY_DEFAULTS } from "@/lib/worker-policy";

/** What a board has to be read with to judge its rules */
export const RULE_PATHS = "columns columnRules repositoryUrl repositories githubRepo gitlabRepo gitlabHost worker.policy.baseBranch";

export const COLUMN_RULE_LABELS: Record<ColumnRuleKind, string> = {
  merged: "Pull Request Merged",
  ci: "CI Green",
  approved: "Approved by a Person",
  checklist: "Acceptance Criteria Ticked",
};

export type RuleBoard = RepositoryFields & {
  columns?: AnyColumn[] | null;
  columnRules?: IColumnRule[] | null;
  worker?: { policy?: { baseBranch?: string } } | null;
};

type Link = Pick<ILinkedPR, "number" | "state" | "url"> &
  Partial<Pick<ILinkedPR, "provider" | "ci" | "ciLabel" | "ciNotReported" | "ciPassed" | "ciDoubted" | "baseBranch" | "updatedAt" | "headSha">> &
  Pick<CiResult, "ciReadAt">;

export interface RuledTask {
  category?: string;
  linkedPRs?: Link[] | null;
  checklist?: { done?: boolean }[] | null;
  /** Links GitHub has just answered for from the board's own repository, which was renamed since one of them was written */
  confirmed?: readonly string[];
  /** Links already asked about in this move, whether or not there was an answer */
  asked?: readonly string[];
  /** Links a newer run may speak for, while GitHub has not said so in this move */
  doubted?: { has(url: string): boolean };
  /** Approvals of its pull requests, read only for a column that asks for one (`withApprovals`) */
  approvals?: readonly GivenApproval[];
}

export interface RuleVerdict {
  /** Whether the column has rules at all, for any category: then the filter below goes into the write */
  ruled: boolean;
  missing: RuleShortfall[];
  /** What the verdict rested on, for the write itself: a pull request read green a moment ago may be red by then */
  filter: Record<string, unknown>;
  /** The open pull request that lets the task in by what is stored about its latest commit: there may be a newer one */
  toAsk?: string;
  /** `missing` is only the approval of a commit nobody has confirmed to be the latest: asking again what was asked just now adds nothing */
  unconfirmed?: true;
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
  const named = `its pull request ${pullRequestNumber(pr)}`;
  if (pr.state === "closed") return { reason: "closed", text: `${named} was closed without being merged` };
  if (!pr.baseBranch) return { reason: "unread", text: `which branch ${named} goes into is not known` };
  if (pr.baseBranch !== base) return { reason: "other_branch", text: `${named} goes into ${echo(pr.baseBranch)}, not ${base} (the base branch in Settings, Workers)`, baseBranch: base };
  return pr.state === "merged" ? null : { reason: "not_merged", text: `${named} is not merged into ${base} yet` };
}

function ciShortfall(pr: Link, base: string): Omit<RuleShortfall, "rule"> | null {
  const where = mergedShortfall(pr, base);
  if (where && where.reason !== "not_merged") return where;
  const named = `its pull request ${pullRequestNumber(pr)}`;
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

const WHERE_TO_APPROVE = "a person approves it on the task, under Linked Work";

function approvedShortfall(pr: Link, base: string, approval: GivenApproval | null): Omit<RuleShortfall, "rule"> | null {
  const where = mergedShortfall(pr, base);
  if (where && where.reason !== "not_merged") return where;
  const named = `its pull request ${pullRequestNumber(pr)}`;
  if (!pr.headSha) return { reason: "unread", text: `the latest commit of ${named} is not known` };
  if (!approval) return { reason: "not_approved", text: `nobody has approved ${named} on this board: ${WHERE_TO_APPROVE}` };
  if (isCurrent(approval, pr)) return null;
  const since =
    approval.commit === pr.headSha
      ? `was approved for going into ${echo(approval.baseBranch)}, and it goes into ${echo(pr.baseBranch)} now`
      : "was approved, and there are new commits since";
  return { reason: "approval_out_of_date", text: `${named} ${since}: ${WHERE_TO_APPROVE}` };
}

const numberOf = ({ number, provider }: Link) => ({ pullRequest: number, ...(provider === "gitlab" ? { provider } : {}) });

const unconfirmedApproval = (pr: Link): RuleShortfall => ({
  rule: "approved",
  reason: "unread",
  text: `its pull request ${pullRequestNumber(pr)} was approved, and whether there are new commits since is not known`,
  ...numberOf(pr),
});

interface PullRequestRule {
  shortfall: (pr: Link, base: string, approval: GivenApproval | null) => Omit<RuleShortfall, "rule"> | null;
  /** Met by one commit, so a push undoes it until the pull request is merged */
  restsOnCommit: boolean;
  /** What the write is pinned to, of the links that meet every rule */
  pins: (met: Link[]) => Record<string, unknown>;
}

const PULL_REQUEST_RULE = {
  merged: { shortfall: mergedShortfall, restsOnCommit: false, pins: () => ({ state: "merged" }) },
  ci: { shortfall: ciShortfall, restsOnCommit: true, pins: () => ({ ciPassed: true, ciNotReported: { $ne: true }, ciDoubted: { $ne: true } }) },
  approved: { shortfall: approvedShortfall, restsOnCommit: true, pins: (met) => ({ headSha: { $in: met.map(({ headSha }) => headSha) } }) },
} satisfies Partial<Record<ColumnRuleKind, PullRequestRule>>;
type PullRequestRuleKind = keyof typeof PULL_REQUEST_RULE;
const ruleFor = (kind: PullRequestRuleKind): PullRequestRule => PULL_REQUEST_RULE[kind];

export const PULL_REQUEST_RULES = Object.keys(PULL_REQUEST_RULE) as PullRequestRuleKind[];
/** Nobody having approved it is the board's own knowledge, and asking its host again would not change it */
const isReadable = ({ rule, reason }: RuleShortfall, rules: readonly ColumnRuleKind[]) => reason !== "not_approved" && rules.includes(rule);
export const needsPullRequest = (missing: RuleShortfall[]): boolean => missing.some((shortfall) => isReadable(shortfall, PULL_REQUEST_RULES));

/**
 * For a task on its way to a done column that asks for an approval: the pull requests of which one approved
 * is enough, since one has to meet every rule. Undefined when no other column than its own asks.
 */
export function approvalAsked(
  board: RuleBoard | null | undefined,
  { category = "", status, linkedPRs }: { category?: string; status: string; linkedPRs?: readonly Omit<Link, "updatedAt">[] | null }
): string[] | undefined {
  const rules = (board?.columnRules ?? []).filter(
    ({ column, categories }) => column !== status && categories.includes(category) && roleOf(board, column) === "done"
  );
  const asking = rules.filter(({ rule }) => rule === "approved").map(({ column }) => column);
  if (!board || asking.length === 0) return undefined;
  const wanted = PULL_REQUEST_RULES.filter((kind) => rules.some(({ column, rule }) => rule === kind && asking.includes(column)));
  const base = baseBranchOf(board);
  const onceApproved = ({ url, headSha, baseBranch }: Omit<Link, "updatedAt">) => ({ pullRequest: "", url, commit: headSha ?? "", baseBranch, approvedAt: new Date(0) });
  return (linkedPRs ?? [])
    .filter((link) => isOwnPullRequest(board, link.url) && wanted.every((kind) => !ruleFor(kind).shortfall(link, base, onceApproved(link))))
    .map(({ url }) => url);
}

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

/** One pull request has to meet every rule about one: a merged one beside a green or an approved one proves neither */
function judgePullRequests(
  board: RuleBoard,
  { linkedPRs, confirmed = [], asked = [], doubted, approvals = [] }: RuledTask,
  rules: PullRequestRuleKind[]
): RuleVerdict["missing"] | { met: Link[]; toAsk?: Link } {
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
      const known = doubted?.has(link.url) ? { ...link, ciDoubted: true } : link;
      const shortfall = ruleFor(rule).shortfall(known, base, approvalOf(board, link, approvals));
      return shortfall ? [{ rule, ...shortfall }] : [];
    }),
  }));
  const met = judged.filter(({ missing }) => missing.length === 0).map(({ link }) => link);
  if (met.length > 0) {
    const sure = rules.some((rule) => ruleFor(rule).restsOnCommit)
      ? met.filter(({ state, url }) => state === "merged" || asked.includes(url))
      : met;
    return sure.length > 0 ? { met: sure } : { met, toAsk: met[0] };
  }
  const nearest = judged.reduce((best, next) => {
    if (best.closed !== next.closed) return best.closed ? next : best;
    return next.missing.length < best.missing.length ? next : best;
  });
  return nearest.missing.map((shortfall) => ({ ...shortfall, ...numberOf(nearest.link) }));
}

/**
 * Whether a task may enter a column, by what it will be once the write lands. Only a column with the
 * role done has rules, and only entering it is judged: a task already there stays.
 *
 * An approval is a person's word about one commit. So unless `byPerson`, one that is only stored is
 * missing until the task's `confirmed` says that the host named the same commit just now.
 */
export function judgeRules(board: RuleBoard | null | undefined, column: string, task: RuledTask, { byPerson = false }: { byPerson?: boolean } = {}): RuleVerdict {
  const all = rulesOf(board, column);
  if (!board || all.length === 0) return NO_RULES;
  const wanted = new Set(all.filter(({ categories }) => categories.includes(task.category ?? "")).map(({ rule }) => rule));
  const missing: RuleShortfall[] = [];
  const filter: Record<string, unknown> = { category: task.category ?? null };

  let toAsk: Link | undefined;
  let unsure: Link | undefined;
  const aboutPullRequests = PULL_REQUEST_RULES.filter((rule) => wanted.has(rule));
  if (aboutPullRequests.length > 0) {
    const verdict = judgePullRequests(board, task, aboutPullRequests);
    if ("met" in verdict) {
      toAsk = verdict.toAsk;
      const sure = ({ state, url }: Link) => state === "merged" || task.confirmed?.includes(url);
      if (!byPerson && wanted.has("approved") && !verdict.met.some(sure)) unsure = toAsk ?? verdict.met[0];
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

  if (missing.length > 0) return { ruled: true, missing, filter };
  return {
    ruled: true,
    missing: unsure ? [unconfirmedApproval(unsure)] : [],
    filter,
    ...(toAsk ? { toAsk: toAsk.url } : {}),
    ...(unsure ? { unconfirmed: true } : {}),
  };
}

/** What could not be read again just now, and why */
export interface Unread {
  why: string;
  /** `why` in a few words, for a screen */
  short: string;
  /** When moving the task again would read it: now, or once `why` is fixed. Absent when a move reads nothing */
  again?: "now" | "fixed";
  /** Nobody has to fix it: the host is busy or out of order, and it passes */
  passes?: true;
  rules: readonly ColumnRuleKind[];
}

/** `why` only when something missing is among what could not be read */
export function asUnread(missing: RuleShortfall[], unread: Unread | null): { missing: RuleShortfall[]; why?: string; short?: string; again?: Unread["again"] } {
  if (!unread || !missing.some((shortfall) => isReadable(shortfall, unread.rules))) return { missing };
  return {
    missing: missing.map((shortfall) => (isReadable(shortfall, unread.rules) ? { ...shortfall, reason: "unread", known: shortfall.reason } : shortfall)),
    why: unread.why,
    short: unread.short,
    again: unread.again,
  };
}

export const missingText = (missing: RuleShortfall[], unread?: string): string => {
  const whereToApproveLast = [...missing].sort((one, other) => Number(one.rule === "approved") - Number(other.rule === "approved"));
  const said = [...new Set(whereToApproveLast.map(({ text }) => text))];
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

/** What a board lacks for a rule to be judged on it */
export type RuleObstacle = "repository" | "known_host" | "github" | "github_token" | "gitlab_token";

/** `instanceGithubWeb` from a browser, which cannot read the instance's own (`ApiProject.githubWebBase`) */
export function ruleObstacle(board: RuleSettingsBoard, rule: ColumnRuleKind, instanceGithubWeb?: string): RuleObstacle | null {
  if (rule === "checklist") return null;
  const urls = repositoryUrlCandidates(board);
  if (urls.length === 0) return "repository";
  const providers = urls.map((url) => repositoryProvider({ repositoryUrl: url, gitlabHost: board.gitlabHost }, instanceGithubWeb));
  if (providers.includes("github")) return board.githubToken ? null : "github_token";
  if (rule === "ci") return "github";
  if (!providers.includes("gitlab")) return "known_host";
  return board.gitlabToken ? null : "gitlab_token";
}

const OBSTACLES: Record<RuleObstacle, (board: RuleSettingsBoard) => string> = {
  repository: () => "needs a repository: name the board's repository first",
  known_host: (board) => `needs a repository on GitHub or GitLab, and ${echo(projectRepositoryUrl(board))} is on neither`,
  github: () => "needs a GitHub repository: what CI says about a GitLab merge request is not read",
  github_token: () => "needs the board's GitHub token: without one its pull requests cannot be read",
  gitlab_token: () => "needs the board's GitLab token: without one its merge requests cannot be read",
};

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
      const obstacle = ruleObstacle(board, next.rule);
      if (obstacle) return { error: `The rule "${next.rule}" ${OBSTACLES[obstacle](board)}` };
    }
    rules.push(next);
  }
  return { rules };
}

const asText = (rule: Partial<IColumnRule> | null) => JSON.stringify([rule?.column, rule?.rule, Array.isArray(rule?.categories) ? [...rule.categories].sort() : []]);

/** The same rules for the same categories, in whatever order; `one` as a client sent it */
export const sameRules = (one: unknown, other: IColumnRule[] | null | undefined): boolean =>
  JSON.stringify((Array.isArray(one) ? one : []).map(asText).sort()) === JSON.stringify((other ?? []).map(asText).sort());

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
