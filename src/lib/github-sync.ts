import crypto from "crypto";
import { forEachServedOrganisation, stillServed } from "@/lib/organisation-jobs";
import type { Types } from "mongoose";
import { raiseBoardVersion } from "@/lib/board-version";
import { connectDB } from "@/lib/db";
import type { SchedulerStart } from "@/lib/scheduler";
import { decryptSecret } from "@/lib/encryption";
import {
  type CheckedPR,
  type CiAccess,
  type CommitChecks,
  fetchChecks,
  fetchPull,
  fetchPullRequest,
  fetchPullRequests,
  GitHubRateLimited,
  GitHubRefused,
  matchPRsToTasks,
  type ParsedPR,
  parseRepoString,
  requiredChecksOf,
  withChecks,
} from "@/lib/github";
import { recordSyncSucceeded, recordTokenRejected } from "@/lib/repository-connection";
import { logActivity } from "@/lib/activity";
import { getProjectColumns } from "@/lib/columns";
import { withApprovals } from "@/lib/approvals";
import { judgeRules, rulesOf, type RuleBoard, type RuledTask } from "@/lib/column-rules";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import { notHeldAgainst, UNATTENDED } from "@/lib/task-hold";
import {
  addedLinks,
  configuredUrl,
  recordLinkChanges,
  removedLinks,
  requestsByTask,
  seenUrls,
  unseenLinks,
  writeProviderLinks,
} from "@/lib/pr-links";
import { hostOf, projectRepositoryUrl, repositoryProvider, storedRepositories } from "@/lib/repository";
import { repositoriesOfProvider, sameRepo } from "@/lib/repo-match";
import type { RepositoryFields } from "@/lib/repository";
import type { CiState, IColumnRule, ILinkedPR, IProjectColumn } from "@/types";
import { type ScopedDb } from "@/lib/db-scope";
import { getOrganisation } from "@/lib/organisation";
import { can } from "@/lib/entitlements";
import { syncGithubDeployments } from "@/lib/github-deployments";

/**
 * What a sync needs to know about a project — no more, so a `.lean()` projection satisfies it and
 * the scheduler does not have to read whole documents to call this.
 */
export type SyncableProject = RepositoryFields & {
  _id: Types.ObjectId | string;
  key: string;
  formerKeys?: string[] | null;
  githubToken?: string | null;
  githubConnection?: { missingAccess?: CiAccess[] } | null;
  columns?: IProjectColumn[] | null;
  columnRules?: IColumnRule[] | null;
  worker?: RuleBoard["worker"];
};

const DEFAULT_TICK_MS = 5 * 60 * 1000;

/**
 * How often the background sync runs. `0` turns it off — the switch an operator has when a token
 * is rate-limited elsewhere.
 *
 * A value that is not a number falls back to the default and says so, rather than reading as `NaN`
 * and silently never starting: an instance where the operator typed `5m` would otherwise be
 * indistinguishable from one where the sync is working.
 */
export function syncTickMs(raw = process.env.GITHUB_SYNC_TICK_MS): number {
  if (raw === undefined || raw === "") return DEFAULT_TICK_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    console.warn(
      `GITHUB_SYNC_TICK_MS="${raw}" is not a number of milliseconds; using ${DEFAULT_TICK_MS}`
    );
    return DEFAULT_TICK_MS;
  }
  // A floor, because this spends somebody else's rate limit: below a minute a fumbled value would
  // burn a token's hourly allowance in a few hours.
  if (parsed > 0 && parsed < 60_000) {
    console.warn(`GITHUB_SYNC_TICK_MS=${parsed} is below the 60000 floor; using 60000`);
    return 60_000;
  }
  return parsed;
}

/**
 * Carries a known answer forward when this sync could not get one.
 *
 * `withChecks` returns `unknown` for an open pull request it did not ask about — past the cap, or
 * the request failed — and `writeProviderLinks` replaces the whole array, so without this the
 * stored answer is destroyed. On a board with more than `MAX_CHECKED_PULL_REQUESTS` open pull
 * requests the ordering is deterministic, so the same ones are starved on every tick and their
 * badges would read "?" for ever; one transient 502 does the same to a single badge.
 *
 * Only when the head commit and the base branch are the same. Another commit, or a branch that requires
 * other checks, makes the old answer an answer about something else, and `unknown` is then the truth.
 *
 * When only what the base branch requires could not be read, whatever was stored stands, `running`
 * included: the next round asks about the same pull request again.
 */
function carryForward(
  read: Answered & { url: string },
  stored: ILinkedPR[] | undefined,
  /** The address the project's own spelling of the repository gives this pull request */
  alias = read.url
): StoredChecks {
  const fresh = { ...read, ciReadAt: readAtOf(read) };
  const answer = {
    ci: fresh.ci,
    ciLabel: fresh.ciLabel,
    ciUrl: fresh.ciUrl,
    ciNotReported: fresh.ciNotReported ?? false,
    ciPassed: fresh.ciPassed,
    ciReadAt: fresh.ciReadAt,
    ciDoubted: !!fresh.workflowsUnread,
  };
  const merged = fresh.state === "merged";
  // By url, not by number: since BP-631 a repointed project's task legitimately holds both
  // repositories' links, and two of them can wear the same number. Matching on the number picked
  // whichever came first, so the badge of the pull request this round DID ask about read "?"
  // instead of what the last sync knew (found in review).
  //
  // `alias` is for a repository **renamed** on GitHub while the project still names the old one: the
  // stored url is the old name and `fresh.url` the new one, and a merged pull request that lost its
  // answer there would never get another.
  const previous = (stored ?? [])
    .filter((link) => (link.provider ?? "github") === "github" && (link.url === fresh.url || link.url === alias))
    .filter((link) => !!fresh.headSha && answersFor(link, fresh))
    .sort((one, other) => readTime(other) - readTime(one))
    .at(0);

  const nobodyAsked = merged && !fresh.ciReadAt && fresh.ci !== "unknown";
  const settled = !!previous && isSettled(previous, fresh);
  // A reread that came in while this round was talking to GitHub stored the newer answer
  const overtaken = !!previous && readTime(previous) > readTime(fresh) && (merged ? settled : !!fresh.ciReadAt);
  if (overtaken && previous.ci) return keptChecks(previous, fresh);
  if (fresh.ci !== "unknown" && !nobodyAsked) return answer;

  const stands = fresh.requirementsUnread === true;
  if (previous?.ci && (stands || CARRYABLE.has(previous.ci) || settled || (nobodyAsked && previous.state === "merged"))) {
    const kept = keptChecks(previous, fresh);
    if (isPassBeforeMerge(previous, fresh) && !(nobodyAsked && previous.state === "merged" && !isRecentMerge(fresh))) kept.ciDoubted = true;
    // A build that was still going at the merge is owed its look until GitHub answers
    return stands && merged && !settled ? { ...kept, ciReadAt: null } : kept;
  }
  // An open one GitHub did not answer about has not been read. A merged one keeps what the read says of
  // itself: whether there is more to learn by asking again.
  return merged ? answer : { ...answer, ciReadAt: null };
}

