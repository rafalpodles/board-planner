import { escapeRegex } from "./escape-regex";
import { safeUrl } from "./email-template";
import { githubApiBase, githubGraphqlUrl } from "./github-host";
import { BlockedDestinationError, MAX_RESPONSE_BYTES, readBoundedJson, readBoundedText, safeFetch } from "@/lib/safe-fetch";
import { type RequiredChecks, requiredChecksReader } from "./required-checks";
import { isRunOf, type Run, withFailures, withoutReplaced } from "./workflow-reruns";
import type { FailedCheck, FailedOnCommit } from "@/types";

/**
 * Every GitHub call goes through `safeFetch`, which re-checks the destination at each redirect hop
 * and refuses a private address — the same guard `gitlab.ts` has always used.
 *
 * It was not needed while the host was the literal `api.github.com`, and making that injectable is
 * what removed the reason: an operator with a typo, or a corporate proxy, now decides where a
 * project's token is sent. The loopback carve-out is the one `pm/mcp-client.ts` already makes, on the
 * same condition — it is what lets `e2e/github-stub.mjs` be reachable at all, and production
 * refuses it.
 */
export const allowLoopbackIn = (env = process.env.NODE_ENV) => env !== "production";
export const GITHUB_DESTINATION = { allowLoopback: allowLoopbackIn() };

interface GitHubPR {
  number: number;
  title: string;
  state: "open" | "closed";
  html_url: string;
  merged_at: string | null;
  head: { ref: string; sha?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string };
  draft?: boolean;
  updated_at: string;
}

// Injectable for the same reason OPENROUTER_BASE_URL is: with api.github.com written into the URL
// the sync was the one integration no browser test could drive, so `e2e/seed.ts` planted its
// results by hand instead. Read per call, never per project — an operator sets where GitHub is,
// and a project naming its own host would be a request forgery with a token attached.
const API_BASE = githubApiBase;

/**
 * What continuous integration says about a pull request's head commit.
 *
 * `unknown` is not a state GitHub reports: it is what this instance says when it has not read the
 * checks — because the request failed, or because the pull request was past the cap and nobody
 * asked. Distinct from `none` on purpose: "nothing has run" and "we have not looked" send a reader
 * to different places, and collapsing them is how an instance that cannot reach GitHub reads as a
 * board where no build ever ran.
 *
 * Narrower than it sounds, and worth saying so: a token so broken that the pull-request listing
 * fails never reaches this state at all, because the sync throws before any link is written and
 * the badges keep whatever the last good sync stored.
 */
export type CiState = "none" | "running" | "success" | "failure" | "unknown";

export interface PullRequestChecks {
  ci: CiState;
  /** The check that decided the state, for the badge's tooltip. */
  ciLabel: string | null;
  /** That check's own page. Whoever posts a commit status names its address, so only http(s) is kept. */
  ciUrl: string | null;
  /**
   * Something ran and passed, and nothing else is open. The badge calls a commit whose every check was
   * skipped a `success`, because nothing blocks it; that is not evidence of a pass, and this says so.
   * Where the base branch requires checks, only those are counted.
   */
  ciPassed: boolean;
  /** `ciLabel` is required and has not reported, which `running` alone would call started. */
  ciNotReported?: boolean;
}

/** A read permission the project's token lacks, in the two halves GitHub splits CI results into. */
export type CiAccess = "checks" | "statuses";

export interface CommitChecks extends PullRequestChecks {
  /** When GitHub was asked; null when it refused the token, was out of requests or did not say what is
   *  required, so a merged commit keeps its one look. */
  ciReadAt: Date | null;
  /** What GitHub refused this token, `[]` when it refused nothing, absent when it gave no clear answer. */
  missingAccess?: CiAccess[];
  /** GitHub did not say this time what the base branch requires, so what was stored stands. */
  requirementsUnread?: boolean;
  /** GitHub did not say which workflow ran, and `ci` is `unknown` because its answer could change the result. */
  workflowsUnread?: "refused" | "failed";
  /** What the answer was judged from. Absent where GitHub refused part of it or did not say what is required. */
  reports?: CommitReports;
}

/** What speaks for a commit, whoever reported it: a run that a newer one of its workflow replaced is not here, unless it failed and the newer one skipped its job. */
export interface CommitReports {
  runs: CheckRun[];
  status: CommitStatus | null;
  required: RequiredChecks;
  complete: boolean;
}

export interface CheckRun extends Run {
  id?: number;
  started_at?: string | null;
  completed_at?: string | null;
  html_url?: string | null;
}

export interface CommitStatus {
  total_count?: number;
  state: "success" | "pending" | "failure" | "error" | string;
  statuses: { context: string; state: string; target_url?: string | null; updated_at?: string }[];
}

export const MAX_CHECK_URL = 2048;

function checkPage(address: string | null | undefined): string | null {
  const url = safeUrl(address ?? undefined);
  return url && url.length <= MAX_CHECK_URL ? url : null;
}

const byRun = (run: CheckRun) => ({ ciLabel: run.name, ciUrl: checkPage(run.html_url) });
const byStatus = (status?: CommitStatus["statuses"][number]) => ({
  ciLabel: status?.context ?? null,
  ciUrl: checkPage(status?.target_url),
});

// A conclusion that means the commit did not pass. `cancelled` and `timed_out` belong here rather
// than with the neutral ones: GitHub's own merge box blocks on them, and a build somebody stopped
// is not a build that succeeded.
const FAILING = new Set(["failure", "timed_out", "action_required", "cancelled", "startup_failure"]);
// Ran, decided nothing, blocks nothing. A workflow whose every job was skipped is the ordinary
// case here — a path filter that did not match — and reading that as a failure would paint most
// documentation pull requests red.
const NEUTRAL = new Set(["neutral", "skipped", "stale"]);
// What GitHub's own required checks accept. `stale` is a run GitHub gave up waiting for, so it never
// failed and never passed.
const ACCEPTED = new Set(["success", "neutral", "skipped"]);
const isAccepted = (run: Pick<CheckRun, "conclusion">) => ACCEPTED.has(run.conclusion ?? "");

