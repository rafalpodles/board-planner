import { isAbsolute } from "node:path";
import type { BaseMoved } from "./base-moved.js";
import { isGitRefName } from "./config.js";
import { childEnv } from "./env.js";
import { CommandResult, Runner } from "./exec.js";
import { GIT_SAFE_ENV, refuseOptionShapedPositionals, NO_GLOBAL_CONFIG, requireGitPath } from "./git-safety.js";
import { nestedRepositories } from "./hidden-files.js";
import { builtOn, keptBranch, NOTHING_PUSHED, Pushed, PushedCommits } from "./pushed-commits.js";
import { plantedConfig } from "./repos.js";
import { ClaimedTask, JudgedCheck, PassedCheck } from "./types.js";
import { scrub, scrubbedTail } from "./scrub.js";
import { requireToolPath } from "./tool-path.js";

const TIMEOUT_MS = 120_000;
const MAX_TITLE_CHARS = 256;
const MAX_BODY_CHARS = 30_000;
const MAX_OUTPUT_CHARS = 2000;

const PR_URL = /https?:\/\/[^\s"'<>]*\/pull\/\d+/g;
// A whole url and nothing else: what is written into a description is checked against this, not
// against whatever a caller thought was one.
export const PR_URL_EXACT = /^https?:\/\/[^\s"'<>@]+\/pull\/\d+$/;

export type DescribedCheck = PassedCheck & Partial<Pick<JudgedCheck, "result">>;

/**
 * The branch holds commits this worker has no record of pushing, so it was not touched. `savedTo` is
 * the branch the run's commit went to instead, or empty when it could not be pushed at all.
 */
export class BranchTakenError extends Error {
  constructor(
    readonly why: string,
    readonly savedTo: string,
    notSaved = "",
    readonly declined = false,
  ) {
    super(
      savedTo
        ? `This run's work is on \`${savedTo}\`, with no pull request opened from it: ${why}. Delete either branch once nobody needs it; without the usual one a later run uses that name again`
        : `This run's work could not be pushed: ${why}. Another branch name did not work either (${notSaved})`,
    );
    this.name = "BranchTakenError";
  }
}

/** As above for a run that was to add to a pull request, which is left without this run's work. */
export class NotOnPullRequestError extends BranchTakenError {
  constructor(prUrl: string, why: string, savedTo: string, notSaved = "", declined = false) {
    super(why, savedTo, notSaved, declined);
    this.message = savedTo
      ? `This run's work is on \`${savedTo}\` and not on ${prUrl}: ${why}`
      : `This run's work could not be pushed to ${prUrl}: ${why}. Another branch name did not work either (${notSaved})`;
    this.name = "NotOnPullRequestError";
  }
}

/**
 * Under the run's work is a commit that the branch does not have now: taken off it, or never there.
 * A push would put it there, so the work is on `keptOn`, in this clone alone (BP-1335).
 */
export class KeptHereError extends BranchTakenError {
  constructor(
    why: string,
    readonly keptOn: string,
    branch: string,
  ) {
    super(why, "");
    this.message = `This run's work was not pushed and is kept on \`${keptOn}\`, in the clone on this worker's machine: ${why}. ${toGoOnFrom(branch)}`;
    this.name = "KeptHereError";
  }
}

export const toGoOnFrom = (branch: string): string => `To go on from it, push what you want of it to \`${branch}\``;

/** The push got no answer and reading the remote did not settle it, so the commit may be there. */
export class UnansweredPushError extends Error {}

export const STOPPED_BEFORE_MERGE = "the run was stopped before the merge";

export function pushFault(error: unknown): string {
  return error instanceof BranchTakenError ? error.message : String(error);
}

export interface Delivery {
  /**
   * Replaces on the remote only a commit this machine pushed there itself. Anything else stays where
   * it is, the commit goes to another branch and this throws `BranchTakenError` (BP-1292). `baseSha`
   * is what the run was built on: a branch already in it has nothing to lose, and it is recorded with
   * the commit, so that a run built on something else does not replace the two together. Throws
   * `KeptHereError`, as `pushAside` does, where a push would publish somebody else's commit.
   */
  push(worktreePath: string, branch: string, commit: string, baseSha: string): Promise<void>;
  /** Why `push` would leave the branch alone, or null. For a run that must ask of every repository before it pushes to any. */
  takenBy(worktreePath: string, branch: string, commit: string, baseSha: string): Promise<string | null>;
  /** Pushes the commit to the first of `<branch>-2`, `<branch>-3`… that is free or this machine's own, and names it. */
  pushAside(worktreePath: string, branch: string, commit: string, baseSha: string): Promise<string>;
  /**
   * The delivery of a run that continued from `commit`. It replaces nothing at all, this machine's
   * own commits included: a push is a plain fast-forward or it goes to another branch (BP-1293).
   * `startBranch` is the branch the task took the commit from: what that one has now, nobody took off.
   */
  continuing(commit: string, from?: Continued): Delivery;
  /** Whether the remote's branch already holds the commit, so that pushing it would deliver nothing. */
  onRemote(worktreePath: string, branch: string, commit: string): Promise<boolean>;
  /** Whether the commit, or one under it, is this machine's own and was never on the remote, so that only the clone has it. */
  holdsUnpublished(worktreePath: string, branch: string, commit: string, baseSha: string): Promise<boolean>;
  openPr(
    worktreePath: string,
    branch: string,
    // Only what the title is built from. A run hands over the whole claimed task; a settlement two
    // hours later has the record the refusal left behind and nothing else (BP-381).
    task: PrSubject,
    summary: string,
    // The gates the run passed before this pull request, listed under the summary (BP-780)
    checks?: DescribedCheck[],
  ): Promise<string>;
  /** `headSha` is the commit the run pushed: GitHub merges that commit or nothing. */
  merge(worktreePath: string, prUrl: string, headSha: string, signal?: AbortSignal): Promise<MergeOutcome>;
  /**
   * Whether the repository the server names by `remote` is private, asked before any pull request
   * exists. The remote is the server's word for the repository, never the checkout's own config,
   * which the agent can write. Null when it cannot be said, which a caller must read as "do not
   * assume it is": the answer decides what may be written into a public repository's pull request.
   */
  isPrivate(worktreePath: string, remote: string): Promise<boolean | null>;
  /**
   * Adds the worker's own list of the pull requests the same run opened in the task's other
   * repositories to the end of this one's description (BP-1072).
   */
  linkRelated(worktreePath: string, prUrl: string, related: string[]): Promise<void>;
  /** Replaces what an earlier run said of the base branch, and only removes it where `files` is empty. */
  noteBaseMoved(worktreePath: string, prUrl: string, moved: BaseMoved): Promise<void>;
  /** A pull request as GitHub has it now, or null where gh could not be asked or did not answer. */
  pullRequest(cwd: string, prUrl: string): Promise<PullRequestNow | null>;
  /** Throws where GitHub did not turn it off. */
  turnOffAutoMerge(cwd: string, prUrl: string): Promise<void>;
  /** What GitHub says of a pull request now; "unknown" when gh could not be asked or did not answer. */
  pullRequestState(cwd: string, prUrl: string): Promise<PullRequestState>;
}

export type PullRequestState = "open" | "merged" | "closed" | "unknown";

export interface PullRequestNow {
  state: Exclude<PullRequestState, "unknown">;
  /** Its newest commit. */
  head: string;
  branch: string;
  base: string;
  fromFork: boolean;
  autoMerge: boolean;
}

const STATES: Record<string, PullRequestNow["state"]> = { OPEN: "open", MERGED: "merged", CLOSED: "closed" };

function pullRequestIn(stdout: string): PullRequestNow | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { headRefOid: head, headRefName: branch, baseRefName: base, isCrossRepository: fromFork, autoMergeRequest } = parsed;
  const state = STATES[String(parsed.state)];
  if (!state || typeof head !== "string" || !OBJECT_ID.test(head) || typeof branch !== "string" || !isGitRefName(branch)) return null;
  if (typeof base !== "string" || typeof fromFork !== "boolean" || autoMergeRequest === undefined) return null;
  return { state, head, branch, base, fromFork, autoMerge: autoMergeRequest !== null };
}

/** The pull request a run adds to: pushed to only while it is open and holds what the run read there when it began. */
export interface Corrected {
  /** What the branch is named after that keeps work in the clone. The pull request's own branch may be called anything. */
  taskKey: string;
  prUrl: string;
  head: string;
  /** Somebody else's branch, which a merge leaves in place. */
  keepsBranch?: boolean;
  /** Set for work that goes on another branch than the pull request's: that one's name, whose taken off commits stay off. */
  aside?: string;
  /** Told when a push found auto-merge on and turned it off. */
  autoMergeTurnedOff?: () => Promise<void>;
  /** What does not go on the pull request is kept in the clone, and on no other branch of the remote. */
  nowhereElse?: true;
}

/** What a run continued from, besides the commit. */
export type Continued = { startBranch?: string } | (Corrected & { startBranch?: string });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function outputTail(result: CommandResult): string {
  const output = [result.stdout, result.stderr]
    .filter((stream) => stream.trim())
    .join("\n")
    .trim();
  const tail = scrubbedTail(output, MAX_OUTPUT_CHARS);
  if (output.length <= MAX_OUTPUT_CHARS) return tail;
  return `[output truncated to the last ${MAX_OUTPUT_CHARS} characters]\n${tail}`;
}

class CommandFailure extends Error {
  constructor(
    message: string,
    readonly timedOut: boolean,
  ) {
    super(message);
  }
}

function failure(label: string, result: CommandResult, note = ""): CommandFailure {
  const suffix = note ? ` (${note})` : "";
  return new CommandFailure(
    result.timedOut
      ? `${label} timed out after ${TIMEOUT_MS}ms${suffix}`
      : `${label} failed (exit ${result.code})${suffix}: ${outputTail(result)}`,
    result.timedOut,
  );
}

function lastPrUrl(text: string): string {
  const matches = text.match(PR_URL);
  return matches ? matches[matches.length - 1] : "";
}

export type PrSubject = Pick<ClaimedTask, "taskKey" | "title">;

function prTitle(task: PrSubject): string {
  const title = scrub(`${task.taskKey}: ${task.title}`)
    .replace(/\s+/g, " ")
    .trim();
  return title.length <= MAX_TITLE_CHARS
    ? title
    : `${title.slice(0, MAX_TITLE_CHARS - 3)}...`;
}

// Scrubbed here as well as on the board path. The PR body is the more public sink of the two —
// on a public repository a secret the agent quoted is published verbatim, while the board copy
// already showed [redacted] (BP-306).
export function prBody(summary: string, checks: DescribedCheck[] = [], continuedFrom: string | null = null): string {
  const passed = workerSection(checks, continuedFrom);
  const room = MAX_BODY_CHARS - (passed ? passed.length + 2 : 0);
  // The agent writes the summary, so a heading of the worker's own in it is removed: only the
  // section below the rule is the worker's word
  let body = scrub(summary)
    .split("\n")
    .filter((line) => !WORKER_HEADING.test(line))
    .join("\n")
    .trim();
  if (body.length > room) {
    const noteFor = (kept: number) => `\n\n[summary truncated to ${kept} characters]`;
    const kept = room - noteFor(room).length;
    body = `${body.slice(0, kept)}${noteFor(kept)}`;
  }
  return passed ? `${body}\n\n${passed}`.trim() : body;
}

const CHECKS_HEADING = "### Checks run by the worker, not written by the agent";
const RELATED_HEADING = "### Pull requests in the task's other repositories, listed by the worker";
const BASE_MOVED_HEADING = "### The base branch changed the same files meanwhile, found by the worker";
const MAX_MOVED_FILES = 20;
// A heading, not a sentence: a Markdown heading or a whole line in bold, about checks and the
// worker. The rule above the worker's own section and the "not written by the agent" label are
// what a reader goes by; this keeps the obvious impostor out of the body (BP-780 review).
// What the worker writes under its rules: the checks it ran, and the pull requests it listed from the
// same run. "Related" alone is enough for the second; "pull request(s) ... other" catches the
// worker's own wording being copied.
const WORKER_HEADING_TEXT = String.raw`(?:checks?\b|related\s+pull\s+requests?\b|pull requests?\b[^\n]*\bother\b|(?:the\s+)?base\s+branch\s+changed\b)[^\n]*`;
const WORKER_HEADING = new RegExp(
  String.raw`^\s*(?:#{1,6}\s*${WORKER_HEADING_TEXT}|(?:\*\*|__)\s*${WORKER_HEADING_TEXT}(?:\*\*|__))\s*$`,
  "i",
);

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${seconds % 60} s`;
}

// Written by the worker, not by the agent: what the agent says it ran is not evidence of what ran.
function workerSection(checks: DescribedCheck[], continuedFrom: string | null): string {
  const continued = continuedFrom
    ? `This run continued from \`${continuedFrom.slice(0, 10)}\`. The commits up to it were there before; ${checks.length > 0 ? "the checks judged" : "this pull request has"} the whole change, those included.`
    : "";
  if (checks.length === 0) return continued ? ["---", "", continued].join("\n") : "";
  const lines = checks.map((check) => {
    if (check.result === "files-changed") {
      return `- **${check.name}**: no result for this commit, because the files it ran on could not be shown to be the commit's`;
    }
    const ran = check.commands.length
      ? `: ${check.commands.map((command) => `\`${scrub(command)}\``).join(", ")}`
      : "";
    return `- **${check.name}**${ran} (${formatDuration(check.durationMs)})`;
  });
  return ["---", "", CHECKS_HEADING, "", ...lines, ...(continued ? ["", continued] : [])].join("\n");
}

// A file name is the agent's or a colleague's word: one line, and no backtick to close the span
const inCode = (text: string) => `\`${scrub(text).replace(/[\p{Cc}\u2028\u2029`]+/gu, " ")}\``;