function keptChecks(link: ILinkedPR, fresh: Pick<Answered, "state" | "ciReadAt" | "workflowsUnread">): StoredChecks {
  return {
    ci: link.ci ?? "none",
    ciLabel: link.ciLabel ?? null,
    ciUrl: link.ciUrl ?? null,
    ciNotReported: link.ciNotReported ?? false,
    ciPassed: link.ciPassed ?? false,
    ciReadAt: link.ciReadAt ?? (fresh.state === "merged" ? fresh.ciReadAt : null),
    ciDoubted: !!fresh.workflowsUnread || (link.ciDoubted ?? false),
  };
}

/** Who read a merged one knew of the merge, whatever this machine's clock says beside GitHub's */
const readAtOf = ({ ciReadAt, state, mergedAt }: Pick<CheckedPR, "ciReadAt" | "state" | "mergedAt">): Date | null =>
  ciReadAt && state === "merged" && mergedAt && ciReadAt < mergedAt ? mergedAt : ciReadAt;

const readTime = (checks: { ciReadAt?: Date | null }) => (checks.ciReadAt ? new Date(checks.ciReadAt).getTime() : 0);

type ReadChecks = Pick<CheckedPR, "ci" | "ciLabel" | "ciUrl" | "ciNotReported" | "ciPassed" | "ciReadAt">;
type StoredChecks = ReadChecks & { ciDoubted: boolean };
type Answered = ReadChecks & Pick<CheckedPR, "state" | "mergedAt" | "headSha" | "baseBranch" | "requirementsUnread" | "workflowsUnread">;

/** An answer is about a commit and about what the branch it goes into requires. A link stored before BP-1289 names no branch. */
const answersFor = (link: ILinkedPR, pr: { headSha: string | null; baseBranch: string | null }) =>
  link.headSha === pr.headSha && (link.baseBranch ?? pr.baseBranch) === pr.baseBranch;

/** A run that started between that read and the merge may have replaced the pass; anything else lets no task in */
const isPassBeforeMerge = (link: ILinkedPR, pr: Pick<ParsedPR, "state" | "mergedAt">): boolean =>
  pr.state === "merged" && !!link.ciPassed && (link.state !== "merged" || readTime(link) < (pr.mergedAt?.getTime() ?? 0));

/**
 * Whether a merged pull request has its last answer: a failure read before the merge, or whatever
 * the one look after it found. `ciReadAt` is absent on a link stored before BP-1289, and null on one
 * the cap skipped or the token was refused; none of them has had its look, nor has one whose result is doubted.
 */
function isSettled(link: ILinkedPR, pr: Pick<ParsedPR, "state" | "mergedAt" | "headSha" | "baseBranch">): boolean {
  if (!link.ciReadAt || link.ciDoubted || !pr.headSha || !answersFor(link, pr) || isPassBeforeMerge(link, pr)) return false;
  return link.state === "merged" || CARRYABLE.has(link.ci ?? "none");
}

/** Past this a merged pull request is history, and a deploy must not go and ask about all of it. */
const RECENTLY_MERGED_MS = 7 * 24 * 60 * 60 * 1000;

const isRecentMerge = ({ state, mergedAt }: Pick<ParsedPR, "state" | "mergedAt">, now = Date.now()): boolean =>
  state === "merged" && !!mergedAt && now - mergedAt.getTime() < RECENTLY_MERGED_MS;

/**
 * What the board already holds about the pull requests that merged recently: the links whose answer
 * is settled, on whichever task they sit, and the addresses still owed their one look.
 *
 * Only a pull request some task will hold is owed one. Without a link there is nowhere to record
 * that it was asked about, and it would be asked again on every tick.
 *
 * While the token is known to be refused CI results, only the latest merge is asked about: enough to
 * notice that access was given, after which the next round asks about the rest. The same goes for the
 * merges whose result is doubted, unless a person asked: GitHub may never say which workflow ran. Those
 * where a required check has not reported, which may never come, take turns, one in a round (`inTurn`).
 * A build that is going is asked about in every round until it ends.
 *
 * A person's round moves a merged task on, so where that takes a green CI, a failure read before the
 * merge is read once more too: a run that started in between may have replaced it.
 */