// A key stored before BP-401 constrained the format may still be one like "C(", which must not
// blow up the matcher
export { escapeRegex };

/**
 * The pattern that finds a task key in a branch name or a title, shared with GitLab so the two
 * providers cannot drift apart — they were separate copies of the same regex, and the hole below
 * was in both.
 *
 * The lookbehind is the hole: without it the key is found inside a longer word, so a branch named
 * `feat/websubp-99` contains `bp-99` and was read as task 99. A two-letter key makes that easy,
 * and this board's key is two letters. Since a sync now removes a link the round contradicts, a matcher
 * false negative deletes a correct link rather than merely adding a wrong one (BP-611).
 *
 * A lookbehind rather than a consumed character, so the digits stay group 1.
 */
function projectKeyPattern(keys: string[]): RegExp {
  return new RegExp(`(?<![A-Za-z0-9])(?:${keys.map(escapeRegex).join("|")})[- ](\\d+)`, "i");
}

/** `fix: a sync round (BP-628, BP-631)`: two or more keys in round brackets closing a title, and nothing else in them. */
function closingKeyList(keys: string[]): RegExp {
  const key = `(?:${keys.map(escapeRegex).join("|")})-\\d+`;
  return new RegExp(`\\((${key}(?:(?:\\s*[,&]\\s*(?:and\\s+)?|\\s+(?:and\\s+)?)${key})+)\\)\\s*$`, "i");
}

/**
 * The tasks a branch and a title name: the first key in the branch, else the first in the title,
 * and every key in a list closing the title (BP-635).
 *
 * A branch is written once, by whoever started the work, while a title is edited freely afterwards
 * (BP-611). So once a branch names a task, a title adds another only through that list:
 * `follow-up to BP-12`, a version, and a task title the worker copies that ends in `(BP-293)` all
 * carry keys nobody meant as a link, and a link cannot be taken off by hand.
 */
export function taskNumbersIn(keys: string[], branch: string, title: string): number[] {
  const pattern = projectKeyPattern(keys);
  const first = branch.match(pattern) ?? title.match(pattern);
  if (!first) return [];
  const list = title.match(closingKeyList(keys))?.[1] ?? "";
  const listed = [...list.matchAll(new RegExp(pattern, "gi"))];
  return [...new Set([first, ...listed].map((match) => parseInt(match[1], 10)))];
}

export interface ParsedPR {
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  url: string;
  mergedAt: Date | null;
  updatedAt: Date;
  matchedTaskNumbers: number[];
  /** The head commit, which is what checks are attached to. Absent on a pull request GitHub answered without one. */
  headSha: string | null;
  baseBranch: string | null;
  draft: boolean;
  /** `owner/name` the head came from. Null is "unknown or deleted", never "the same repository". */
  headRepository: string | null;
  headBranch: string | null;
}

/**
 * Fetch PRs from GitHub API (open + recently closed).
 */
export async function fetchPullRequests(
  owner: string,
  repo: string,
  token: string
): Promise<GitHubPR[]> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
  };

  const [openPRs, closedPRs] = await Promise.all([
    fetchPage(`${API_BASE()}/repos/${owner}/${repo}/pulls?state=open&per_page=100`, headers),
    fetchPage(
      `${API_BASE()}/repos/${owner}/${repo}/pulls?state=closed&per_page=30&sort=updated&direction=desc`,
      headers
    ),
  ]);

  return [...openPRs, ...closedPRs];
}

export async function fetchPullRequest(
  owner: string,
  repo: string,
  number: number,
  token: string
): Promise<Omit<ParsedPR, "matchedTaskNumbers">> {
  return described(await fetchPull(owner, repo, number, token));
}

/** One pull request in the shape the listing gives it, for a round that is about this one alone. */
export function fetchPull(owner: string, repo: string, number: number, token: string): Promise<GitHubPR> {
  return fetchPage<GitHubPR>(`${API_BASE()}/repos/${owner}/${repo}/pulls/${number}`, headersFor(token));
}

export interface MergedPullRequest {
  title: string;
  url: string;
  mergedAt: string;
}

const MERGED_PAGES = 5;

/**
 * Every pull request merged between two days, by GitHub's search rather than the recent-activity listing,
 * which holds only the latest few. `complete` is false when there were more than five pages of them.
 */
