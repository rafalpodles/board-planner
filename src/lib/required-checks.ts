/** A check the base branch will not merge without. `appId` is null when any app may report it. */
export interface RequiredCheck {
  name: string;
  appId: number | null;
}

/** Asks GitHub for a path under `/repos/{owner}/{repo}/` and throws when it is refused. */
type Ask = (path: string) => Promise<unknown>;

const RULES_PAGE = 100;

// Everything else a ruleset can ask for may be one more check with no name here (`workflows`,
// `code_scanning`, a type GitHub adds later), so a branch with one is not judged by the named checks alone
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
]);

/**
 * The checks each base branch of one repository requires, each branch asked about once. Empty when it
 * requires none and when the whole list could not be read: both leave a commit judged by every check on it.
 */
export function requiredChecksReader(ask: Ask): (branch: string | null) => Promise<RequiredCheck[]> {
  const asked = new Map<string, Promise<RequiredCheck[]>>();
  return async (branch) => {
    if (!branch) return [];
    const answer = asked.get(branch) ?? readRequiredChecks(ask, branch);
    asked.set(branch, answer);
    return answer;
  };
}

async function readRequiredChecks(ask: Ask, branch: string): Promise<RequiredCheck[]> {
  const name = encodeURIComponent(branch);
  try {
    const byRulesets = fromRulesets(await ask(`rules/branches/${name}?per_page=${RULES_PAGE}`));
    if (!byRulesets) return [];
    const byProtection = fromProtection(await ask(`branches/${name}`));
    return byProtection ? [...byRulesets, ...byProtection] : [];
  } catch {
    return [];
  }
}

function fromRulesets(body: unknown): RequiredCheck[] | null {
  if (!Array.isArray(body) || body.length >= RULES_PAGE) return null;
  const required: RequiredCheck[] = [];
  for (const rule of body) {
    if (rule?.type !== "required_status_checks") {
      if (!RULES_WITHOUT_CHECKS.has(rule?.type)) return null;
      continue;
    }
    const checks = named(rule.parameters?.required_status_checks, "integration_id");
    if (!checks) return null;
    required.push(...checks);
  }
  return required;
}

/** Classic branch protection, from the branch itself: its own endpoint needs Administration access. */
function fromProtection(body: unknown): RequiredCheck[] | null {
  const branch = body as {
    protected?: boolean;
    protection?: { required_status_checks?: { contexts?: unknown; checks?: unknown } };
  } | null;
  const required = branch?.protection?.required_status_checks;
  if (!required) return branch?.protected === false ? [] : null;
  const checks = named(required.checks ?? [], "app_id");
  const contexts = required.contexts ?? [];
  if (!checks || !Array.isArray(contexts) || !contexts.every((context) => typeof context === "string")) return null;
  const withoutApp = contexts.filter((context) => !checks.some((check) => check.name === context));
  return [...checks, ...withoutApp.map((name) => ({ name, appId: null }))];
}

function named(list: unknown, app: "integration_id" | "app_id"): RequiredCheck[] | null {
  if (!Array.isArray(list) || !list.every((check) => typeof check?.context === "string")) return null;
  return list.map((check) => ({ name: check.context, appId: check[app] > 0 ? check[app] : null }));
}