async function recentMerges(
  db: ScopedDb,
  project: SyncableProject,
  repositoryUrl: string,
  prs: ParsedPR[],
  byPerson: boolean,
  now = Date.now()
) {
  const settled = new Map<string, ILinkedPR>();
  const unsettled = new Set<string>();
  const again = new Set<string>();
  const doubted = new Set<string>();
  const notReported = new Map<string, number>();
  const movesOnCi = byPerson && rulesOf(project, "ready_to_test").some(({ rule }) => rule === "ci");
  const recent = prs.filter((pr) => pr.headSha && isRecentMerge(pr, now));
  if (recent.length === 0) return { settled, unsettled, again };

  const byUrl = new Map(
    recent.flatMap((pr) => [configuredUrl("github", repositoryUrl, pr.number), pr.url].map((url) => [url, pr] as const))
  );
  const tasks = await db.Task.find(
    {
      project: project._id,
      $or: [
        { taskNumber: { $in: [...new Set(recent.flatMap((pr) => pr.matchedTaskNumbers))] } },
        { "linkedPRs.url": { $in: [...byUrl.keys()] } },
      ],
    },
    "taskNumber linkedPRs"
  );
  for (const link of tasks.flatMap((task) => task.linkedPRs ?? [])) {
    const pr = byUrl.get(link.url);
    if (!pr || (link.provider ?? "github") !== "github") continue;
    const mayChange = link.ci === "running" || (movesOnCi && readTime(link) < pr.mergedAt!.getTime());
    if (isSettled(link, pr) && !mayChange) {
      settled.set(pr.url, link);
      continue;
    }
    if (link.state === "merged" && (link.ciReadAt || link.ci === "unknown")) again.add(pr.url);
    if (link.ciDoubted) doubted.add(pr.url);
    else if (link.state === "merged" && link.ci === "running" && link.ciNotReported) notReported.set(pr.url, readTime(link));
  }
  const existing = new Set(tasks.map((task) => task.taskNumber));
  const owed = recent
    .filter((pr) => !settled.has(pr.url) && pr.matchedTaskNumbers.some((number) => existing.has(number)))
    .sort((one, other) => other.mergedAt!.getTime() - one.mergedAt!.getTime());
  const refused = (project.githubConnection?.missingAccess ?? []).length > 0;
  const latestDoubted = owed.find((pr) => doubted.has(pr.url));
  const inTurn = owed
    .filter((pr) => notReported.has(pr.url) && !doubted.has(pr.url))
    .sort((one, other) => notReported.get(one.url)! - notReported.get(other.url)!)
    .at(0);
  const asked = byPerson ? owed : owed.filter((pr) => (!doubted.has(pr.url) && !notReported.has(pr.url)) || pr === latestDoubted || pr === inTurn);
  for (const pr of refused ? asked.slice(0, 1) : asked) unsettled.add(pr.url);
  return { settled, unsettled, again, inTurn: inTurn?.url };
}

/**
 * The pull requests the board has learned something newer about while this round was asking about
 * them, by GitHub's own clock. The round says nothing about those: its listing would put a merged one
 * back to open until the next round.
 */
async function readNewerSince(
  db: ScopedDb,
  project: SyncableProject,
  repositoryUrl: string,
  fetched: { number: number; html_url: string; updated_at: string }[]
): Promise<Set<string>> {
  const byUrl = new Map(
    fetched.flatMap((pr) => [configuredUrl("github", repositoryUrl, pr.number), pr.html_url].map((url) => [url, pr] as const))
  );
  if (byUrl.size === 0) return new Set();
  const tasks = await db.Task.find(
    { project: project._id, linkedPRs: { $elemMatch: { url: { $in: [...byUrl.keys()] }, provider: { $in: ["github", null] } } } },
    "taskNumber linkedPRs"
  );
  const newer = new Set<string>();
  for (const link of tasks.flatMap((task) => task.linkedPRs ?? [])) {
    const pr = byUrl.get(link.url);
    if (pr && link.updatedAt && new Date(link.updatedAt).getTime() > Date.parse(pr.updated_at)) newer.add(pr.html_url);
  }
  return newer;
}

/** One token reads every commit of a repository or none, so a single commit it could read clears it. */
function accessMissing(prs: CheckedPR[]): CiAccess[] | undefined {
  const answers = prs.flatMap((pr) => (pr.missingAccess ? [pr.missingAccess] : []));
  if (answers.length === 0) return undefined;
  return (["checks", "statuses"] as const).filter((access) => answers.every((lacking) => lacking.includes(access)));
}

/**
 * The states worth keeping when this sync could not ask: the outcomes that were **finished** when we
 * last looked.
 *
 * What a carried `success` or `failure` means, precisely, because a badge otherwise reads as a
 * claim about now: it is the **last observed outcome**, not the current one. A re-run, a required
 * check added later, or an external service posting a status after the fact all change the truth at
 * an unmoved commit, and none of them bump a pull request's `updated_at` — so a cap-starved link
 * can hold one of these past its date. They are kept anyway because they were observed to
 * completion and `unknown` is strictly less informative, and because `failure` is stale in the safe
 * direction: it never invents a pass.
 *
 * Neither `running` nor `none` is among them, for one argument twice over. A pull request past the
 * cap is never asked about again, and GitHub does not touch `updated_at` when a check run finishes,
 * so a carried `running` would pulse "e2e running" for ever on a branch whose build ended an hour
 * ago. A carried `none` is worse in the way that matters for triage: it is byte-identical to a pull
 * request that genuinely has no CI, so the badge reads a plain "open" and nothing on screen
 * suggests anybody should look again — a build that started after the first sync and failed would
 * be invisible for ever. `none` is a claim; `unknown` is an absence, and an absence is all we have.
 */
const CARRYABLE = new Set<CiState>(["success", "failure"]);

/**
 * Everything a sync can change about one link.
 *
 * Named, and `prDocs` below is typed as an array of it, so the two sides are checked against each
 * other by the compiler. `unchanged` used to take a four-field shape with a cast to silence the
 * mismatch — which meant a tenth field added to `prDocs` and forgotten here would compile, pass
 * every test, and silently freeze that field's badge for ever.
 */
// A type alias rather than an interface: `writeProviderLinks` takes `Record<string, unknown>`, and
// only an alias gets the implicit index signature that satisfies it.
type Signable = {
  number: number;
  title: string;
  state: string;
  url: string;
  mergedAt?: Date | null;
  updatedAt?: Date | null;
  ci?: CiState;
  ciLabel?: string | null;
  ciUrl?: string | null;
  headSha?: string | null;
  ciPassed?: boolean;
  ciNotReported?: boolean;
  ciReadAt?: Date | null;
  ciDoubted?: boolean;
  baseBranch?: string | null;
  draft?: boolean;
  headRepository?: string | null;
  headBranch?: string | null;
};

/**
 * A date as a comparable value.
 *
 * `getTime()` on an Invalid Date is `NaN`, and `JSON.stringify` writes `NaN` as `null` — which is
 * also how an absent date is written, and how every *other* Invalid Date is written. Two genuinely
 * different malformed dates would compare equal for ever, and a link that acquired one would look
 * unchanged against a link that had none. It takes a malformed timestamp from whatever
 * `GITHUB_API_BASE_URL` names, so it is unlikely; the collapse is silent and permanent, which is
 * what makes it worth two lines.
 */