export async function fetchMergedPullRequests(
  owner: string,
  repo: string,
  token: string,
  from: Date,
  to: Date
): Promise<{ pulls: MergedPullRequest[]; complete: boolean }> {
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` };
  const range = `${from.toISOString().slice(0, 10)}..${to.toISOString().slice(0, 10)}`;
  const q = encodeURIComponent(`repo:${owner}/${repo} is:pr is:merged merged:${range}`);
  const pulls: MergedPullRequest[] = [];
  let total = 0;
  let partial = false;
  for (let page = 1; page <= MERGED_PAGES; page++) {
    const res = await safeFetch(
      `${API_BASE()}/search/issues?q=${q}&per_page=100&page=${page}`,
      { headers, signal: AbortSignal.timeout(15000) },
      GITHUB_DESTINATION
    );
    if (!res.ok) throw await refusal(res);
    const body = (await readBoundedJson(res, MAX_RESPONSE_BYTES)) as {
      total_count?: number;
      incomplete_results?: boolean;
      items?: { title: string; html_url: string; pull_request?: { merged_at?: string | null } }[];
    };
    total = body.total_count ?? 0;
    // GitHub's search can time out and answer with part of the result, and says so
    if (body.incomplete_results) partial = true;
    const items = body.items ?? [];
    for (const item of items) {
      if (item.pull_request?.merged_at) pulls.push({ title: item.title, url: item.html_url, mergedAt: item.pull_request.merged_at });
    }
    if (items.length < 100 || pulls.length >= total) break;
  }
  return { pulls, complete: !partial && pulls.length >= total };
}

async function fetchPage<T = GitHubPR[]>(url: string, headers: Record<string, string>): Promise<T> {
  const res = await safeFetch(
    url,
    { headers, signal: AbortSignal.timeout(15000) },
    GITHUB_DESTINATION
  );
  if (!res.ok) throw await refusal(res);
  return readBoundedJson(res, MAX_RESPONSE_BYTES);
}

/**
 * What GitHub said, as an error a person may be shown.
 *
 * The status and nothing else. The body used to travel in the message and the message now reaches
 * a toast — and the body is written by whatever host `GITHUB_API_BASE_URL` names, which is handed
 * an `Authorization` header. A server that echoes its request would put the project's token on
 * somebody's screen. It goes to the log, which is where a diagnosis belongs.
 *
 * A rate limit is named rather than left as "403", because it is the one refusal where the answer
 * is to wait rather than to check the token.
 */
export async function refusal(res: Response, perCommit = false): Promise<Error> {
  // Bounded, not `res.text()`: a host answering an error with a multi-gigabyte body would exhaust
  // the container while being politely refused, and nothing in the log would look like an attack
  // (BP-317, which is why `readBoundedText` exists).
  const body = await readBoundedText(res, 4096).catch(() => "");
  // `warn` for a per-commit call: a repository where one of the two check endpoints refuses
  // systematically produces a line per pull request per tick — up to 240 an hour on one project —
  // and drowning the log is its own outage. The pull-request listing keeps `error`, because it
  // fails once per sync and takes the whole sync down with it.
  // A rejected token is recorded on the project and reported once by whoever records it (BP-1108)
  if (res.status !== 401) {
    (perCommit ? console.warn : console.error)(`GitHub API ${res.status}: ${body.slice(0, 500)}`);
  }

  const limited = rateLimit(res, body);
  // "account", not "token": the limit is counted per GitHub account, so the branch that burnt it
  // is often a different board using the same person's credential. Saying "this token" sends the
  // reader to check the one in front of them, which is the mistake CLAUDE.md was corrected for.
  if (limited) {
    return new GitHubRateLimited(`GitHub rate limit reached for this GitHub account; ${limited}`, rateLimitedUntil(res));
  }
  return new GitHubRefused(res.status);
}

export type TokenCheck =
  | { ok: true; login: string; expiresAt: Date | null; missingAccess?: CiAccess[] }
  | { ok: false; error: string };

/**
 * Before a token is stored: does GitHub take it, and can it read each repository's pull requests.
 * The expiry is GitHub's own header, absent for a token that never expires. One that cannot read CI
 * results still links pull requests, so it is stored and `missingAccess` says what it lacks.
 */
export async function checkGithubToken(token: string, repositories: { owner: string; repo: string }[]): Promise<TokenCheck> {
  const headers = { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` };
  const ask = (path: string) =>
    safeFetch(`${API_BASE()}${path}`, { headers, signal: AbortSignal.timeout(15000) }, GITHUB_DESTINATION);
  try {
    const user = await ask("/user");
    if (user.status === 401) return { ok: false, error: "GitHub rejected this token: it is wrong, expired or revoked. Nothing was saved." };
    if (!user.ok) return { ok: false, error: `GitHub answered ${user.status} when asked who this token belongs to. Nothing was saved.` };
    const { login } = (await readBoundedJson(user, MAX_RESPONSE_BYTES)) as { login?: string };
    const expiresAt = parseTokenExpiry(user.headers.get("github-authentication-token-expiration"));

    const missing = new Set<CiAccess>();
    for (const { owner, repo } of repositories) {
      const repository = await ask(`/repos/${owner}/${repo}`);
      if (repository.status === 404) {
        return { ok: false, error: `GitHub accepted this token, but it cannot read ${owner}/${repo}. Give it access to that repository. Nothing was saved.` };
      }
      if (repository.status === 403) {
        return {
          ok: false,
          error: `GitHub refused this token for ${owner}/${repo} (403): it may need authorising for the organisation's single sign-on, or GitHub is limiting requests. Nothing was saved.`,
        };
      }
      if (!repository.ok) return { ok: false, error: `GitHub answered ${repository.status} for ${owner}/${repo}. Nothing was saved.` };
      await repository.body?.cancel().catch(() => undefined);
      const pulls = await ask(`/repos/${owner}/${repo}/pulls?state=open&per_page=1`);
      await pulls.body?.cancel().catch(() => undefined);
      if (!pulls.ok) {
        return { ok: false, error: `This token can see ${owner}/${repo} but not its pull requests. Give it read access to Pull requests. Nothing was saved.` };
      }
      for (const lacking of (await fetchChecks(owner, repo, "HEAD", token)).missingAccess ?? []) missing.add(lacking);
    }
    return { ok: true, login: login ?? "", expiresAt, missingAccess: [...missing] };
  } catch {
    return { ok: false, error: "GitHub could not be reached to check this token. Nothing was saved." };
  }
}

