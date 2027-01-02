import { posix } from "node:path";
import type { Delivery, PullRequestNow } from "./delivery.js";
import { repositoryOf, repositoryOfPullRequest } from "./delivery.js";
import type { Runner } from "./exec.js";
import { gitArgs, localGitEnv, requireGitPath } from "./git-safety.js";
import { type Hit, IMPORTS_UNREAD, instructionHits, named, withImports } from "./gates/protected-paths.js";
import type { KeptWork } from "./kept-work.js";
import type { Pushed } from "./pushed-commits.js";
import { keptBranch } from "./pushed-commits.js";
import { scrub } from "./scrub.js";
import type { DiffStats } from "./types.js";

const GIT_TIMEOUT_MS = 60_000;

/** The pull request a run corrects, as GitHub had it when the run began. */
export interface Correction {
  prUrl: string;
  branch: string;
  head: string;
}

export interface PullRequestGone {
  url: string;
  state: "merged" | "closed";
}

export type Prepared =
  | { kind: "ready"; correction: Correction; autoMergeTurnedOff: boolean }
  | { kind: "gone"; gone: PullRequestGone; why: string }
  /** Only a person can change what stands in the way. */
  | { kind: "refused"; why: string }
  | { kind: "unread"; why: string };

export interface Corrects {
  prUrl: string;
  /** Talks to GitHub from a directory the run's agent never writes in. */
  cwd: string;
  /** The project's repository in the server's words. */
  remote: string;
  baseBranch: string;
  delivery: Pick<Delivery, "pullRequest" | "turnOffAutoMerge">;
  /** Where failed CI sent it back and not a person: whether its newest commit is one this may start from. */
  startsAt?: (now: Pick<PullRequestNow, "branch" | "head">) => boolean;
}

export const pushedSinceCi = (prUrl: string): string =>
  `${prUrl} was pushed to since CI failed on it, so the agent does not correct that. To have it corrected from there, send the work back with remarks.`;

export const goneNow = ({ url, state }: PullRequestGone): string =>
  `${url} is ${state}, so nothing can be added to it. To have the change made all the same, move this task back to the column agents take work from: the next run starts from the base branch and is told the same remarks.`;

export const goneBeforeTheRound = ({ url, state }: PullRequestGone): string => `${url} was ${state}, so its failed CI was not corrected.`;

/** What a run that corrects a pull request starts from. Auto-merge goes off first, since half a correction could merge itself. */
export async function prepareCorrection({ prUrl, cwd, remote, baseBranch, delivery, startsAt }: Corrects): Promise<Prepared> {
  const theirs = repositoryOfPullRequest(prUrl);
  if (!theirs) return { kind: "refused", why: "This task was sent back to have its pull request corrected, and the board named no pull request this worker can read." };
  const ours = repositoryOf(remote);
  if (!ours) return { kind: "refused", why: `This project's repository address cannot be read, so the worker cannot tell whether ${prUrl} belongs to it.` };
  if (ours.toLowerCase() !== theirs.toLowerCase()) {
    return { kind: "refused", why: `${prUrl} is not in the repository this project's work goes to.` };
  }

  const unread: Prepared = { kind: "unread", why: `GitHub did not say what state ${prUrl} is in, so the run that was to correct it did not begin.` };
  let now = await delivery.pullRequest(cwd, prUrl);
  if (!now) return unread;
  if (now.state === "open" && now.fromFork) {
    return { kind: "refused", why: `${prUrl} comes from a fork, and a worker pushes only to the project's own repository.` };
  }
  if (now.state === "open" && now.base !== baseBranch) {
    return { kind: "refused", why: `${prUrl} goes into \`${now.base}\`, and this project's work is judged against \`${baseBranch}\`.` };
  }

  const pushedTo = (there: PullRequestNow) => there.state === "open" && startsAt !== undefined && !startsAt(there);
  if (pushedTo(now)) return { kind: "refused", why: pushedSinceCi(prUrl) };

  const autoMergeTurnedOff = now.state === "open" && now.autoMerge;
  if (autoMergeTurnedOff) {
    try {
      await delivery.turnOffAutoMerge(cwd, prUrl);
    } catch (error) {
      return {
        kind: "refused",
        why: `Auto-merge is on for ${prUrl} and could not be turned off, and a correction that is not finished could merge itself. Turn it off there, then send the work back again. ${scrub(String(error)).slice(0, 600)}`,
      };
    }
    now = await delivery.pullRequest(cwd, prUrl);
    if (!now) return unread;
    if (pushedTo(now)) return { kind: "refused", why: pushedSinceCi(prUrl) };
  }
  if (now.state !== "open") {
    const gone: PullRequestGone = { url: prUrl, state: now.state };
    return { kind: "gone", gone, why: goneNow(gone) };
  }
  return { kind: "ready", correction: { prUrl, branch: now.branch, head: now.head }, autoMergeTurnedOff };
}

/**
 * Why work a run kept cannot go on a pull request as it is now, or empty. A head the clone does not have came after that work.
 * Work on a commit somebody took off is put on a branch of its own, in the clone alone.
 */