function stamp(date: Date | null | undefined): number | string | null {
  if (!date) return null;
  const time = date.getTime();
  return Number.isFinite(time) ? time : `invalid:${String(date)}`;
}

/** A link reduced to what a sync can change about it, for comparing one round against the last. */
function signature(link: Signable): string {
  return JSON.stringify([
    link.number,
    link.title,
    link.state,
    link.url,
    stamp(link.mergedAt),
    stamp(link.updatedAt),
    link.ci ?? "none",
    link.ciLabel ?? null,
    link.ciUrl ?? null,
    link.headSha ?? null,
    link.ciPassed ?? false,
    link.ciNotReported ?? false,
    // Whether it was read, and for a merged one whether since the merge, not when: the same answer read
    // again five minutes later is not a change, and storing the moment would write every task with an
    // open pull request on every tick
    !!link.ciReadAt,
    link.state === "merged" && readTime(link) >= (link.mergedAt?.getTime() ?? 0),
    link.ciDoubted ?? false,
    link.baseBranch ?? null,
    link.draft ?? false,
    link.headRepository ?? null,
    // Read of an open one only, so that learning it rewrites no task that is done
    link.state === "open" ? (link.headBranch ?? null) : null,
  ]);
}

/**
 * Whether this sync learned anything about a task's GitHub links.
 *
 * The write is skipped when it did not, and that is not an optimisation. `taskSchema` has
 * `timestamps: true`, and Mongoose appends `$set: { updatedAt: now }` to a pipeline update — so an
 * unconditional write moved every task with a pull request to "just now" every five minutes. The
 * dashboard reads `updatedAt` on a done task as the date it was finished
 * (`api/projects/[id]/stats`), so tasks closed weeks ago would have reported as finished this week
 * for as long as their merged pull request stayed in GitHub's recently-closed window; My Tasks,
 * search and suggestions all sort by it too. `tasks/reorder` carries the same warning about drags.
 */
function unchanged(stored: ILinkedPR[] | undefined, fresh: Signable[]): boolean {
  // The stored side is the **hydrated** document, so Mongoose has already filled `ci: "none"`,
  // `ciLabel: null` and `headSha: null` from the schema's defaults for a link written before
  // BP-443 — this half is therefore partly describing defaults rather than stored bytes. What
  // saves it is `headSha`: GitHub returns `head.sha` for open, closed and merged pull requests
  // alike, so the fresh side always differs from that `null` and an old link is healed on the
  // first sync. The margin is one field wide — drop `headSha` from `prDocs` and every pre-BP-443
  // link becomes permanently "unchanged".
  const before = (stored ?? [])
    .filter((link) => (link.provider ?? "github") === "github")
    .map(signature)
    .sort();
  const after = fresh.map(signature).sort();
  // Sorted on both sides, so this is multiset equality: the same links in a different order are
  // unchanged. `fetchPullRequests` concatenates two differently-ordered pages, so a task with two
  // pull requests genuinely does see them arrive in either order between ticks — and without the
  // sort that reads as a change, writes, and brings back the `updatedAt` corruption this exists to
  // prevent, on exactly the tasks with the most pull-request activity.
  //
  // The flip side, stated because it is what "unchanged" means here rather than an oversight: a
  // permutation of field values *across* two links in one task is invisible to it.
  return before.length === after.length && before.every((line, i) => line === after[i]);
}

export type SyncResult =
  | {
      ok: true;
      prsFound: number;
      tasksLinked: number;
      prsLinked: number;
      /** Tasks whose links this sync actually rewrote — see `unchanged`. */
      tasksWritten: number;
      /** Links dropped because this round's fetch gave their pull request to somebody else. */
      prsUnlinked: number;
      /** How many tasks those came off, which is not `tasksWritten` — most writes remove nothing. */
      tasksUnlinked: number;
      autoTransitioned: number;
      /** Repositories of a project that lists several which could not be read; the others were synced. */
      failed?: { repository: string; error: string }[];
      /** What the token may not read of CI; absent when this round asked about no commit */
      missingAccess?: CiAccess[];
    }
  | { ok: false; status: number; error: string };

// What one repository's round also says, for the wrapper that adds the rounds up and then drops it: a
// task a run changed in two repositories is one task, not two
type RoundResult = SyncResult & { taskNumbers?: number[] } & Partial<RoundDetail>;

type RoundDetail = {
  /** GitHub was asked what CI says and did not answer, for at least one pull request */
  ciUnread: boolean;
  /** Left alone because the board learned something newer about them while the round was asking */
  prsOvertaken: number;
};

function withoutTasks(result: RoundResult): SyncResult {
  if (!result.ok) return result;
  const { taskNumbers: _taskNumbers, ciUnread: _ciUnread, prsOvertaken: _prsOvertaken, ...answer } = result;
  return answer;
}

/**
 * One project's GitHub sync: the pull requests, what CI says about them, and the transition a
 * merge earns.
 *
 * Lifted out of the route so the scheduler below can run the same code rather than a second copy
 * of it — the route keeps only the turning of a result into a response.
 *
 * `actor` is who asked. A background tick has nobody to name, and that is exactly why it does not
 * move tasks between columns: an unattended transition with an invented author is a row in a
 * task's history that no person can be asked about. So a tick refreshes what the badges show and
 * leaves the pipeline alone; a person clicking Sync gets both, as before.
 */
export async function syncGithubPullRequests(
  db: ScopedDb,
  project: SyncableProject,
  actor: string | null,
  transitionOnly?: number
): Promise<SyncResult> {
  let result: SyncResult;
  try {
    result = await syncEveryGithubRepository(db, project, actor, transitionOnly);
  } catch (err) {
    if (err instanceof GitHubRefused && err.status === 401) {
      throw new GitHubTokenRejected(await recordTokenRejected(db, project._id, "github", project.githubToken ?? ""));
    }
    throw err;
  }
  if (result.ok) await recordSyncSucceeded(db, project._id, "github", result);
  return result;
}

/** GitHub answered 401: the token is dead, and `firstSeen` says whether this sync is the one that found out. */
export class GitHubTokenRejected extends GitHubRefused {
  constructor(readonly firstSeen: boolean) {
    super(401);
    this.message = "GitHub rejected this project's token: it has expired or was revoked";
  }
}