/** GitHub sends `2027-01-24 10:00:00 +0100`, or `UTC` in place of the offset. */
export function parseTokenExpiry(header: string | null): Date | null {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (UTC|[+-]\d{2}:?\d{2})$/.exec(header?.trim() ?? "");
  if (!match) return null;
  const offset = match[3] === "UTC" ? "Z" : match[3].replace(/^([+-]\d{2}):?(\d{2})$/, "$1:$2");
  const at = new Date(`${match[1]}T${match[2]}${offset}`);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** GitHub itself answered no, as opposed to the request failing on the way. */
export class GitHubRefused extends Error {
  constructor(readonly status: number) {
    super(`GitHub answered ${status}`);
  }
}

/** A failure that is GitHub's or the way to it, and not this instance's own */
export function spokeForGitHub(err: unknown): boolean {
  if (err instanceof GitHubRefused || err instanceof GitHubRateLimited || err instanceof BlockedDestinationError) return true;
  // "terminated" is a connection cut after the headers, while the body was being read
  if (err instanceof TypeError && (err.message === "fetch failed" || err.message === "terminated")) return true;
  if (err instanceof SyntaxError) return true;
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

export class GitHubRateLimited extends Error {
  constructor(
    message: string,
    readonly until: Date
  ) {
    super(message);
  }
}

export class GitHubAnswerTooLong extends Error {}

const RATE_LIMIT_FALLBACK_MS = 60_000;

/** One GraphQL question. A refusal comes with status 200, so what GitHub refused is in `errors`, by its type. */
export async function askGraphql<T>(query: string, variables: Record<string, unknown>, token: string): Promise<{ data: T | null; errors: string[] }> {
  const res = await safeFetch(
    githubGraphqlUrl(),
    {
      method: "POST",
      headers: { ...headersFor(token), "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(15000),
    },
    GITHUB_DESTINATION
  );
  if (!res.ok) throw await refusal(res);
  const text = await readBoundedText(res, MAX_RESPONSE_BYTES);
  // A cut inside a character leaves up to three of its bytes out
  if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES - 4) throw new GitHubAnswerTooLong(`GitHub answered with over ${MAX_RESPONSE_BYTES} bytes`);
  const body = JSON.parse(text) as { data?: T | null; errors?: { type?: unknown }[] };
  const errors = (Array.isArray(body.errors) ? body.errors : []).map(({ type }) => String(type ?? "UNKNOWN"));
  if (errors.length > 0) console.warn(`GitHub GraphQL: ${[...new Set(errors)].join(", ").slice(0, 200)}`);
  if (errors.some((type) => type.startsWith("RATE_LIMIT")) || (errors.length > 0 && res.headers.get("x-ratelimit-remaining") === "0")) {
    throw new GitHubRateLimited("GitHub rate limit reached for this GitHub account", rateLimitedUntil(res));
  }
  return { data: body.data ?? null, errors };
}

function rateLimitedUntil(res: Response, now = Date.now()): Date {
  const retryAfter = res.headers.get("retry-after")?.trim();
  if (retryAfter && /^\d+$/.test(retryAfter)) return new Date(now + Number(retryAfter) * 1000);
  if (retryAfter && !Number.isNaN(Date.parse(retryAfter))) return new Date(Date.parse(retryAfter));
  const resets = Number(res.headers.get("x-ratelimit-reset"));
  if (resets > 0 && res.headers.get("x-ratelimit-remaining") === "0") return new Date(resets * 1000);
  return new Date(now + RATE_LIMIT_FALLBACK_MS);
}

/**
 * Whether this refusal is a rate limit, and when to come back — or `null` if it is something else.
 *
 * Three shapes, not one. GitHub answers a **primary** limit with 403 or 429 and
 * `x-ratelimit-remaining: 0`, and a **secondary** limit with 403 or 429, a `retry-after` in
 * seconds, and a remaining count that is often **not** zero. Keying on 403-with-zero-remaining
 * alone — which is what this did — sent the other two into "GitHub answered 403", the message that
 * tells a reader to go and check their token. Waiting is the answer to all three, and to a secondary
 * limit that carries neither header and is told only by its message.
 */
function rateLimit(res: Response, body: string): string | null {
  if (res.status !== 403 && res.status !== 429) return null;

  // `retry-after` is seconds **or** an HTTP date (RFC 9110). GitHub sends seconds, but
  // GITHUB_API_BASE_URL may name a corporate proxy that does not — and "wait Wed, 21 Oct 2015
  // 07:28:00 GMTs" is not a sentence.
  const retryAfter = res.headers.get("retry-after");
  if (retryAfter) {
    return /^\d+$/.test(retryAfter.trim())
      ? `wait ${retryAfter.trim()}s before retrying`
      : `retry after ${retryAfter}`;
  }

  if (res.headers.get("x-ratelimit-remaining") === "0") {
    const resets = res.headers.get("x-ratelimit-reset");
    return resets
      ? `it resets at ${new Date(Number(resets) * 1000).toISOString()}`
      : "it resets shortly";
  }
  return /rate limit/i.test(body) ? "wait a minute before retrying" : null;
}

/**
 * Match PRs to task numbers by scanning branch name and PR title.
 * Pattern: project key (case-insensitive) followed by - and number.
 * E.g. "cp-5/some-slug" or "CP-5 add feature" → task number 5. See `taskNumbersIn`.
 */
export function matchPRsToTasks(
  prs: GitHubPR[],
  projectKey: string,
  formerKeys: string[] = []
): ParsedPR[] {
  // Former keys count: a task key is built from the project's current key, so renaming it
  // renames every task at once — while the branches and PR titles already on GitHub keep
  // the prefix they were created with, and would otherwise all stop matching.
  const keys = [projectKey, ...formerKeys].filter(Boolean);

  const results: ParsedPR[] = [];

  for (const pr of prs) {
    const matchedTaskNumbers = taskNumbersIn(keys, pr.head.ref, pr.title);
    if (matchedTaskNumbers.length === 0) continue;

    results.push({ ...described(pr), matchedTaskNumbers });
  }

  return results;
}

function described(pr: GitHubPR): Omit<ParsedPR, "matchedTaskNumbers"> {
  return {
    number: pr.number,
    title: pr.title,
    state: pr.merged_at ? "merged" : pr.state,
    url: pr.html_url,
    mergedAt: pr.merged_at ? new Date(pr.merged_at) : null,
    updatedAt: new Date(pr.updated_at),
    headSha: pr.head.sha ?? null,
    baseBranch: pr.base?.ref ?? null,
    draft: pr.draft === true,
    headRepository: pr.head.repo?.full_name ?? null,
    headBranch: pr.head.ref ?? null,
  };
}

/**
 * Parse "owner/repo" from githubRepo string.
 */
export function parseRepoString(githubRepo: string): { owner: string; repo: string } | null {
  // Accept "owner/repo" or "https://github.com/owner/repo"
  const match = githubRepo.match(/(?:github\.com\/)?([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (!match) return null;
  return { owner: match[1], repo: match[2] };
}

/**
 * Reduces everything continuous integration has said about one commit to a single state.
 *
 * Two mechanisms, because GitHub has two and a repository may use either: check runs (Actions and
 * most apps) and the older commit statuses (`statuses` API — what a great many external CI services
 * still post). Ignoring the second would paint a passing build grey on any repository using it.
 *
 * Failure outranks running, which is the one ordering choice here worth stating: once a job has
 * failed the answer is already known, and a badge that keeps spinning until the last unrelated job
 * finishes is a badge that tells somebody to wait for news that has arrived.
 */
export function reduceChecks(
  runs: CheckRun[],
  status: CommitStatus | null
): PullRequestChecks {
  const failed = runs.find((run) => run.conclusion !== null && FAILING.has(run.conclusion));
  if (failed) return { ci: "failure", ...byRun(failed), ciPassed: false };
  if (status && (status.state === "failure" || status.state === "error")) {
    const context = status.statuses.find((s) => s.state === "failure" || s.state === "error");
    return { ci: "failure", ...byStatus(context), ciPassed: false };
  }

  const pending = runs.find((run) => run.status !== "completed");
  if (pending) return { ci: "running", ...byRun(pending), ciPassed: false };
  if (status?.state === "pending") {
    const context = status.statuses.find((s) => s.state === "pending");
    // A pending commit status with no contexts is what GitHub answers for a commit nothing has
    // posted about at all, so there is nothing running and nothing to name.
    if (context) return { ci: "running", ...byStatus(context), ciPassed: false };
  }

  if (runs.length === 0 && (!status || status.statuses.length === 0)) {
    return { ci: "none", ciLabel: null, ciUrl: null, ciPassed: false };
  }

  // Everything that ran is finished and none of it failed. The label names the one that finished
  // last, which is the check a reader is most likely to be waiting on; a run that reports no
  // `completed_at` sorts to the bottom rather than winning on an empty string.
  const decided = [...runs]
    .filter((run) => run.conclusion !== null && !NEUTRAL.has(run.conclusion))
    .sort((a, b) => (a.completed_at ?? "").localeCompare(b.completed_at ?? ""))
    .at(-1);
  // Falling through to the other mechanism rather than leaving the tooltip empty: a repository
  // posting commit statuses and no check runs has a name for what passed, and it is the only name
  // it has.
  const context = status?.statuses.find((s) => s.state === "success");
  // `status.statuses` is one page of them while `status.state` speaks for all, so a pending one past
  // that page is seen only in the state
  const statusesPassed = !status || status.statuses.length === 0 || status.state === "success";
  const ciPassed =
    statusesPassed &&
    runs.every((run) => isAccepted(run) && !run.afterFailure) &&
    (!!context || runs.some((run) => run.conclusion === "success"));
  return { ci: "success", ...(decided ? byRun(decided) : byStatus(context)), ciPassed };
}

/**
 * The same reduction over the checks the base branch requires, a required one that has not reported
 * counting as running. Where the list is partial it can only take a pass away: every check on the commit
 * has to pass too, as it does where nothing is required.
 *
 * Every run given here of a required name has to pass: two workflows can each have a job of that name.
 * Those a newer run of the same workflow replaced are left out before this (`withoutReplaced`).
 */
export function reduceRequired(required: RequiredChecks, runs: CheckRun[], status: CommitStatus | null): PullRequestChecks {
  const every = reduceChecks(runs, status);
  if (required.checks.length === 0) return every;

  const found = required.checks.map((check) => ({
    ...check,
    runs: runs.filter((run) => isRunOf(check, run)),
    statuses: (status?.statuses ?? []).filter((s) => s.context === check.name),
  }));
  const known = reduceFound(found);
  if (known.ci === "failure") return known;

  // `/status` lists at most a hundred contexts, and the rest are seen only in its `state`
  const partial = required.partial || (!!status && (status.total_count ?? 0) > status.statuses.length);
  if (known.ci === "running") return partial && every.ci === "failure" ? every : known;

  // A commit status does not say which app posted it
  const byStatusOnly = found.some((check) => check.appId !== null && check.runs.length === 0);
  if (partial || byStatusOnly) return { ...every, ciPassed: every.ciPassed && known.ciPassed };
  return { ...known, ciLabel: known.ciLabel ?? whatPassed(required.checks[0].name, runs, status) };
}

const isRequiredBy = (required: RequiredChecks, { name, app }: Pick<CheckRun, "name" | "app">) =>
  required.checks.some((check) => check.name === name && (check.appId === null || app?.id === check.appId));

/** All that failed on a commit, and which of it `reduceRequired` called it failed for: the required ones, or all where those did not decide it. */
export function failedChecks(required: RequiredChecks, runs: CheckRun[], status: CommitStatus | null): FailedOnCommit[] {
  const failing = runs.filter((run) => run.conclusion !== null && FAILING.has(run.conclusion));
  const posted = (status?.statuses ?? []).filter((s) => s.state === "failure" || s.state === "error");
  const every = [
    ...failing.map((run) => ({ required: isRequiredBy(required, run), check: fromRun(run), cancelled: run.conclusion === "cancelled" })),
    ...posted.map(({ context }) => ({
      required: required.checks.some(({ name }) => name === context),
      check: { name: context, url: null, job: null },
      cancelled: false,
    })),
  ];
  const all = required.partial || !every.some((each) => each.required);
  return every.map(({ check, cancelled, required: its }) => ({ ...check, blocks: all || its, cancelled }));
}

// A job's check run carries the job's own number. One that a workflow publishes itself comes from the same app and is no job
const fromRun = ({ id, name, app, html_url }: CheckRun): FailedCheck => ({
  name,
  url: html_url ?? null,
  job: app?.slug === "github-actions" && id && /\/actions\/runs\/\d+\/job\/\d+/.test(html_url ?? "") ? id : null,
});

type FoundCheck = { name: string; runs: CheckRun[]; statuses: CommitStatus["statuses"] };

function reduceFound(found: FoundCheck[]): PullRequestChecks {
  const runs = [...new Set(found.flatMap((check) => check.runs))];
  const statuses = [...new Set(found.flatMap((check) => check.statuses))];
  const failed = statuses.some((s) => s.state === "failure" || s.state === "error");
  const open = statuses.find((s) => s.state !== "success");
  const reduced = reduceChecks(
    runs,
    statuses.length > 0 ? { state: failed ? "failure" : open ? "pending" : "success", statuses } : null
  );
  if (reduced.ci === "failure" || reduced.ci === "running") return reduced;

  const waitingFor =
    runs.find((run) => !isAccepted(run))?.name ??
    open?.context ??
    found.find((check) => check.runs.length === 0 && check.statuses.length === 0)?.name;
  if (waitingFor === undefined) return reduced;
  return { ...reduceChecks([], null), ci: "running", ciLabel: waitingFor, ciNotReported: true };
}

/**
 * A name for a commit whose required checks were all skipped. The badge says it passed, so it is another
 * check only when that one did. Null, which reads as "nothing ran", only when everything was skipped.
 */
function whatPassed(skipped: string, runs: CheckRun[], status: CommitStatus | null): string | null {
  const statuses = status?.statuses ?? [];
  const passed = runs.find((run) => run.conclusion === "success")?.name ?? statuses.find((s) => s.state === "success")?.context;
  const anythingRan = statuses.length > 0 || runs.some((run) => run.afterFailure || run.conclusion === null || !NEUTRAL.has(run.conclusion));
  return passed ?? (anythingRan ? skipped : null);
}

/**
 * What CI says about one commit, or `unknown` when GitHub could not be asked.
 *
 * Swallowed rather than thrown: the pull request's own state is worth storing even when the checks
 * could not be read, and a sync that gave up here would take the link, the title and the merge
 * state down with it.
 */
export async function fetchChecks(
  owner: string,
  repo: string,
  sha: string,
  token: string,
  required: RequiredChecks | null = NOTHING_REQUIRED,
  {
    askedAt,
    onDoubt,
  }: {
    /** When somebody asked, for whom a refusal from before it is no answer */
    askedAt?: number;
    /** Called when the result is no pass unless an answer still awaited makes it one */
    onDoubt?: () => void;
  } = {}
): Promise<CommitChecks> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
  };
  const base = `${API_BASE()}/repos/${owner}/${repo}/commits/${sha}`;

  // Settled, not all: the two mechanisms are independent, and `Promise.all` threw the good half
  // away with the bad — a commit whose check runs had been read perfectly well answered `unknown`
  // because the commit-status call, which its repository does not even use, returned an error.
  //
  // The premise the first version of this comment gave for that was wrong, and it is worth
  // correcting rather than deleting: a repository using only one mechanism does **not** get an
  // error from the other. Both answer 200 and empty — `/status` with `{state: "pending", statuses:
  // []}` and `/check-runs` with `{total_count: 0, check_runs: []}`, which is what this branch's own
  // stub encodes as NOTHING_RAN. So a rejection almost always means auth, a rate limit or the
  // network, and that is exactly when half an answer must not be read as a whole one.
  const [runs, status] = await Promise.allSettled([
    fetchCheckRuns(base, headers),
    fetchJson<CommitStatus>(`${base}/status?per_page=100`, headers),
  ]);

  const checks = runs.status === "fulfilled" ? runs.value : { runs: [], complete: false, refusal: runs.reason };
  const wholeStory = checks.complete && status.status === "fulfilled";
  const statuses = status.status === "fulfilled" ? status.value : null;
  const repository = `${API_BASE()}/repos/${owner}/${repo}`;
  let deadline: AbortSignal | undefined;
  const standing = await withoutReplaced(required?.checks ?? [], checks.runs, {
    repository,
    sha,
    reader: () => digest(token),
    ask: (page) =>
      fetchJson(`${repository}/actions/runs?head_sha=${sha}&per_page=100&page=${page}`, headers, (deadline ??= AbortSignal.timeout(WORKFLOWS_TIMEOUT_MS))),
    isLasting: isLastingRefusal,
    since: askedAt,
    meanwhile: (given) => {
      if (!reduceRequired(required ?? NOTHING_REQUIRED, given.runs, statuses).ciPassed) onDoubt?.();
    },
  });
  const reduced = reduceRequired(required ?? NOTHING_REQUIRED, standing.runs, statuses);

  // One rule where there were two special cases, and it is the only one that survives thinking
  // about what a partial read can and cannot establish.
  //
  // **A failure seen is a failure**, however much went unread: nothing on an unread page can
  // un-fail a job we watched fail, so this is trusted even from half the evidence. Only a newer run of
  // the same workflow can, and `withoutReplaced` has taken out what one replaced or may have.
  //
  // **Anything else needs the whole story.** `none` is the claim "nothing has run" and `success`
  // the claim "nothing failed" — and the failure that would refute either is exactly what an
  // unread page or an unanswered endpoint might hold. The version of this that guarded only
  // `none` reported a **green tick on a commit whose failing check run it had already read and
  // then discarded**, when a mid-pagination refusal threw page one away with page two and the
  // commit-status endpoint happened to be green. That is the mirror of the bug paging was added
  // for, and worse, because the evidence had been collected before being dropped.
  const answer: PullRequestChecks =
    required && (reduced.ci === "failure" || (wholeStory && !standing.unread)) ? reduced : { ci: "unknown", ciLabel: null, ciUrl: null, ciPassed: false };
  const lacking: CiAccess[] = [
    ...(isForbidden(checks.refusal) ? (["checks"] as const) : []),
    ...(status.status === "rejected" && isForbidden(status.reason) ? (["statuses"] as const) : []),
  ];
  const notAnswered = !required || !!checks.refusal || status.status === "rejected" || standing.unread === "failed";
  return {
    ...answer,
    ciReadAt: answer.ci === "unknown" && notAnswered ? null : new Date(),
    ...(required ? {} : { requirementsUnread: true }),
    ...(answer.ci === "unknown" && standing.unread ? { workflowsUnread: standing.unread } : {}),
    ...(required && !checks.refusal && standing.unread !== "failed" && status.status === "fulfilled" ? { reports: { runs: withFailures(standing.runs), status: statuses, required, complete: checks.complete } } : {}),
    missingAccess: lacking.length > 0 || wholeStory ? lacking : undefined,
  };
}

const NOTHING_REQUIRED: RequiredChecks = { checks: [], partial: false };

/**
 * What a base branch of this repository requires, asked about once per branch for as long as the reader is
 * kept. With `recent` every list read is kept under its `tokenId`, and `accept` takes one this process read in
 * the last five minutes instead of asking.
 */
export function requiredChecksOf(owner: string, repo: string, token: string, recent?: { tokenId: string; accept: boolean }) {
  const repository = `${API_BASE()}/repos/${owner}/${repo}`;
  return requiredChecksReader(
    (path) => fetchJson(`${repository}/${path}`, headersFor(token)),
    isLastingRefusal,
    recent && { source: `${repository} ${recent.tokenId}`, accept: recent.accept }
  );
}

const isLastingRefusal = (refusal: unknown) => refusal instanceof GitHubRefused && (refusal.status === 403 || refusal.status === 404);

async function digest(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// A rate limit is a 403 too, and `refusal` has already told it apart
const isForbidden = (err: unknown) => err instanceof GitHubRefused && err.status === 403;

/** Short of what a move waits for GitHub in all, so that a move hears that this was not answered */
const WORKFLOWS_TIMEOUT_MS = 5_000;

/** Pages a commit can have before this stops reading them. */
export const MAX_CHECK_RUN_PAGES = 3;

/**
 * Every check run on a commit, not only the first hundred.
 *
 * A matrix build puts more than a hundred runs on one commit easily, and a page is not ordered by
 * outcome — so reading only the first would let a failing job on page two be reported as a pass,
 * which is the one answer this whole feature must not get wrong. Bounded at three pages: past
 * three hundred runs the cost of being sure is worse than the imprecision.
 *
 * `complete` says whether the whole story was read — every page, and none of them refused. A short
 * read is not an error and not nothing: what was read is kept, because a failure in it is still a
 * failure, and `fetchChecks` refuses to draw any *other* conclusion from it.
 */
export async function fetchCheckRuns(
  base: string,
  headers: Record<string, string>
): Promise<{ runs: CheckRun[]; complete: boolean; refusal?: unknown }> {
  const runs: CheckRun[] = [];
  for (let page = 1; page <= MAX_CHECK_RUN_PAGES; page++) {
    let answer: { total_count?: number; check_runs?: CheckRun[] };
    try {
      answer = await fetchJson<{ total_count?: number; check_runs?: CheckRun[] }>(
        `${base}/check-runs?per_page=100&page=${page}`,
        headers
      );
    } catch (refusal) {
      // What was read is kept and flagged short. Letting this reject threw away pages already in
      // hand — including, in the case that matters, a page carrying the failure.
      return { runs, complete: false, refusal };
    }
    const batch = answer.check_runs ?? [];
    runs.push(...batch);
    // `?? Infinity`, not `?? runs.length`: the fallback used to make the right-hand side
    // `runs.length >= runs.length`, always true, so a host that does not send `total_count`
    // silently turned paging off after page one — and this branch's own stub is such a host, so
    // no test could reach page two through it. `batch.length < 100` is the sufficient condition;
    // `total_count` only ever saves a wasted request, it must never end the loop early.
    if (batch.length < 100 || runs.length >= (answer.total_count ?? Infinity)) {
      return { runs, complete: true };
    }
  }
  // Out of pages with a full one behind us: there may be more, and saying so is what stops a
  // three-hundred-run commit reporting a pass it has not earned.
  return { runs, complete: false };
}

export async function fetchJson<T>(url: string, headers: Record<string, string>, signal = AbortSignal.timeout(15000)): Promise<T> {
  const res = await safeFetch(
    url,
    { headers, signal },
    GITHUB_DESTINATION
  );
  if (!res.ok) throw await refusal(res, true);
  return readBoundedJson(res, MAX_RESPONSE_BYTES);
}

/**
 * How many pull requests one sync will ask GitHub about.
 *
 * Each one costs two to four requests — one commit-status call plus up to `MAX_CHECK_RUN_PAGES`
 * pages of check runs — plus two for each base branch among them (its rulesets and its classic
 * protection), and a busy board syncing every five minutes would otherwise scale its bill
 * with the number of open branches. The most recently updated are asked about first, so what the
 * cap drops is the stalest.
 */
export const MAX_CHECKED_PULL_REQUESTS = 20;
export const CHECK_CONCURRENCY = 5;

export type CheckedPR = ParsedPR & CommitChecks;

/**
 * Attaches CI state to matched pull requests.
 *
 * A pull request that is merged or closed is not asked about: its build is history, the badge shows
 * the merge rather than the checks, and not asking is both the rate-limit answer and the "stop
 * polling what has finished" one. The exception is `unsettled`, the merged ones whose result the
 * board never learned, or whose pass it learned before the merge: a column's rule may need it, so they
 * are asked about until GitHub answers and a build that is going ends, inside the same cap (BP-1289, BP-1340). An
 * open one past the cap is `unknown` for the honest reason — nobody asked.
 */
export async function withChecks(
  prs: ParsedPR[],
  owner: string,
  repo: string,
  token: string,
  /**
   * A task number whose pull requests are asked about whatever the cap says.
   *
   * The cap starves the same pull requests on every tick, deterministically — and a manual Refresh
   * runs the same capped sync, so on a board with more than `MAX_CHECKED_PULL_REQUESTS` open pull
   * requests a person had no way to force a look at the one in front of them. This is that way.
   * It is itself capped, so the worst a Refresh can cost is twice an ordinary sync.
   */
  alwaysAsk?: number,
  /** Addresses of merged pull requests to ask about; the caller must store the answer, or it is asked again. */
  unsettled: ReadonlySet<string> = new Set(),
  requiredBy = requiredChecksOf(owner, repo, token),
  askedAt?: number,
  /** Those of `unsettled` that were read before, which give way to the rest when the cap is short */
  again: ReadonlySet<string> = new Set()
): Promise<CheckedPR[]> {
  const eligible = prs.filter((pr) => (pr.state === "open" || unsettled.has(pr.url)) && pr.headSha);
  // Capped like everything else. The comment here used to say "bounded by construction: a task has
  // a handful at most" — which is not a bound, it is an expectation about data GitHub supplies. A
  // hundred branches all titled `BP-5 …` would have made one Refresh click four hundred requests.
  const insisted =
    alwaysAsk === undefined
      ? []
      : eligible
          .filter((pr) => pr.matchedTaskNumbers.includes(alwaysAsk))
          .slice(0, MAX_CHECKED_PULL_REQUESTS);
  const askable = [
    ...insisted,
    ...eligible
      .filter((pr) => !insisted.includes(pr))
      .sort((a, b) => Number(again.has(a.url)) - Number(again.has(b.url)) || b.updatedAt.getTime() - a.updatedAt.getTime())
      .slice(0, MAX_CHECKED_PULL_REQUESTS),
  ];

  const checks = new Map<ParsedPR, CommitChecks>();
  for (let i = 0; i < askable.length; i += CHECK_CONCURRENCY) {
    const batch = askable.slice(i, i + CHECK_CONCURRENCY);
    const answers = await Promise.all(
      batch.map(async (pr) =>
        fetchChecks(owner, repo, pr.headSha as string, token, await requiredBy(pr.baseBranch), { askedAt })
      )
    );
    batch.forEach((pr, index) => checks.set(pr, answers[index]));
  }

  // An open pull request nobody asked about — past the cap, or with no head commit to ask about —
  // is `unknown` rather than `none`: nobody looked, which is not the same as nothing having run.
  // `carryForward` in github-sync.ts keeps a previous outcome where there is one, so this reaches
  // the screen for a pull request nobody has asked about yet — and for one whose head has moved
  // since, because an answer about the old commit is not an answer about this one.
  return prs.map((pr) => ({
    ...pr,
    ...(checks.get(pr) ?? {
      ci: pr.state === "open" ? ("unknown" as const) : ("none" as const),
      ciLabel: null,
      ciUrl: null,
      ciPassed: false,
      ciReadAt: null,
    }),
  }));
}

export interface GitHubDeployment {
  id: number;
  sha: string;
  ref: string;
  environment: string;
  created_at: string;
}

export interface GitHubDeploymentStatus {
  state: string;
  created_at: string;
  environment_url?: string;
  log_url?: string;
}

export function headersFor(token: string): Record<string, string> {
  return { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` };
}

/** One page of a repository's deployments to one environment, newest first, as GitHub orders them. */
export async function fetchDeployments(
  owner: string,
  repo: string,
  token: string,
  environment: string,
  page: number
): Promise<GitHubDeployment[]> {
  const query = new URLSearchParams({ environment, per_page: "100", page: String(page) });
  const res = await safeFetch(
    `${API_BASE()}/repos/${owner}/${repo}/deployments?${query}`,
    { headers: headersFor(token), signal: AbortSignal.timeout(15000) },
    GITHUB_DESTINATION
  );
  if (!res.ok) throw await refusal(res);
  return readBoundedJson(res, MAX_RESPONSE_BYTES);
}

/** A deployment's latest statuses, newest first. */
export async function fetchDeploymentStatuses(
  owner: string,
  repo: string,
  token: string,
  deploymentId: number
): Promise<GitHubDeploymentStatus[]> {
  const res = await safeFetch(
    `${API_BASE()}/repos/${owner}/${repo}/deployments/${deploymentId}/statuses?per_page=30`,
    { headers: headersFor(token), signal: AbortSignal.timeout(15000) },
    GITHUB_DESTINATION
  );
  if (!res.ok) throw await refusal(res, true);
  return readBoundedJson(res, MAX_RESPONSE_BYTES);
}