// The whole of what baseMovedSection writes and nothing looser: the rest of the description is somebody's own
const BASE_MOVED_SECTION = new RegExp(
  String.raw`(?:^|\n)---\r?\n\r?\n${BASE_MOVED_HEADING}\r?\n\r?\n` +
    "`[^`\n]*` moved from `[0-9a-f]{1,10}` to `[0-9a-f]{1,10}` after this change was started, and changed " +
    String.raw`(?:a file|\d+ files) this pull request changes too\. Check that merging it keeps both:\r?\n\r?\n` +
    String.raw`- [^\n]*(?:\n- [^\n]*)*(?=\n|$)`,
  "g",
);

// The last, since the worker writes below what was there
function withoutBaseMoved(body: string): string {
  const section = [...body.matchAll(BASE_MOVED_SECTION)].at(-1);
  if (!section) return body;
  const around = [body.slice(0, section.index).trimEnd(), body.slice(section.index + section[0].length).trimStart()];
  return around.filter(Boolean).join("\n\n");
}

function baseMovedSection({ branch, from, to, files }: BaseMoved): string {
  const more = files.length - MAX_MOVED_FILES;
  return [
    "---",
    "",
    BASE_MOVED_HEADING,
    "",
    `${inCode(branch)} moved from ${inCode(from.slice(0, 10))} to ${inCode(to.slice(0, 10))} after this change was started, and changed ${files.length === 1 ? "a file" : `${files.length} files`} this pull request changes too. Check that merging it keeps both:`,
    "",
    ...files.slice(0, MAX_MOVED_FILES).map((file) => `- ${inCode(file)}`),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ].join("\n");
}