async function syncEveryGithubRepository(
  db: ScopedDb,
  project: SyncableProject,
  actor: string | null,
  transitionOnly?: number
): Promise<SyncResult> {
  if (storedRepositories(project).length <= 1) {
    return withoutTasks(await syncGithubRepository(db, project, projectRepositoryUrl(project), actor, transitionOnly));
  }
  const urls = repositoriesOfProvider(project, "github");
  if (urls.length === 0) {
    return withoutTasks(await syncGithubRepository(db, project, projectRepositoryUrl(project), actor, transitionOnly));
  }

  // Each repository is a round of its own: what a round saw is named by url, so one repository's round
  // never touches the links another's pull requests gave a task. One that cannot be read does not stop
  // the others, and is named in the answer.
  const total = { prsFound: 0, prsLinked: 0, tasksWritten: 0, prsUnlinked: 0, tasksUnlinked: 0, autoTransitioned: 0 };
  const tasks = new Set<number>();
  const lacking = new Set<CiAccess>();
  let answered = 0;
  const failed: { repository: string; error: string }[] = [];
  let first: { thrown: unknown } | { result: SyncResult } | undefined;
  let any = false;
  for (const [at, url] of urls.entries()) {
    try {
      const result = await syncGithubRepository(db, project, url, actor, transitionOnly);
      if (!result.ok) {
        failed.push({ repository: url, error: result.error });
        first ??= { result };
        continue;
      }
      any = true;
      for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += result[key];
      for (const number of result.taskNumbers ?? []) tasks.add(number);
      if (result.missingAccess) answered++;
      for (const access of result.missingAccess ?? []) lacking.add(access);
    } catch (err) {
      failed.push({ repository: url, error: (err instanceof Error ? err.message : "no answer").split("\n")[0].slice(0, 200) });
      first ??= { thrown: err };
      // The limit is the account's, so the repositories still to come would only spend what is left of it
      if (err instanceof GitHubRateLimited) {
        for (const skipped of urls.slice(at + 1)) {
          failed.push({ repository: skipped, error: "not read: GitHub's rate limit was reached" });
        }
        break;
      }
    }
  }
  if (!any && first) {
    if ("thrown" in first) throw first.thrown;
    return first.result;
  }
  // A repository that gave no answer may still be the one the stored notice is about
  const everyAnswer = answered === urls.length;
  if (lacking.size > 0 && !everyAnswer) {
    for (const access of project.githubConnection?.missingAccess ?? []) lacking.add(access);
  }
  return {
    ok: true,
    ...total,
    tasksLinked: tasks.size,
    ...(failed.length > 0 ? { failed } : {}),
    ...(lacking.size > 0 || everyAnswer ? { missingAccess: [...lacking] } : {}),
  };
}

async function syncGithubRepository(
  db: ScopedDb,
  project: SyncableProject,
  repositoryUrl: string,
  actor: string | null,
  /**
   * When set, only this task number may be moved out of review. The task detail's Refresh is
   * about one task, and one GitHub request answers for every branch anyway — so it refreshes
   * every link and transitions only the task the person is looking at. Without this a button
   * labelled "Refresh PR status" moved other people's tasks, under the clicking user's name.
   */
  transitionOnly?: number
): Promise<RoundResult> {
  const source = githubSource(db, project, repositoryUrl);
  if (!source.ok) return source;
  const pulls = await fetchPullRequests(source.owner, source.repo, source.token);
  return storeRound(db, project, repositoryUrl, source, pulls, actor, transitionOnly);
}

/**
 * A build sends an event for each of its jobs, and each one asking what the branch requires would ask the
 * same again. Not for a merged pull request: no later round puts its answer right.
 */
const DELIVERY = { acceptRecent: true };

const requiredBy = (owner: string, repo: string, token: string, { acceptRecent } = { acceptRecent: false }) =>
  requiredChecksOf(owner, repo, token, {
    tokenId: crypto.createHash("sha256").update(token).digest("hex"),
    accept: acceptRecent,
  });

/**
 * A round about one pull request, for a caller GitHub has just told about it: linked, unlinked and
 * refreshed by the rules of the full round. It names no actor, so it moves no task, and what the
 * connection's last sync said stays what the last sync said.
 */
export async function syncGithubPullRequest(
  db: ScopedDb,
  project: SyncableProject,
  repositoryUrl: string,
  number: number
): Promise<(Extract<SyncResult, { ok: true }> & RoundDetail) | Extract<SyncResult, { ok: false }>> {
  const source = githubSource(db, project, repositoryUrl);
  if (!source.ok) return source;
  const pull = await fetchPull(source.owner, source.repo, number, source.token);
  const round = await storeRound(db, project, repositoryUrl, source, [pull], null, undefined, pull.merged_at ? undefined : DELIVERY);
  if (!round.ok) return round;
  const { ciUnread = false, prsOvertaken = 0, taskNumbers: _taskNumbers, ...result } = round;
  return { ...result, ciUnread, prsOvertaken };
}

type GithubSource = { ok: true; owner: string; repo: string; token: string } | { ok: false; status: number; error: string };

function githubSource(db: ScopedDb, project: SyncableProject, repositoryUrl: string): GithubSource {
  if (!repositoryUrl || !project.githubToken) {
    return {
      ok: false,
      status: 400,
      error: "A repository URL and a GitHub token must be configured in project settings",
    };
  }
  if (repositoryProvider({ ...project, repositoryUrl }) !== "github") {
    return {
      ok: false,
      status: 400,
      error: `${repositoryUrl} is not a GitHub repository, so there are no pull requests to sync`,
    };
  }
  const parsed = parseRepoString(repositoryUrl);
  if (!parsed) {
    return {
      ok: false,
      status: 400,
      error: `Could not read an owner and repository out of ${repositoryUrl}`,
    };
  }

  return { ok: true, owner: parsed.owner, repo: parsed.repo, token: decryptSecret(project.githubToken, db.organisation) };
}

