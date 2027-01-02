import type { ApiClient, FailedOnCommit } from "./api.js";
import type { GithubCi } from "./github-ci.js";
import type { Outbox, Store } from "./outbox.js";
import { scrub } from "./scrub.js";
import type { FailedCheck } from "./types.js";
import { createWatchList, type WatchList } from "./watch-list.js";

/** A pull request this machine delivered for an agent that corrects failed CI, and the commit it pushed there (BP-1274). */
export interface Followed {
  projectId: string;
  taskId: string;
  taskKey: string;
  runId: string;
  prUrl: string;
  head: string;
  queuedAt: string;
  checkedAt?: string;
  /** What was cancelled has been run again, which is done once */
  rerun?: true;
}

export type FollowedPullRequests = WatchList<Followed>;

export const FOLLOW_INTERVAL_MS = 2 * 60_000;
export const FOLLOW_LIMIT_MS = 30 * 24 * 60 * 60_000;
const MAX_IN_COMMENT = 5;

type Log = (message: string) => void;

function isFollowed(value: unknown): value is Followed {
  const entry = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  return ["projectId", "taskId", "taskKey", "runId", "prUrl", "head", "queuedAt"].every((key) => typeof entry[key] === "string" && entry[key] !== "");
}

export const createFollowedPullRequests = (store: Store, log: Log = (m) => console.error(m)): FollowedPullRequests =>
  createWatchList(store, isFollowed, "followed pull request", log);

export interface FollowDeps {
  followed: FollowedPullRequests;
  api: Pick<ApiClient, "ci">;
  ci: GithubCi;
  /** Where gh runs: no checkout, since every call names the repository */
  cwd: string;
  outbox: Pick<Outbox, "add" | "pending">;
  now: () => number;
  log?: Log;
}

// Counted from the delivery too: what CI starts comes in over the first minutes
function due({ checkedAt, queuedAt }: Followed, now: number): boolean {
  return !(now - Date.parse(checkedAt ?? queuedAt) < FOLLOW_INTERVAL_MS);
}

export function anyToFollow(followed: FollowedPullRequests, now: number): boolean {
  return followed.list().some((entry) => due(entry, now));
}

/**
 * Asks GitHub about each pull request at most every `FOLLOW_INTERVAL_MS`, and once all of its CI is over sends what
 * failed back to the agent. The board decides whether it may, and counts the rounds; what this machine says to a
 * person is one comment, after which it stops looking.
 */
export async function followPullRequests(deps: FollowDeps): Promise<void> {
  for (const entry of deps.followed.list()) {
    // The board knows the run as over only once it has what the run reported
    if (!due(entry, deps.now()) || deps.outbox.pending(entry.taskId) > 0) continue;
    const next = await followOne(deps, entry).catch((error) => {
      deps.log?.(`${entry.taskKey}: following CI of ${scrub(entry.prUrl)} failed: ${scrub(String(error))}`);
      return GO_ON;
    });
    // One that cannot be read ends the watch too
    const expired = !(deps.now() - Date.parse(entry.queuedAt) <= FOLLOW_LIMIT_MS);
    if (typeof next === "object" && next.say) deps.outbox.add({ kind: "comment", projectId: entry.projectId, taskId: entry.taskId, body: next.say });
    if (next !== GO_ON || expired) {
      deps.followed.remove(entry.taskId);
      continue;
    }
    const checked = { checkedAt: new Date(deps.now()).toISOString() };
    deps.followed.replace(deps.followed.list().map((each) => (each.taskId === entry.taskId ? { ...each, ...checked } : each)));
  }
}

const GO_ON = "go-on" as const;
type Next = typeof GO_ON | { say: string };
const SILENTLY: Next = { say: "" };

async function followOne({ api, ci, cwd, followed }: FollowDeps, entry: Followed): Promise<Next> {
  const { prUrl, head } = entry;
  const url = scrub(prUrl);
  const delivered = { taskId: entry.taskId, runId: entry.runId, pullRequest: prUrl, head };
  const now = await ci.look(cwd, prUrl);
  if (!now) return GO_ON;
  if (now === "no access") return { say: "CI isn't followed: this worker's GitHub account can't read its results." };
  if (now.state !== "open") return SILENTLY;
  const pushedByAnother = now.head !== head;
  if (!pushedByAnother && !now.finished) return GO_ON;

  const answer = await api.ci(delivered);
  if (answer.state === "over") {
    if (answer.why === "another-head") return { say: `${url} has commits this worker did not push, so its CI is not followed any more.` };
    return answer.why === "no-access" ? { say: "CI isn't followed: the board's GitHub token can't read its results." } : SILENTLY;
  }
  if (answer.state === "green") return SILENTLY;
  if (answer.state !== "red" || pushedByAnother) return GO_ON;

  const causes = await ci.causes(cwd, prUrl, now, answer.failed);
  if (!causes) return GO_ON;
  const { real, cut, onBase, runs } = causes;

  if (real.length > 0) {
    if (answer.round > answer.of) return { say: `CI is still red after ${answer.of} corrections: ${links(real)}.` };
    const started = await api.ci(delivered, real.map(idOf));
    if (started.state === "started") return { say: `Correction ${started.round} of ${started.of}: CI failed on ${links(real)}.` };
    return started.state === "wait" ? GO_ON : SILENTLY;
  }

  if (cut.length === 0) {
    return { say: `CI fails on ${links(onBase)}, and on \`${codeIn(answer.base)}\` as well, so it was not sent back to the agent.` };
  }

  const notRun = `CI did not finish on ${links(cut)}`;
  if (entry.rerun || runs.length === 0 || runs.some(({ once }) => !once)) return { say: `${notRun}. It is yours to run again.` };
  // Before the call, so that a stop in between cannot have it run a second time
  followed.add({ ...entry, rerun: true });
  for (const { id } of runs) {
    const refused = await ci.rerun(cwd, prUrl, id);
    if (refused) return { say: `${notRun}, and GitHub did not let this worker run it again: \`${codeIn(refused)}\`` };
  }
  return GO_ON;
}

export const idOf = ({ name, job }: FailedCheck): string => (job ? `job:${job}` : `check:${name}`);

const codeIn = (text: string): string => text.replace(/[`\s]+/g, " ").trim().slice(0, 200);
const ADDRESS = /^https:\/\/[^\s()<>]+$/;

function links(checks: FailedOnCommit[]): string {
  const named = checks.slice(0, MAX_IN_COMMENT).map(({ name, url }) => {
    const shown = `\`${codeIn(scrub(name)) || "a check"}\``;
    return url && ADDRESS.test(url) ? `[${shown}](${url})` : shown;
  });
  const more = checks.length - named.length;
  return `${named.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}