const SCP_REMOTE = /^[\w.-]+@([a-z0-9.-]+\.[a-z]{2,}):([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;
const URL_REMOTE = /^(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?([a-z0-9.-]+\.[a-z]{2,})\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;

/**
 * `owner/repo`, or `host/owner/repo` for any host but github.com, from a remote the server named, in
 * the form `gh repo view` takes. Null for anything else, an alias only this machine's ssh config can
 * resolve included: gh must never be pointed at a string this did not understand.
 */
export function repositoryOf(remote: string): string | null {
  const trimmed = remote.trim();
  const match = SCP_REMOTE.exec(trimmed) ?? URL_REMOTE.exec(trimmed);
  if (!match) return null;
  const [, host, owner, repo] = match;
  if (host.startsWith("-") || host.startsWith(".") || host.includes("..")) return null;
  if (owner.startsWith(".") || repo.startsWith(".") || owner.startsWith("-") || repo.startsWith("-")) return null;
  return host.toLowerCase() === "github.com" ? `${owner}/${repo}` : `${host.toLowerCase()}/${owner}/${repo}`;
}

export function pullRequestRepository(prUrl: string): { host: string; owner: string; repo: string } | null {
  let url: URL;
  try {
    url = new URL(prUrl);
  } catch {
    return null;
  }
  const [owner, repo, pull] = url.pathname.split("/").filter(Boolean);
  if (!owner || !repo || pull !== "pull") return null;
  return { host: url.host, owner, repo };
}

/** In the words of `repositoryOf`, or null where the address is not a pull request's. */
export function repositoryOfPullRequest(prUrl: string): string | null {
  const repository = PR_URL_EXACT.test(prUrl) ? pullRequestRepository(prUrl) : null;
  return repository && named(repository);
}

const named = ({ host, owner, repo }: { host: string; owner: string; repo: string }): string =>
  `${host === "github.com" ? "" : `${host}/`}${owner}/${repo}`;

export function repoArgs(prUrl: string): string[] {
  const repository = pullRequestRepository(prUrl);
  return repository ? ["--repo", named(repository)] : [];
}

type MergeState = "merged" | "unmerged" | "unknown";

/** Merged now, or left with GitHub's auto-merge armed until its required checks and reviews pass. */
export type MergeOutcome = "merged" | "queued";

// In this order of preference, so a repository that allows a merge commit gets one, as it always did
const MERGE_METHODS = [
  ["mergeCommitAllowed", "--merge"],
  ["squashMergeAllowed", "--squash"],
  ["rebaseMergeAllowed", "--rebase"],
] as const;

const MERGE_SETTINGS_QUERY =
  "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed}}";

// Order matters for credential.helper: the empty value clears whatever the repository or a global
// file configured, and the entry after it names the one helper we trust. Clearing alone would be a
// regression — GIT_CONFIG_GLOBAL below also hides the helper `gh auth setup-git` installs, so an
// https remote would stop authenticating.
function hardenedConfig(ghPath: string): ReadonlyArray<readonly [string, string]> {
  return [
    ["core.hooksPath", "/dev/null"],
    ["core.fsmonitor", "false"],
    ["core.pager", "cat"],
    ["core.sshCommand", "ssh"],
    // Named by git when it wants a password and no helper answered. Empty disables it.
    ["core.askPass", ""],
    ["credential.helper", ""],
    // By path: git runs the helper through a shell, with GH_TOKEN set (BP-733). No gh, no helper.
    ...(isAbsolute(ghPath) ? [["credential.helper", `!${shellQuoted(ghPath)} auth git-credential`] as const] : []),
    // The transport, not the configuration, was the way through: `ext::` hands the URL to a program.
    // The agent cannot set our environment, but it can rewrite where the push goes —
    // `remote.origin.pushurl`, `remote.origin.url`, or `url.<ext::…>.insteadOf` — and the transport
    // is the one chokepoint that catches all three at once.
    //
    // `file` is refused for the same reason. It looks harmless — no program in the URL — but a local
    // push runs git-receive-pack against the destination, and that repository's own post-receive
    // hook then runs holding this environment. It does NOT inherit the hooksPath above; that was
    // assumed here once and the test written to confirm it failed instead.
    ["protocol.ext.allow", "never"],
    ["protocol.file.allow", "never"],
    // Signing runs a program the checkout gets to name — `gpg.program`, or ssh's key command — and
    // `push.gpgSign` reaches it on the push the same way `commit.gpgsign` reaches it on the commit.
    // The scan in front of the push refuses those keys since BP-516, so this is the second line; it
    // is here because the commit path has both and the push had only the scan.
    ["commit.gpgSign", "false"],
    ["push.gpgSign", "false"],
    // A push or fetch that recurses into a submodule runs git inside it, under that repository's
    // own config — both measured on git 2.54.0, and both outrank `submodule.recurse` (BP-803).
    ["push.recurseSubmodules", "no"],
    ["fetch.recurseSubmodules", "false"],
    // A file under .git that answers who a commit's parents are, in place of the commit (BP-1292)
    ["core.commitGraph", "false"],
  ];
}

function shellQuoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// `remote.<name>.receivepack` is deliberately not in the list above: git keeps the **first** value
// it is given for it rather than the last, so a repository setting wins over any override — with
// "more than one receivepack given, using the first" on stderr and exit 0, which nothing reads.
// The command line is the only place it can be won, so push passes it as a flag.
const RECEIVE_PACK = "--receive-pack=git-receive-pack";
const UPLOAD_PACK = "--upload-pack=git-upload-pack";

const LAST_ASIDE = 50;
const MAX_ASIDE_REFUSALS = 3;
const REF_REFUSED = /\[(?:remote )?rejected\]/;
// Git's own status line: what a hook prints reaches stderr too, behind `remote: `
const DECLINED = /^ ! \[remote rejected\] .*\((?:[^()]*\bdeclined\b|refusing to allow\b).*\)\s*$/m;
const NOT_PUSHED_SAYS_GH = /must first push the current branch/;
export const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHORT = 10;
const AUTHORS_READ = 50;
const AUTHORS_NAMED = 3;
const MAX_AUTHOR_CHARS = 60;

// Anybody who can push chooses this text, and it ends up in a board comment
function authorName(raw: string): string {
  return raw
    .replace(/[^\p{L}\p{M}\p{N} .'-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_AUTHOR_CHARS);
}

/** The remote answered and would not take this ref, as against a push that never got an answer. */
export class RefusedRefError extends Error {
  constructor(
    message: string,
    /** By a rule of the server's, and not for a fault of its own or a branch that moved. */
    readonly declined: boolean,
  ) {
    super(message);
  }
}

/** Whether pushing the same commits again would end the same way, or has nothing left to do. */
export function isUndeliverable(error: unknown): boolean {
  if (error instanceof KeptHereError) return true;
  if (error instanceof BranchTakenError) return error.savedTo !== "" || error.declined;
  return error instanceof RefusedRefError && error.declined;
}

interface Next extends Pushed {
  forwardOnly: boolean;
  baseSha: string;
}

interface Missing {
  commit: string;
  why: string;
}

type Standing = { kind: "free" } | { kind: "already-there" } | { kind: "taken"; why: string } | ({ kind: "not-ours" } & Missing);

// `core.gitProxy` is the receivepack quirk a second time: git keeps the **first** proxy entry it
// finds, so the repository's outranks anything the list above could say. Measured on git 2.50.1 —
// `none`, `none for *` and the empty string were each tried as an override and each lost, while a
// `git://` pushurl plus a planted proxy ran the agent's program holding GH_TOKEN, GITHUB_TOKEN and
// SSH_AUTH_SOCK. The environment is the one layer that wins, and an empty value there means "no
// proxy" rather than "fall through to the config", which is what makes it the fix. Refusing
// protocol.git would also work and costs the transport: with no proxy of the agent's choosing left
// to run, git:// is no more dangerous than https, and it is what the integration suite pushes over.
//
// NOSYSTEM drops /etc/gitconfig; GLOBAL=/dev/null drops ~/.gitconfig, which is as reachable to the
// agent as the repository's own — it holds HOME. The repository config cannot be pointed elsewhere,
// so the keys above override it instead, at the highest precedence git has.
export function hardenedGitConfig(ghPath: string): NodeJS.ProcessEnv {
  const config = hardenedConfig(ghPath);
  const env: NodeJS.ProcessEnv = {
    ...GIT_SAFE_ENV,
    GIT_CONFIG_GLOBAL: NO_GLOBAL_CONFIG,
    GIT_PROXY_COMMAND: "",
    GIT_CONFIG_COUNT: String(config.length),
  };
  config.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

// Both names, not just the one gh prefers: an inherited GITHUB_TOKEN would otherwise decide the
// identity behind the pin's back, and the failure it produces is a push that succeeds as the
// wrong account rather than one that fails.
export function deliveryEnv(ghPath: string, githubToken?: string): NodeJS.ProcessEnv {
  const token = githubToken?.trim();
  return {
    ...childEnv(["SSH_AUTH_SOCK", "GH_TOKEN", "GITHUB_TOKEN", "GH_CONFIG_DIR", "XDG_CONFIG_HOME"]),
    ...(token ? { GH_TOKEN: token, GITHUB_TOKEN: token } : {}),
    ...hardenedGitConfig(ghPath),
  };
}

// githubToken is the operator's pinned account, resolved by name at startup. Absent means what it
// has always meant: gh resolves its own identity from the keyring, and pushes act as whichever
// account is active. Present means the identity travels with the call, so a `gh auth switch` in
// another terminal — global machine state, shared with every process on the box — cannot decide
// mid-run who this worker pushes as (BP-373).
export function createDelivery(
  runner: Runner,
  gitPath: string,
  ghPath: string,
  baseBranch?: string,
  githubToken?: string,
  pushedCommits: PushedCommits = NOTHING_PUSHED,
  continuedFrom: string | null = null,
  startBranch = "",
  corrects: Corrected | null = null,
): Delivery {
  // The second sink baseBranch reaches, after `git diff`. applyPolicy already refuses anything
  // that is not a ref name; dropping the flag here rather than passing it on means the worst a
  // value that got past it can do is open the pull request against the repository's own default.
  const trimmedBase = baseBranch?.trim() ?? "";
  const baseArgs =
    trimmedBase && isGitRefName(trimmedBase) ? ["--base", trimmedBase] : [];
  // Delivery is the one place that may carry the credentials git and gh need for the remote — and
  // it runs inside the worktree the agent just wrote. The command is ours; what git *executes* on
  // our behalf is not. Every key below is a "run this program" hook, and the agent holds
  // `Bash(git *)` plus Write, so it can set any of them in the repository config — which a linked
  // worktree shares with the main clone, so what it plants outlives the run.
  //
  // Through GIT_CONFIG_* rather than `-c`, because the environment reaches the git that `gh`
  // shells out to; `-c` covers only the process we spawn ourselves. That is also why delivery does
  // not use git-safety's gitArgs like every other call site: hardenedConfig() carries the same keys
  // and more, at the same precedence, and reaches gh's inner invocations as well.
  function run(
    command: string,
    args: string[],
    cwd: string,
    alsoEnv: NodeJS.ProcessEnv = {},
  ): Promise<CommandResult> {
    return runner.run(command, args, {
      cwd,
      timeoutMs: TIMEOUT_MS,
      env: { ...deliveryEnv(ghPath, githubToken), ...alsoEnv },
    });
  }

  // A second line, not the first: hardenedConfig() overrides the keys it names, and this refuses
  // the push outright if the agent wrote an executable key at all — including one the list does
  // not name. Push is where it is worth paying for, being the call that hands the checkout's own
  // config a credential; gh carries its token in the environment, so openPr and merge do not.
  async function refuseIfPlanted(worktreePath: string): Promise<void> {
    const planted = await plantedConfig(runner, gitPath, worktreePath);
    if (planted) {
      throw new Error(
        `refusing to push: the checkout's git config sets ${planted}, which was not there when the repository was approved`,
      );
    }
  }

  // After the last gate nothing else asks: a Test gate runs the agent's code and can leave a nested
  // repository behind, and `gh pr create` counts uncommitted changes with a `git status` of its own
  // inside the worktree (BP-803).
  async function refuseIfNested(worktreePath: string, what: string): Promise<void> {
    const nested = await nestedRepositories(runner, gitPath, worktreePath);
    if (nested) throw new Error(`refusing to ${what}: ${nested.detail}`);
  }

  async function pullRequestState(
    cwd: string,
    prUrl: string,
  ): Promise<PullRequestState> {
    const result = await run(
      requireToolPath("gh", ghPath),
      ["pr", "view", prUrl, "--json", "state", ...repoArgs(prUrl)],
      cwd,
    );
    if (result.code !== 0) return "unknown";
    try {
      const parsed: unknown = JSON.parse(result.stdout);
      if (!isRecord(parsed) || typeof parsed.state !== "string")
        return "unknown";
      if (parsed.state === "MERGED") return "merged";
      if (parsed.state === "CLOSED") return "closed";
      return parsed.state === "OPEN" ? "open" : "unknown";
    } catch {
      return "unknown";
    }
  }

  async function pullRequest(cwd: string, prUrl: string): Promise<PullRequestNow | null> {
    const fields = "state,headRefOid,headRefName,baseRefName,isCrossRepository,autoMergeRequest";
    const result = await run(requireToolPath("gh", ghPath), ["pr", "view", prUrl, "--json", fields, ...repoArgs(prUrl)], cwd);
    return result.code === 0 ? pullRequestIn(result.stdout) : null;
  }

  /** What GitHub shows afterwards. Throws where that is still on. */
  async function disableAutoMerge(cwd: string, prUrl: string): Promise<PullRequestNow> {
    const repo = repoArgs(prUrl);
    if (repo.length === 0) throw new Error(`refusing to change ${prUrl}: it names no repository`);
    const result = await run(requireToolPath("gh", ghPath), ["pr", "merge", prUrl, "--disable-auto", ...repo], cwd);
    const now = await pullRequest(cwd, prUrl);
    if (now && (now.state !== "open" || !now.autoMerge)) return now;
    throw result.code === 0 ? new Error(now ? "GitHub still shows auto-merge as on" : "GitHub did not say that it is off") : failure("gh pr merge --disable-auto", result);
  }

  const settledMeanwhile = ({ state }: PullRequestNow): string => (state === "open" ? "" : `it was ${state} meanwhile`);

  /** Asked last before a push to a pull request: with auto-merge on, a commit no check has judged yet, or one refused, could merge itself. */
  async function notReadyForAPush(worktreePath: string): Promise<string> {
    if (!corrects) return "";
    const now = await pullRequest(worktreePath, corrects.prUrl);
    if (!now) throw new Error(`GitHub did not say whether auto-merge is on for ${corrects.prUrl}, so nothing was pushed to it`);
    if (now.state !== "open" || !now.autoMerge) return settledMeanwhile(now);
    try {
      const after = await disableAutoMerge(worktreePath, corrects.prUrl);
      if (after.state === "open") await corrects.autoMergeTurnedOff?.();
      return settledMeanwhile(after);
    } catch (error) {
      return `auto-merge is on for it and could not be turned off (${(error as Error).message})`;
    }
  }

  /** The newest commit of the pull request that this run began from or added to it. */
  let onPullRequest = corrects?.head ?? "";

  /** Why what corrects a pull request does not go to its branch any more, or null. */
  async function correctedMeanwhile(worktreePath: string, address: string, branch: string, head: string | undefined, commit: string): Promise<Standing | null> {
    if (!corrects) return null;
    const now = await pullRequest(worktreePath, corrects.prUrl);
    if (!now) throw new Error(`GitHub did not say whether ${corrects.prUrl} is still open, so nothing was pushed to it`);
    if (now.state === "open" && head === undefined) return { kind: "taken", why: `\`${branch}\` is no longer on the remote` };
    // A merge often deletes the branch, and GitHub goes on naming the commit it was at
    const at = head ?? now.head;
    if (at !== onPullRequest) await fetchRefs(worktreePath, address, head === undefined ? `refs/pull/${corrects.prUrl.split("/").at(-1)}/head` : `refs/heads/${branch}`);
    if (now.state !== "open" && (await holds(worktreePath, at, commit))) return { kind: "already-there" };
    if (at !== onPullRequest && !(await holds(worktreePath, at, onPullRequest))) {
      return { kind: "not-ours", commit: onPullRequest, why: `${head === undefined ? corrects.prUrl : `\`${branch}\` on the remote`} is at \`${at.slice(0, SHORT)}\` and no longer holds \`${onPullRequest.slice(0, SHORT)}\`, which a push would put back` };
    }
    return now.state === "open" ? null : { kind: "taken", why: settledMeanwhile(now) };
  }

  async function mergeState(
    worktreePath: string,
    prUrl: string,
  ): Promise<MergeState> {
    const state = await pullRequestState(worktreePath, prUrl);
    if (state === "unknown") return "unknown";
    return state === "merged" ? "merged" : "unmerged";
  }

  // The repository decides how it may be merged; a flag picked here is refused wherever that method
  // is switched off. Unanswered, the old `--merge` without `--auto` is what is left to try.
  async function mergeSettings(
    worktreePath: string,
    prUrl: string,
  ): Promise<{ method: string; auto: boolean }> {
    const fallback = { method: "--merge", auto: false };
    const repository = pullRequestRepository(prUrl);
    if (!repository) return fallback;
    const result = await run(
      requireToolPath("gh", ghPath),
      [
        "api",
        "graphql",
        "--hostname",
        repository.host,
        "-f",
        `query=${MERGE_SETTINGS_QUERY}`,
        "-f",
        `owner=${repository.owner}`,
        "-f",
        `name=${repository.repo}`,
      ],
      worktreePath,
    );
    if (result.code !== 0) return fallback;
    try {
      const parsed: unknown = JSON.parse(result.stdout);
      const settings = isRecord(parsed) && isRecord(parsed.data) && isRecord(parsed.data.repository)
        ? parsed.data.repository
        : null;
      if (!settings) return fallback;
      const method = MERGE_METHODS.find(([allowed]) => settings[allowed] === true)?.[1];
      return { method: method ?? fallback.method, auto: settings.autoMergeAllowed === true };
    } catch {
      return fallback;
    }
  }

  async function editBody(worktreePath: string, prUrl: string, edit: (body: string) => string): Promise<void> {
    const repo = repoArgs(prUrl);
    if (repo.length === 0) {
      throw new Error(`refusing to edit ${prUrl}: it names no repository, so gh would read the local checkout`);
    }
    const gh = requireToolPath("gh", ghPath);
    const view = await run(gh, ["pr", "view", prUrl, "--json", "body", ...repo], worktreePath);
    if (view.code !== 0) throw failure("gh pr view", view);
    let body: unknown;
    try {
      const parsed: unknown = JSON.parse(view.stdout);
      body = isRecord(parsed) ? parsed.body : undefined;
    } catch {
      body = undefined;
    }
    if (typeof body !== "string") throw new Error(`gh pr view printed no description for ${prUrl}`);
    const edited = edit(body);
    if (edited === body) return;
    const result = await run(gh, ["pr", "edit", prUrl, "--body", edited, ...repo], worktreePath);
    if (result.code !== 0) throw failure("gh pr edit", result);
  }

  async function refuseUnpushable(worktreePath: string, branch: string, commit: string): Promise<void> {
    // Refused rather than falling back to the branch name: the worktree's ref store is exactly
    // what an agent running inside it can rewrite, so a push that trusts the branch name sends
    // whatever that store now says HEAD is, not what a reviewer approved (BP-382).
    if (!commit) throw new Error("refusing to push: no commit was named");
    // BP-327's refusal, preserved across BP-382's refspec form: refuseOptionShapedPositionals
    // only ever sees the composed refspec, whose first character is the commit's, so an
    // option-shaped branch would slip past a guard that used to catch it. Refused on the name
    // itself rather than trusting where it happens to land inside the string.
    //
    // The whole ref-name shape rather than the leading dash alone, because the refspec form gave
    // the string a second way to be read: git splits a push refspec at its **last** colon, so a
    // branch carrying one re-splits `<commit>:refs/heads/<branch>` and sends a different source
    // to a different destination. Measured on git 2.50.1 — with a colon in the branch the src
    // refspec git reported was neither the commit nor the branch. isGitRefName is the same check
    // applyPolicy spends on baseBranch, and a branch here is always `<taskKey>/worker`.
    if (!isGitRefName(branch)) {
      throw new Error(
        `refusing to push: ${JSON.stringify(branch)} is not a git ref name, and the push refspec is built from it`,
      );
    }
    await refuseIfPlanted(worktreePath);
    await refuseIfNested(worktreePath, "push");
  }

  /** Where a push to origin goes, which `remote.origin.pushurl` can make another repository than a fetch reads. */
  async function pushAddress(worktreePath: string): Promise<string> {
    const [fetched, pushed] = [
      await run(requireGitPath(gitPath), ["remote", "get-url", "origin"], worktreePath),
      await run(requireGitPath(gitPath), ["remote", "get-url", "--push", "origin"], worktreePath),
    ];
    for (const result of [fetched, pushed]) if (result.code !== 0) throw failure("git remote get-url", result);
    return pushed.stdout.trim() === fetched.stdout.trim() ? "origin" : pushed.stdout.trim();
  }

  // gh finds `branch` in the repository the pull request goes to, and wants `owner:branch` for a fork's
  async function headFor(worktreePath: string, branch: string): Promise<string | null> {
    const pushed = await run(requireGitPath(gitPath), ["remote", "get-url", "--push", "origin"], worktreePath);
    const target = await run(requireToolPath("gh", ghPath), ["repo", "view", "--json", "owner", "--jq", ".owner.login"], worktreePath);
    const owner = repositoryOf(pushed.stdout)?.split("/").at(-2);
    const base = target.code === 0 ? target.stdout.trim() : "";
    if (!owner || !base) return null;
    return owner.toLowerCase() === base.toLowerCase() ? branch : `${owner}:${branch}`;
  }

  /** The commits at `branch` and at every `<branch>-…`, read from the remote and never from the clone's refs. */
  const remoteHeads = (worktreePath: string, address: string, branch: string) => readHeads(worktreePath, address, [branch, `${branch}-*`]);

  async function readHeads(worktreePath: string, address: string, names: string[]): Promise<Map<string, string>> {
    const prefix = "refs/heads/";
    const result = await run(
      requireGitPath(gitPath),
      ["ls-remote", UPLOAD_PACK, "--", address, ...names.map((name) => `${prefix}${name}`)],
      worktreePath,
    );
    if (result.code !== 0) throw failure("git ls-remote", result);
    const heads = new Map<string, string>();
    for (const line of result.stdout.split("\n")) {
      const [sha, ref] = line.trim().split(/\s+/);
      if (OBJECT_ID.test(sha) && ref?.startsWith(prefix)) heads.set(ref.slice(prefix.length), sha);
    }
    return heads;
  }

  const nextFor = (branch: string, commit: string, baseSha: string): Next =>
    continuedFrom
      ? { commit, base: builtOn(pushedCommits, branch, continuedFrom), forwardOnly: true, baseSha }
      : { commit, base: baseSha, forwardOnly: false, baseSha };

  const ownPush = (branch: string, head: string) => pushedCommits.ours(branch).find((each) => each.commit === head);

  async function mayReplace(worktreePath: string, branch: string, head: string | undefined, next: Next): Promise<boolean> {
    if (head === undefined || head === next.commit) return true;
    if (next.forwardOnly) return holds(worktreePath, next.commit, head);
    const own = ownPush(branch, head);
    return own !== undefined && (await holds(worktreePath, next.base, own.base));
  }

  async function pushOver(worktreePath: string, branch: string, next: Next, head: string | undefined): Promise<void> {
    const entry: Pushed = { commit: next.commit, base: next.base };
    if (head === next.commit) return pushedCommits.pushed(branch, entry);
    pushedCommits.pushing(branch, entry);
    // The expected commit is named: a bare --force-with-lease compares with the clone's tracking ref,
    // which any `git fetch` in the checkout moves onto somebody else's commit. Empty means "no such branch"
    // -- keeps the refspec in git's positional slot: without it a name beginning with a dash is
    // read as an option, and --receive-pack=<cmd> would run that command on the remote
    // --no-verify says the same thing as core.hooksPath above, in the one place it matters most:
    // two independent ways for a planted pre-push to be skipped, rather than one
    // No -u: git declines to set an upstream when the refspec's source is a raw object id, and
    // does so silently, exit 0 and no message. Keeping the flag would only claim a tracking
    // branch the operator does not get — and the worktree this run keeps on failure is exactly
    // where somebody would type `git push` and find out.
    const result = await run(
      requireGitPath(gitPath),
      refuseOptionShapedPositionals([
        "push",
        "--no-verify",
        RECEIVE_PACK,
        // A lease is permission to force: without one the push is a fast-forward or it is refused
        ...(next.forwardOnly ? [] : [`--force-with-lease=refs/heads/${branch}:${head ?? ""}`]),
        "origin",
        "--",
        `${next.commit}:refs/heads/${branch}`,
      ]),
      worktreePath,
      { LC_ALL: "C" },
    );
    if (result.code !== 0) {
      const failed = failure("git push", result);
      throw REF_REFUSED.test(`${result.stdout}\n${result.stderr}`) ? new RefusedRefError(failed.message, DECLINED.test(result.stderr)) : failed;
    }
    pushedCommits.pushed(branch, entry);
  }

  const holds = async (worktreePath: string, base: string, commit: string): Promise<boolean> =>
    OBJECT_ID.test(base) && OBJECT_ID.test(commit) && (await isAncestor(worktreePath, commit, base));

  async function isAncestor(worktreePath: string, ancestor: string, of: string): Promise<boolean> {
    const result = await run(
      requireGitPath(gitPath),
      ["merge-base", "--is-ancestor", ancestor, of],
      worktreePath,
    );
    return result.code === 0;
  }

  // --refmap= leaves the checkout's own tracking refs where the person's last fetch put them
  const fetchRefs = (worktreePath: string, address: string, ...refs: string[]): Promise<CommandResult> =>
    run(
      requireGitPath(gitPath),
      ["fetch", "--no-tags", "--no-write-fetch-head", "--refmap=", UPLOAD_PACK, "--", address, ...refs],
      worktreePath,
    );
  const fetchBranch = (worktreePath: string, address: string, ...branches: string[]) => fetchRefs(worktreePath, address, ...branches.map((branch) => `refs/heads/${branch}`));

  /**
   * What no branch may get the commit for, or null: a commit under it that a push would put back, since none of
   * the branch, the base branch and the branch the run was started from has it now. Commits are compared and not
   * what is in files: content tells nobody who took what off (BP-1335). The work's own commits that never left
   * this machine are no reason, and neither is one of which the branch or base has an exact copy, as after a rebase.
   */
  async function standsOnTakenOff(worktreePath: string, address: string, branch: string, next: Next): Promise<Missing | null> {
    if (!next.forwardOnly) return null;
    const own = await ownCommits(worktreePath, branch, next);
    const published = pushedCommits.published(branch).filter((each) => OBJECT_ID.test(each));
    const everThere = new Set(published.length > 0 ? await beyond(worktreePath, published, [next.baseSha]) : []);
    let missing = (await beyond(worktreePath, [next.commit], [next.baseSha])).filter((each) => everThere.has(each) || !own.has(each));
    for (const from of new Set([address, "origin"])) {
      if (missing.length === 0) return null;
      const names = [...new Set([branch, trimmedBase, startBranch])].filter(isGitRefName);
      const heads = await readHeads(worktreePath, from, names);
      const there = names.filter((name) => heads.has(name));
      if (there.length === 0) continue;
      const fetched = await fetchBranch(worktreePath, from, ...there);
      if (fetched.code !== 0) throw failure("git fetch", fetched, `to look for ${missing[0].slice(0, 10)} on the remote`);
      const left = new Set(await beyond(worktreePath, [next.commit], there.map((name) => heads.get(name)!)));
      for (const name of there.filter((each) => each === branch || each === trimmedBase)) {
        for (const copied of await copiedOn(worktreePath, heads.get(name)!, next.commit)) left.delete(copied);
      }
      missing = missing.filter((each) => left.has(each));
    }
    if (missing.length === 0) return null;
    const [commit] = missing;
    const by = own.has(commit) ? "" : await authorsOf(worktreePath, commit, [`${commit}^@`]);
    return { commit, why: `it stands on \`${commit.slice(0, 10)}\`${by ? ` by ${by}` : ""}, which is not on \`${branch}\` now` };
  }

  /** The commits of this machine's own up to `next`, pushed or not. */
  async function ownCommits(worktreePath: string, branch: string, next: Next): Promise<Set<string>> {
    const own = new Set(continuedFrom ? await beyond(worktreePath, [next.commit], [continuedFrom]) : []);
    for (const { commit, base } of pushedCommits.made(branch)) {
      if (!(await holds(worktreePath, commit, base))) continue;
      for (const each of await beyond(worktreePath, [commit], [base])) own.add(each);
    }
    return own;
  }

  /** The commits under `tips` and under none of `bases`, newest first. */
  async function beyond(worktreePath: string, tips: string[], bases: string[]): Promise<string[]> {
    const listed = await run(requireGitPath(gitPath), ["rev-list", "--topo-order", "--ignore-missing", ...tips, "--not", ...bases, "--"], worktreePath);
    if (listed.code !== 0) throw failure("git rev-list", listed);
    return listed.stdout.split("\n").filter(Boolean);
  }

  /** The commits up to `commit` whose very patch `head` has under another id. A merge or an empty commit has no patch to go by. */
  async function copiedOn(worktreePath: string, head: string, commit: string): Promise<string[]> {
    const marked = await run(
      requireGitPath(gitPath),
      ["rev-list", "--cherry-mark", "--right-only", "--no-merges", "--full-history", `${head}...${commit}`, "--", "."],
      worktreePath,
    );
    if (marked.code !== 0) throw failure("git rev-list", marked);
    return marked.stdout.split("\n").filter((line) => line.startsWith("=")).map((line) => line.slice(1));
  }

  /**
   * One branch for everything on `missing`, or each attempt at the task would leave one more: it moves on
   * from the worker's own earlier work, and never from a commit of somebody else's.
   */
  async function keepHere(worktreePath: string, branch: string, next: Next, { commit: missing, why }: Missing): Promise<KeptHereError> {
    const own = await ownCommits(worktreePath, branch, next);
    const git = (...args: string[]) => run(requireGitPath(gitPath), args, worktreePath);
    let refused: CommandResult | null = null;
    for (const on of [missing, next.commit]) {
      const kept = keptBranch(corrects?.taskKey ?? branch.split("/")[0], on);
      const made = await git("branch", "--no-track", "--", kept, next.commit);
      if (made.code === 0 || (await isAncestor(worktreePath, next.commit, `refs/heads/${kept}`))) return new KeptHereError(why, kept, branch);
      refused = made;
      const tip = (await git("rev-parse", "--verify", "--quiet", `refs/heads/${kept}^{commit}`)).stdout.trim();
      if (!OBJECT_ID.test(tip) || !(await beyond(worktreePath, [tip], [missing, next.commit])).every((each) => own.has(each))) continue;
      if ((await git("branch", "--force", "--no-track", "--", kept, next.commit)).code === 0) return new KeptHereError(why, kept, branch);
    }
    throw failure("git branch", refused!, why);
  }

  async function standingOf(
    worktreePath: string,
    address: string,
    branch: string,
    next: Next,
    heads: Map<string, string>,
  ): Promise<Standing> {
    const head = heads.get(branch);
    if (corrects) {
      const left = await correctedMeanwhile(worktreePath, address, branch, head, next.commit);
      if (left) return left;
    } else {
      const missing = await standsOnTakenOff(worktreePath, address, branch, next);
      if (missing) return { kind: "not-ours", ...missing };
    }
    if (head === undefined || (await mayReplace(worktreePath, branch, head, next))) return { kind: "free" };

    await fetchBranch(worktreePath, address, branch);
    if (!next.forwardOnly && (await holds(worktreePath, next.base, head))) return { kind: "free" };
    if (await isAncestor(worktreePath, next.commit, head)) return { kind: "already-there" };

    const taken = (what: string, authors: string): Standing => ({
      kind: "taken",
      why: `\`${branch}\` on the remote is at \`${head.slice(0, 10)}\` and ${what}${authors ? `, by ${authors}` : ""}, so it was left as it is`,
    });
    if (next.forwardOnly) {
      return taken(
        "holds commits that are not under what this run continued from, which a continued run never replaces",
        await authorsOf(worktreePath, head, [next.commit]),
      );
    }

    const own = ownPush(branch, head);
    const under = own && (await holds(worktreePath, own.commit, own.base)) ? "are not" : "it could not find";
    const what = own
      ? `holds, under a commit this worker pushed, commits that ${under} in the base this run started from`
      : "holds commits this worker has no record of pushing";
    const known = own ? [next.base] : [next.commit, ...pushedCommits.ours(branch).map((each) => each.commit)];
    return taken(what, await authorsOf(worktreePath, own ? own.base : head, known));
  }

  async function authorsOf(worktreePath: string, head: string, known: string[]): Promise<string> {
    const log = await run(
      requireGitPath(gitPath),
      ["log", "--no-show-signature", "--ignore-missing", "--format=%an", "-n", String(AUTHORS_READ), head, "--not", ...known, "--"],
      worktreePath,
    );
    if (log.code !== 0) return "";
    const names = [...new Set(log.stdout.split("\n").map(authorName).filter(Boolean))];
    const named = names.slice(0, AUTHORS_NAMED).join(", ");
    return names.length > AUTHORS_NAMED ? `${named} and others` : named;
  }

  async function aside(worktreePath: string, branch: string, next: Next, heads: Map<string, string>): Promise<string> {
    let refusals = 0;
    for (let n = 2; n <= LAST_ASIDE; n++) {
      const name = `${branch}-${n}`;
      const head = heads.get(name);
      if (!(await mayReplace(worktreePath, name, head, next))) continue;
      try {
        await pushOver(worktreePath, name, next, head);
        return name;
      } catch (error) {
        if (!(error instanceof RefusedRefError) || ++refusals >= MAX_ASIDE_REFUSALS) throw error;
      }
    }
    throw new Error(`every branch from ${branch}-2 to ${branch}-${LAST_ASIDE} is taken`);
  }

  return {
    async push(worktreePath, branch, commit, baseSha) {
      if (corrects?.aside) {
        const address = await pushAddress(worktreePath);
        const standing = await correctedMeanwhile(worktreePath, address, corrects.aside, (await remoteHeads(worktreePath, address, corrects.aside)).get(corrects.aside), commit);
        if (standing?.kind === "not-ours") throw await keepHere(worktreePath, corrects.aside, nextFor(branch, commit, baseSha), standing);
        if (corrects.nowhereElse) throw await keepHere(worktreePath, corrects.aside, nextFor(branch, commit, baseSha), { commit, why: `\`${corrects.aside}\` is not this worker's own branch` });
        return createDelivery(runner, gitPath, ghPath, baseBranch, githubToken, pushedCommits, continuedFrom, startBranch).push(worktreePath, branch, commit, baseSha);
      }
      const next = nextFor(branch, commit, baseSha);
      await refuseUnpushable(worktreePath, branch, commit);
      const address = await pushAddress(worktreePath);
      const heads = await remoteHeads(worktreePath, address, branch);
      const standing = await standingOf(worktreePath, address, branch, next, heads);
      if (standing.kind === "already-there") return;
      if (standing.kind === "not-ours") throw await keepHere(worktreePath, branch, next, standing);
      const unready = standing.kind === "free" ? await notReadyForAPush(worktreePath) : "";
      if (standing.kind === "free" && !unready) {
        try {
          await pushOver(worktreePath, branch, next, heads.get(branch));
          onPullRequest = commit;
          return;
        } catch (error) {
          if (error instanceof RefusedRefError) throw error;
          const after = await remoteHeads(worktreePath, address, branch).catch(() => null);
          if (after?.get(branch) === commit) return pushedCommits.pushed(branch, { commit: next.commit, base: next.base });
          // A remote still working on a push that timed out can take the commit after this read
          const timedOut = error instanceof CommandFailure && error.timedOut;
          if (after && !timedOut && after.get(branch) === heads.get(branch)) throw error;
          throw new UnansweredPushError((error as Error).message);
        }
      }

      const why = standing.kind === "free" ? unready : standing.why;
      if (corrects?.nowhereElse) throw await keepHere(worktreePath, branch, next, { commit, why });
      let savedTo = "";
      let notSaved = "";
      let declined = false;
      try {
        savedTo = await aside(worktreePath, branch, next, heads);
      } catch (error) {
        notSaved = String(error);
        declined = isUndeliverable(error);
      }
      throw corrects
        ? new NotOnPullRequestError(corrects.prUrl, why, savedTo, notSaved, declined)
        : new BranchTakenError(why, savedTo, notSaved, declined);
    },

    async takenBy(worktreePath, branch, commit, baseSha) {
      await refuseUnpushable(worktreePath, branch, commit);
      const address = await pushAddress(worktreePath);
      const heads = await remoteHeads(worktreePath, address, branch);
      const standing = await standingOf(worktreePath, address, branch, nextFor(branch, commit, baseSha), heads);
      return standing.kind === "taken" || standing.kind === "not-ours" ? standing.why : null;
    },

    async pushAside(worktreePath, branch, commit, baseSha) {
      await refuseUnpushable(worktreePath, branch, commit);
      const next = nextFor(branch, commit, baseSha);
      const address = await pushAddress(worktreePath);
      const heads = await remoteHeads(worktreePath, address, branch);
      const missing = await standsOnTakenOff(worktreePath, address, branch, next);
      if (missing) throw await keepHere(worktreePath, branch, next, missing);
      return aside(worktreePath, branch, next, heads);
    },

    continuing: (from, { startBranch: branch, ...corrected } = {}) =>
      createDelivery(runner, gitPath, ghPath, baseBranch, githubToken, pushedCommits, from, branch, "prUrl" in corrected ? corrected : null),

    async onRemote(worktreePath, branch, commit) {
      await refuseUnpushable(worktreePath, branch, commit);
      const address = await pushAddress(worktreePath);
      const head = (await remoteHeads(worktreePath, address, branch)).get(branch);
      if (head === undefined || head === commit) return head === commit;
      await fetchBranch(worktreePath, address, branch);
      return isAncestor(worktreePath, commit, head);
    },

    async holdsUnpublished(worktreePath, branch, commit, baseSha) {
      await refuseUnpushable(worktreePath, branch, commit);
      const made = pushedCommits.made(branch);
      if (made.length === 0) return false;
      const heads = await remoteHeads(worktreePath, await pushAddress(worktreePath), branch);
      const published = [baseSha, ...pushedCommits.published(branch), ...heads.values()].filter((each) => OBJECT_ID.test(each));
      const onlyHere = new Set(await beyond(worktreePath, [commit], published));
      return made.some((each) => onlyHere.has(each.commit));
    },

    async openPr(worktreePath, branch, task, summary, checks = []) {
      const gh = requireToolPath("gh", ghPath);
      if (!isGitRefName(branch)) throw new Error(`refusing to open a pull request: ${JSON.stringify(branch)} is not a git ref name`);
      await refuseIfNested(worktreePath, "open a pull request");
      const create = ["pr", "create", "--title", prTitle(task), "--body", prBody(summary, checks, continuedFrom), ...baseArgs];
      let result = await run(gh, create, worktreePath);
      // gh asks the checkout's tracking ref, which a fetch moves once somebody adds a commit on top
      if (result.code !== 0 && NOT_PUSHED_SAYS_GH.test(result.stderr)) {
        const head = await headFor(worktreePath, branch);
        if (head) result = await run(gh, [...create, "--head", head], worktreePath);
      }

      if (result.code === 0) {
        const url = lastPrUrl(result.stdout) || lastPrUrl(result.stderr);
        if (!url) {
          throw new Error(
            `gh pr create printed no pull request url: ${outputTail(result)}`,
          );
        }
        return url;
      }

      // the branch already carries an open pull request from an earlier attempt, and the push
      // above pointed it at the commits of this one
      const output = `${result.stdout}\n${result.stderr}`;
      const existing = lastPrUrl(output);
      if (existing && /already exists/i.test(output)) return existing;

      throw failure("gh pr create", result);
    },

    async isPrivate(worktreePath, remote) {
      const repository = repositoryOf(remote);
      if (!repository) return null;
      const result = await run(
        requireToolPath("gh", ghPath),
        ["repo", "view", "--json", "isPrivate", "--", repository],
        worktreePath,
      );
      if (result.code !== 0) return null;
      try {
        const parsed: unknown = JSON.parse(result.stdout);
        return isRecord(parsed) && typeof parsed.isPrivate === "boolean" ? parsed.isPrivate : null;
      } catch {
        return null;
      }
    },

    async linkRelated(worktreePath, prUrl, related) {
      const urls = related.filter((url) => PR_URL_EXACT.test(url) && url !== prUrl);
      if (urls.length === 0) return;
      // Named by the repository in the url gh printed, never by anything the server or the agent wrote
      const lines = urls.map((url) => `- ${url}`);
      const section = ["---", "", RELATED_HEADING, "", ...lines].join("\n");
      await editBody(worktreePath, prUrl, (body) => `${body.replace(/\s+$/, "")}\n\n${section}`);
    },

    async noteBaseMoved(worktreePath, prUrl, moved) {
      await editBody(worktreePath, prUrl, (body) => {
        const without = withoutBaseMoved(body);
        return moved.files.length === 0 ? without : `${without.replace(/\s+$/, "")}\n\n${baseMovedSection(moved)}`;
      });
    },

    pullRequestState,

    pullRequest,

    async turnOffAutoMerge(cwd, prUrl) {
      await disableAutoMerge(cwd, prUrl);
    },

    async merge(worktreePath, prUrl, headSha, signal) {
      // --repo keeps gh out of the local checkout: --delete-branch otherwise switches the worktree
      // to the base branch first, which git refuses while the main clone has it checked out — and
      // which checks the base out through whatever the worktree's path now is (BP-804)
      const repo = repoArgs(prUrl);
      if (repo.length === 0) {
        throw new Error(`refusing to merge ${prUrl}: it names no repository, so gh would check the base branch out in the worktree`);
      }
      if (!headSha || headSha.startsWith("-")) throw new Error(`refusing to merge ${prUrl}: no pushed commit was named`);
      const settings = await mergeSettings(worktreePath, prUrl);
      // --match-head-commit: whatever moved the branch since the push, it is not what gets merged
      const attempt = (auto: boolean) => {
        // The last moment a stop can still keep the change off the base branch
        if (signal?.aborted) throw new Error(STOPPED_BEFORE_MERGE);
        return run(
          requireToolPath("gh", ghPath),
          [
            "pr",
            "merge",
            prUrl,
            settings.method,
            ...(auto ? ["--auto"] : []),
            "--match-head-commit",
            headSha,
            ...(corrects?.keepsBranch ? [] : ["--delete-branch"]),
            ...repo,
          ],
          worktreePath,
        );
      };

      // With --auto, gh merges at once a pull request it reads as ready and otherwise leaves GitHub
      // to merge it once the base branch's required checks and reviews pass
      let result = await attempt(settings.auto);
      if (result.code === 0 && !settings.auto) return "merged";
      let state = await mergeState(worktreePath, prUrl);
      if (state === "merged") return "merged";
      if (result.code === 0) return "queued";

      // GitHub refuses to arm auto-merge where nothing is left to wait for: a base branch with no
      // protection, or a pull request gh read as pending a moment before GitHub found it clean
      if (settings.auto && state === "unmerged") {
        result = await attempt(false);
        if (result.code === 0) return "merged";
        state = await mergeState(worktreePath, prUrl);
        if (state === "merged") return "merged";
      }
      throw failure(
        "gh pr merge",
        result,
        state === "unknown" ? "merge state could not be confirmed" : "",
      );
    },
  };
}