/** The round writes nothing when the answer is the same, and the next turn goes by when each was read */
const endTurn = (db: ScopedDb, project: SyncableProject, urls: string[], ciReadAt: Date | null) =>
  db.Task.updateMany(
    { project: project._id, "linkedPRs.url": { $in: urls } },
    { $set: { "linkedPRs.$[link].ciReadAt": ciReadAt } },
    { arrayFilters: [{ "link.url": { $in: urls }, "link.ciNotReported": true }], timestamps: false }
  );

async function storeRound(
  db: ScopedDb,
  project: SyncableProject,
  repositoryUrl: string,
  { owner, repo, token }: { owner: string; repo: string; token: string },
  fetched: Awaited<ReturnType<typeof fetchPullRequests>>,
  actor: string | null,
  transitionOnly?: number,
  requirements?: { acceptRecent: boolean }
): Promise<RoundResult> {
  const matched = matchPRsToTasks(fetched, project.key, project.formerKeys || []);
  const { settled, unsettled, again, inTurn } = await recentMerges(db, project, repositoryUrl, matched, actor !== null);
  const checkedPRs = await withChecks(
    matched,
    owner,
    repo,
    token,
    // A person looking at one task gets a real look at it, cap or no cap
    transitionOnly,
    unsettled,
    requiredBy(owner, repo, token, requirements),
    actor === null ? undefined : Date.now(),
    again
  );
  const took = checkedPRs.find((pr) => pr.url === inTurn && (pr.ciReadAt || pr.ci !== "none"));
  const missingAccess = accessMissing(checkedPRs);
  // Refused here while the same token could read others, so it is about this commit, not the token
  for (const pr of missingAccess?.length === 0 ? checkedPRs : []) {
    if (pr.state === "merged" && pr.missingAccess?.length) pr.ciReadAt ??= new Date();
  }

  const overtaken = await readNewerSince(db, project, repositoryUrl, fetched);
  const rawPRs = fetched.filter((pr) => !overtaken.has(pr.html_url));
  const matchedPRs = checkedPRs.filter((pr) => !overtaken.has(pr.url));

  const prsByTask = requestsByTask(matchedPRs);

  // Every pull request this round saw, matched or not — the round's whole field of view. A stored
  // link whose url is in here and which this round did not give to that task has been seen and
  // contradicted, which is a fact; one that is absent is merely out of the window (BP-610, BP-617).
  // By url rather than by number, so a repointed repository's numbers do not contradict the old
  // repository's links (BP-631).
  const seenList = seenUrls(
    "github",
    repositoryUrl,
    rawPRs.map((pr) => ({ number: pr.number, url: pr.html_url }))
  );
  const seen = new Set(seenList);

  const linked = new Set<string>();
  const tasksLinked = new Set<number>();
  let written = 0;
  let unlinked = 0;
  let unlinkedTasks = 0;
  let autoTransitioned = 0;
  const columnIds = new Set(getProjectColumns(project).map((c) => c.id));

  for (const [taskNumber, prs] of prsByTask) {
    const task = await db.Task.findOne({ project: project._id, taskNumber });
    if (!task) continue;

    const prDocs: (Signable & { provider: "github" })[] = prs.map((pr) => ({
      provider: "github" as const,
      number: pr.number,
      title: pr.title,
      state: pr.state,
      url: pr.url,
      mergedAt: pr.mergedAt,
      updatedAt: pr.updatedAt,
      ...carryForward(
        pr,
        [...(task.linkedPRs ?? []), ...(settled.has(pr.url) ? [settled.get(pr.url)!] : [])],
        configuredUrl("github", repositoryUrl, pr.number)
      ),
      headSha: pr.headSha,
      baseBranch: pr.baseBranch,
      draft: pr.draft,
      headRepository: pr.headRepository,
      headBranch: pr.headBranch,
    }));

    // Replaced in the database rather than in JS, because two syncs of the same task overlap
    // easily — a scheduled one against a double-clicked manual one — and read-mutate-save means
    // the second write silently drops whatever the first one added (BP-559). `$filter` keeps the
    // other provider's links.
    //
    // Dates are built here, not left to the schema: a pipeline update is not cast by Mongoose.
    // What the task will hold: this round's matches, plus its own links the round never saw.
    // Compared against what it holds now, because `unchanged` is not an optimisation — see above.
    const kept = unseenLinks(task.linkedPRs, "github", seen);
    if (!unchanged(task.linkedPRs, [...kept, ...prDocs])) {
      const added = addedLinks(task.linkedPRs, "github", prDocs);
      const removed = removedLinks(
        task.linkedPRs,
        "github",
        seen,
        new Set(prDocs.map((doc) => doc.url))
      );
      if (await writeProviderLinks(db, task._id, "github", prDocs, seenList)) {
        // After the write, so a row never claims a change the write then failed to make
        await recordLinkChanges(db, project._id, task._id, actor, added, removed);
        unlinked += removed.length;
        if (removed.length > 0) unlinkedTasks++;
        written++;
      }
    }
    for (const pr of prs) linked.add(pr.url);
    tasksLinked.add(taskNumber);

    // Auto-transition: merged PR + task in_review → ready_to_test.
    // Keyed to the seeded column ids; projects that removed either column opt out.
    const hasMerged = prs.some((pr) => pr.state === "merged");
    const mayTransition = transitionOnly === undefined || transitionOnly === taskNumber;
    if (
      actor &&
      mayTransition &&
      hasMerged &&
      task.status === "in_review" &&
      columnIds.has("ready_to_test")
    ) {
      const ruledTask = await withApprovals(db, String(project._id), project, "ready_to_test", {
        category: task.category,
        checklist: task.checklist,
        linkedPRs: [...kept, ...prDocs] as RuledTask["linkedPRs"],
        confirmed: prs.map((pr) => pr.url),
      });
      const rules = judgeRules(project, "ready_to_test", ruledTask);
      if (rules.missing.length > 0) continue;
      // Guarded on the status just read, the way BP-489 guards every other status write: without
      // it two overlapping syncs both saw `in_review`, both wrote `ready_to_test`, and both logged
      // the transition — one move, two rows in the task's history.
      const moved = await db.Task.updateOne(
        { _id: task._id, status: "in_review", "execution.runId": { $in: ["", null] }, ...NOT_ARCHIVED, ...notHeldAgainst(UNATTENDED), ...rules.filter },
        { $set: { status: "ready_to_test" }, $unset: { hold: "" } }
      );
      if (moved.modifiedCount === 1) {
        autoTransitioned++;
        await logActivity(
          db,
          project._id,
          String(task._id),
          actor,
          "status_changed",
          "status",
          "in_review",
          "ready_to_test"
        );
      }
    }
  }

  // The tasks this round contradicts without ever visiting: a pull request retitled onto another
  // task, or one that lost its key altogether, leaves its old task's grouping entirely — so the
  // loop above never sees that task and the stale link used to survive every later sync (BP-610).
  //
  // `provider: null` is in the query because the schema's `default: "github"` is applied on
  // hydration rather than stored: a link written before the field existed has no `provider` at
  // all, and those are exactly the links `$ifNull` goes out of its way to catch on the way out.
  if (seenList.length > 0) {
    const contradicted = await db.Task.find(
      {
        project: project._id,
        linkedPRs: {
          $elemMatch: { url: { $in: seenList }, provider: { $in: ["github", null] } },
        },
      },
      // Everything this pass reads and nothing else: on a board with hundreds of linked tasks the
      // alternative is loading every description to decide a write that touches one array.
      "taskNumber linkedPRs"
    );
    for (const task of contradicted) {
      if (prsByTask.has(task.taskNumber)) continue;
      const removed = removedLinks(task.linkedPRs, "github", seen, new Set());
      if (removed.length === 0) continue;
      await writeProviderLinks(db, task._id, "github", [], seenList);
      await recordLinkChanges(db, project._id, task._id, actor, [], removed);
      unlinked += removed.length;
      unlinkedTasks++;
      written++;
    }
  }

  if (took) await endTurn(db, project, [took.url, configuredUrl("github", repositoryUrl, took.number)], readAtOf({ ...took, ciReadAt: new Date() }));

  return {
    ok: true,
    prsFound: matchedPRs.length,
    tasksLinked: tasksLinked.size,
    taskNumbers: [...tasksLinked],
    prsLinked: linked.size,
    tasksWritten: written,
    prsUnlinked: unlinked,
    tasksUnlinked: unlinkedTasks,
    autoTransitioned,
    ciUnread: checkedPRs.some((pr) => pr.ci === "unknown"),
    prsOvertaken: overtaken.size,
    ...(missingAccess ? { missingAccess } : {}),
  };
}

