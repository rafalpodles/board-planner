/** A check the base branch will not merge without. `appId` is null when any app may report it. */
export interface RequiredCheck {
  name: string;
  appId: number | null;
}

export interface RequiredChecks {
  checks: RequiredCheck[];
  /** The branch requires, or may require, something that is not among `checks`. */
  partial: boolean;
}

/** Asks GitHub for a path under `/repos/{owner}/{repo}/` and throws when it is refused. */
type Ask = (path: string) => Promise<unknown>;

const RULES_PAGE = 100;

/** How old a list may be for a caller GitHub sends one event after another to; the sync reads it anew at this pace. */
export const RECENT_LIST_MS = 5 * 60 * 1000;
const recentLists = new Map<string, { readAt: number; list: RequiredChecks }>();
const isRecent = ({ readAt }: { readAt: number }) => Date.now() - readAt < RECENT_LIST_MS;

function remember(key: string, readAt: number, list: RequiredChecks) {
  for (const [old, kept] of recentLists) if (!isRecent(kept)) recentLists.delete(old);
  recentLists.set(key, { readAt, list });
}

// Any other type may be one more check with no name here: `workflows`, `code_scanning`, one GitHub adds later
const RULES_WITHOUT_CHECKS = new Set([
  "creation",
  "update",
  "deletion",
  "required_linear_history",
  "merge_queue",
  "required_signatures",
  "pull_request",
  "non_fast_forward",
  "commit_message_pattern",
  "commit_author_email_pattern",
  "committer_email_pattern",
  "branch_name_pattern",
  "tag_name_pattern",
  "file_path_restriction",
  "max_file_path_length",
  "file_extension_restriction",
  "max_file_size",
  "copilot_code_review",
  "repository_create",
  "repository_delete",
  "repository_transfer",
  "repository_visibility",
]);

/**
 * What each base branch of one repository requires, each branch asked about once. Null when GitHub gave no
 * answer this time; an answer it will keep giving, such as no access, leaves the list partial instead.
 *
 * With `recent` every list read is kept for whoever names the same `source` and would `accept` it. The source
 * must tell tokens apart, since what one may read another may not.
 */
export function requiredChecksReader(
  ask: Ask,
  isLasting: (refusal: unknown) => boolean,
  recent?: { source: string; accept: boolean }
): (branch: string | null) => Promise<RequiredChecks | null> {
  const asked = new Map<string, Promise<RequiredChecks | null>>();
  const part = async (path: string, read: (body: unknown) => RequiredChecks) => {
    try {
      return read(await ask(path));
    } catch (refusal) {
      return isLasting(refusal) ? UNREADABLE : null;
    }
  };
  const readBranch = async (branch: string) => {
    const key = recent && `${recent.source} ${branch}`;
    const kept = key && recent.accept && recentLists.get(key);
    if (kept && isRecent(kept)) return kept.list;
    const readAt = Date.now();
    const name = encodeURIComponent(branch);
    const byRulesets = await part(`rules/branches/${name}?per_page=${RULES_PAGE}`, fromRulesets);
    const byProtection = byRulesets && (await part(`branches/${name}`, fromProtection));
    if (!byProtection) return null;
    const list = together([byRulesets, byProtection]);
    if (key) remember(key, readAt, list);
    return list;
  };
  return async (branch) => {
    if (!branch) return UNREADABLE;
    const answer = asked.get(branch) ?? readBranch(branch);
    asked.set(branch, answer);
    return answer;
  };
}

const UNREADABLE: RequiredChecks = { checks: [], partial: true };

const together = (parts: RequiredChecks[]): RequiredChecks => ({
  checks: parts.flatMap(({ checks }) => checks),
  partial: parts.some(({ partial }) => partial),
});

function fromRulesets(body: unknown): RequiredChecks {
  if (!Array.isArray(body)) return UNREADABLE;
  const rules = body.map((rule) =>
    rule?.type === "required_status_checks"
      ? named(rule.parameters?.required_status_checks, "integration_id")
      : { checks: [], partial: !RULES_WITHOUT_CHECKS.has(rule?.type) }
  );
  return together([...rules, { checks: [], partial: body.length >= RULES_PAGE }]);
}

/** Classic branch protection, from the branch itself: its own endpoint needs Administration access. */
function fromProtection(body: unknown): RequiredChecks {
  const branch = body as {
    protected?: boolean;
    protection?: { required_status_checks?: { contexts?: unknown; checks?: unknown } };
  } | null;
  const required = branch?.protection?.required_status_checks;
  if (!required) return { checks: [], partial: branch?.protected !== false };
  const byApp = named(required.checks ?? [], "app_id");
  const contexts = required.contexts ?? [];
  if (!Array.isArray(contexts)) return { ...byApp, partial: true };
  const withoutApp = contexts.filter((context) => !byApp.checks.some((check) => check.name === context));
  return together([byApp, named(withoutApp.map((context) => ({ context })), "app_id")]);
}

function named(list: unknown, app: "integration_id" | "app_id"): RequiredChecks {
  if (!Array.isArray(list)) return UNREADABLE;
  const readable = list.filter((check) => typeof check?.context === "string");
  return {
    checks: readable.map((check) => ({ name: check.context, appId: check[app] > 0 ? check[app] : null })),
    partial: readable.length < list.length,
  };
}