export async function keptWorkPastUse(runner: Runner, gitPath: string, repoPath: string, taskKey: string, { prUrl, head }: Correction, kept: Pick<KeptWork, "commit" | "pushedCommit" | "startedFrom">): Promise<string> {
  const holds = (commit: string, under: string) => standsOn(runner, gitPath, repoPath, under, commit);
  if (!(await holds(kept.commit, head))) return `${prUrl} has changed since, and that work does not stand on what it holds now`;
  const wasThere = kept.pushedCommit || kept.startedFrom;
  if (!wasThere || (await holds(head, wasThere))) return "";
  const branch = keptBranch(taskKey, kept.commit);
  await runner.run(requireGitPath(gitPath), gitArgs(["branch", "--no-track", "--", branch, kept.commit]), { cwd: repoPath, timeoutMs: GIT_TIMEOUT_MS, env: localGitEnv() });
  const isThere = await holds(kept.commit, `refs/heads/${branch}`);
  return `it stands on \`${wasThere.slice(0, 10)}\`, which ${prUrl} no longer holds${isThere ? `. That work is kept on \`${branch}\`, in the clone on this worker's machine` : ""}`;
}

async function standsOn(runner: Runner, gitPath: string, repoPath: string, head: string, commit: string): Promise<boolean> {
  if (head === commit) return true;
  const result = await runner.run(requireGitPath(gitPath), gitArgs(["merge-base", "--is-ancestor", head, commit]), {
    cwd: repoPath,
    timeoutMs: GIT_TIMEOUT_MS,
    env: localGitEnv(),
  });
  return result.code === 0;
}

const MAX_HOPS = 5;

export interface InstructionsIn {
  runner: Runner;
  gitPath: string;
  worktreePath: string;
  baseSha: string;
  head: string;
  accepted: string[];
  /** What this worker made. Nobody else's words are in a file that only commits of its ordinary runs changed. */
  madeHere: Pushed[];
  diff: DiffStats;
}

/**
 * What an agent takes as instructions in this commit, or such a file imports, that is not as it is in the base branch,
 * nor as a person accepted it on this task. Asked before a correction, and by its gates of what it made.
 */
export async function foreignInstructions({ runner, gitPath, worktreePath, baseSha, head, accepted, madeHere, diff }: InstructionsIn): Promise<Hit[]> {
  const ask = (args: string[]) => runner.run(requireGitPath(gitPath), gitArgs(args), { cwd: worktreePath, timeoutMs: GIT_TIMEOUT_MS, env: localGitEnv() });
  const read = async (args: string[]): Promise<string> => {
    const { code, stdout, stderr } = await ask(args);
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${scrub(stderr)}`);
    return stdout;
  };
  /** What stands at a path in a commit, and behind it where that is a link. Null where the commit is not in this clone. */
  const entry = async (commit: string, path: string, hops = 0): Promise<string | null> => {
    const { code, stdout } = await ask(["ls-tree", "-z", "--full-tree", commit, "--", path]);
    if (code !== 0) return null;
    if (!stdout.startsWith("120000 ") || hops === MAX_HOPS) return stdout;
    const target = posix.join(posix.dirname(path), await read(["cat-file", "blob", stdout.split(/[ \t]/)[2]]));
    return target.startsWith("..") || target.startsWith("/") ? stdout : stdout + ((await entry(commit, target, hops + 1)) ?? "");
  };

  const foreign: Hit[] = [];
  const onlyFromTheTask = async (path: string): Promise<boolean> => {
    const by = (await read(["rev-list", `${baseSha}..${head}`, "--", `:(top,literal)${path}`])).split("\n").filter(Boolean);
    const made = by.map((commit) => madeHere.filter((each) => each.commit === commit));
    return made.length > 0 && made.every((each) => each.length > 0 && each.every(({ afterSendBack }) => !afterSendBack));
  };
  const hits = instructionHits(diff);
  for (const hit of withImports(diff, hits)) {
    const there = await entry(head, hit.path);
    if (there !== null && there === (await entry(baseSha, hit.path))) continue;
    const asAccepted = await Promise.all(accepted.map((commit) => entry(commit, hit.path)));
    if (there !== null && asAccepted.includes(there)) continue;
    if (hits.includes(hit) || !(await onlyFromTheTask(hit.path))) foreign.push(hit);
  }
  return foreign;
}

/** Why no agent may start on this pull request, or empty. */
export async function whyNotCorrected(about: InstructionsIn, prUrl: string): Promise<string> {
  if (about.diff.instructionImports === null) return `${prUrl} was not corrected: ${IMPORTS_UNREAD}. Import less there, then send the work back again.`;
  const foreign = await foreignInstructions(about);
  return foreign.length === 0 ? "" : `${prUrl} changes ${named(foreign, { keep: 3 })}, which an agent takes as instructions, and nobody has accepted that change on this task. Merge it into the base branch first or take it off the pull request, then send the work back again.`;
}