export type RereadPullRequest = Omit<CheckedPR, "matchedTaskNumbers" | "requirementsUnread">;

/**
 * Asks GitHub about one linked pull request now, stores the answer on every task of the project that
 * holds it, and returns it. For a decision about to be made on that pull request, so it asks even
 * about one a sync never would again. What the base branch requires is asked as well, unless the caller
 * takes a list read in the last five minutes and the pull request has not merged.
 *
 * `ci` is `unknown` when the checks could not be read; what was stored for the same commit is then
 * kept. Null when the pull request is not one of this project's repositories'. A refusal by GitHub
 * throws, as it does in a sync. A newer answer stored meanwhile, by a reread that overtook this one, stays.
 *
 * A repository renamed on GitHub answers under its old address too, so the link and the project may
 * spell it differently, either way round: they are the same one when GitHub answers both with the
 * same pull request.
 */
export async function rereadPullRequest(
  db: ScopedDb,
  project: SyncableProject,
  link: ILinkedPR,
  requirements?: { acceptRecent: boolean },
  onDoubt?: () => void
): Promise<RereadPullRequest | null> {
  const number = Number(/\/pull\/(\d+)\/?$/.exec(link.url)?.[1]);
  if (!project.githubToken || !number || (link.provider ?? "github") !== "github") return null;
  const token = decryptSecret(project.githubToken, db.organisation);
  const linkRepository = link.url.replace(/\/pull\/\d+\/?$/, "");

  const listed = repositoriesOfProvider(project, "github");
  const repositories = listed.length > 0 ? listed : [projectRepositoryUrl(project)];
  const named = repositories.find((url) => sameRepo(url, linkRepository));
  const read = async (repository: string) => {
    const at = parseRepoString(repository);
    return at && { at, pull: await fetchPullRequest(at.owner, at.repo, number, token) };
  };
  const readIfThere = (repository: string) =>
    read(repository).catch((err) => {
      if (err instanceof GitHubRefused && err.status === 404) return null;
      throw err;
    });
  let linkNow: Promise<string | undefined> | undefined;
  const addressNow = () => (linkNow ??= readIfThere(linkRepository).then((found) => found?.pull.url));

  for (const url of named ? [named] : repositories) {
    if (repositoryProvider({ ...project, repositoryUrl: url }) !== "github") continue;
    const found = await (named ? read(url) : readIfThere(url));
    if (!found) continue;
    const { at: parsed, pull } = found;
    if (!named && pull.url !== link.url && !(hostOf(pull.url) === hostOf(link.url) && pull.url === (await addressNow()))) continue;

    const { missingAccess, requirementsUnread, workflowsUnread, reports, ...checks }: CommitChecks = pull.headSha
      ? await fetchChecks(
          parsed.owner,
          parsed.repo,
          pull.headSha,
          token,
          await requiredBy(parsed.owner, parsed.repo, token, pull.state === "merged" ? undefined : requirements)(pull.baseBranch),
          { askedAt: requirements?.acceptRecent ? undefined : Date.now(), onDoubt }
        )
      : { ci: "unknown", ciLabel: null, ciUrl: null, ciPassed: false, ciReadAt: null };
    const fresh = { ...pull, ...checks };
    // Under the address the link has, so that a repository renamed since does not read as a fork
    const ownBranch = sameRepo(pull.headRepository, pull.url.replace(/\/pull\/\d+\/?$/, ""));
    const headRepository = ownBranch ? new URL(linkRepository).pathname.slice(1) : pull.headRepository;
    const stored = { ...fresh, ...carryForward({ ...fresh, requirementsUnread, workflowsUnread, url: link.url }, [link]), url: link.url, headRepository };
    await db.Task.updateMany(
      { project: project._id, linkedPRs: { $elemMatch: { url: link.url, provider: { $in: ["github", null] } } } },
      { $set: Object.fromEntries(Object.entries(stored).map(([field, value]) => [`linkedPRs.$[link].${field}`, value])) },
      // For the reason `writeProviderLinks` gives: a badge refreshed is not a task edited
      { arrayFilters: [{ "link.url": link.url, "link.provider": { $in: ["github", null] }, "link.updatedAt": { $not: { $gt: pull.updatedAt } } }], timestamps: false }
    );
    return { ...fresh, missingAccess, workflowsUnread, ...(reports ? { reports } : {}) };
  }
  return null;
}

/**
 * Refreshes every project that has a GitHub repository and a token.
 *
 * The rate-limit arithmetic, for ONE repository: a project that lists several is read in a round
 * each (BP-1068), so multiply by how many of them are GitHub's. One tick costs two requests for the pull-request listing, plus **two
 * to four** per pull request asked about, open or just merged, up to `MAX_CHECKED_PULL_REQUESTS` — one commit-status call and up
 * to `MAX_CHECK_RUN_PAGES` pages of check runs, plus **two per base branch** those pull requests
 * target, for the checks it requires (BP-1311). So at most 2 + 20 × 4 + 20 × 2 = **122** per project,
 * about 1,500 an hour at the default interval, when every pull request has a base branch of its own;
 * with one base branch at most 84, and the ordinary case, one page of check runs, is 44 and about
 * 530. One more for a commit, not for a tick, when something ran after a required check (BP-1318), up to three where over a hundred runs are listed. The first version of this comment said 42 was the worst case, which was true until check
 * runs were paged and then quietly was not.
 *
 * What that is a tenth of is worth stating precisely, because the first version of this comment got
 * it wrong: GitHub's 5,000 an hour is **per account**, not per token and not per project. Ten
 * boards configured with the same person's token share one budget, and nothing in the product warns
 * that a token has been pasted twice. So the honest claim is 530 an hour per project, and an
 * operator running many boards off one account should raise `GITHUB_SYNC_TICK_MS` or give each
 * board a token of its own.
 *
 * Two further things the number assumes and nothing enforces: one replica, and no overlapping
 * ticks. The second is guarded below; the first is not, so N replicas cost N times this.
 *
 * Deployments (BP-878), only for an organisation with `reports.insights`: one listing request a tick
 * once the cursor has caught up (up to `DEPLOYMENT_PAGES_PER_TICK` on the first), plus one per
 * unfinished deployment up to `STATUS_CHECKS_PER_TICK` — at most 13, ordinarily 1 or 2, on top of
 * the figures above. A rate limit pauses deployments until GitHub's reset; pull requests keep
 * their own handling.
 */
export async function githubSyncTick(): Promise<void> {
  await connectDB();
  await forEachServedOrganisation("GitHub sync", (db) => githubSyncTickFor(db));
}

async function githubSyncTickFor(db: ScopedDb): Promise<void> {
  const projects = await db.Project.find(
    // A rejected token is not asked again until somebody saves a new one or syncs by hand (BP-1108)
    { githubToken: { $nin: [null, ""] }, "githubConnection.rejectedAt": null },
    // `gitlabHost` because `repositoryProvider` reads it for a self-hosted GitLab; a projection
    // that omits a field the shared helper consults is a bug waiting for that helper to change
    "key formerKeys githubRepo repositoryUrl repositories gitlabRepo gitlabHost githubToken githubConnection columns deploymentEnvironment deploymentSync"
  ).lean();
  const readsDeployments = can(await getOrganisation(db.organisation), "reports.insights");

  for (const project of projects) {
    if (!(await stillServed(db.organisation))) return;
    try {
      const result = await syncGithubPullRequests(db, project, null);
      if (!result.ok) continue;
      if (result.tasksWritten > 0) await raiseBoardVersion(db, project._id);
      // A repository of a project that lists several is read past when it cannot be, so this is the only
      // place a permanently unreadable one is ever said
      for (const unread of result.failed ?? []) {
        console.error(`GitHub sync could not read ${unread.repository} of ${project.key}: ${unread.error}`);
      }
      // The scheduled path is how most rounds happen, and it used to report nothing at all — so
      // the ordinary way a link disappears was invisible (BP-632). The activity rows on the tasks
      // themselves are the honest half; this is the half an operator can grep. A round that
      // unlinked nothing says nothing, which keeps the log worth reading.
      if (result.prsUnlinked > 0) {
        console.info(
          `GitHub sync unlinked ${result.prsUnlinked} pull request(s) from ${result.tasksUnlinked} task(s) on ${project.key}`
        );
      }
    } catch (err) {
      if (err instanceof GitHubTokenRejected) {
        if (err.firstSeen) console.warn(`GitHub rejected the token of ${project.key}; its sync is paused until a new one is saved`);
        continue;
      }
      // One unreachable repository must not stop the others
      console.error(`GitHub sync failed for ${project.key}:`, err);
    }
    if (!readsDeployments) continue;
    try {
      const deployments = await syncGithubDeployments(db, project);
      if (!deployments.ran && deployments.reason === "rate limited") {
        console.warn(`GitHub deployments for ${project.key} wait for the rate limit to reset`);
      }
    } catch (err) {
      console.error(`GitHub deployment sync failed for ${project.key}:`, err);
    }
  }
}

let started = false;
// A tick loops every configured project and can outlive its own interval on a slow GitHub. Without
// this, ticks stack: the spend doubles and keeps doubling, against somebody else's rate limit.
let ticking = false;

/** What `startGithubSyncScheduler` did, so the caller can say which without guessing from a number. */
export type GithubSyncStart = SchedulerStart<"off" | "already running">;

export function startGithubSyncScheduler(): GithubSyncStart {
  const tick = syncTickMs();
  // Two different noes, told apart: a second `register()` — which `next dev` does on reload — used
  // to return the same 0 as "switched off", so the log said the sync was off while it was running.
  if (started) return { started: false, reason: "already running" };
  if (tick === 0) return { started: false, reason: "off" };
  started = true;
  setInterval(() => {
    if (ticking) {
      console.warn("GitHub sync tick skipped: the previous one is still running");
      return;
    }
    ticking = true;
    githubSyncTick()
      .catch((err) => console.error("GitHub sync tick failed:", err))
      .finally(() => {
        ticking = false;
      });
  }, tick).unref();
  return { started: true, tickMs: tick };
}
