import { Store } from "./outbox.js";

/**
 * What this machine itself put on a branch, which is the only thing a later run may replace there.
 * Neither the clone's tracking refs nor a commit's author can say it: any `git fetch` moves the
 * first, and the second is whatever somebody configured (BP-1292).
 */
export interface PushedCommits {
  ours(branch: string): Pushed[];
  /** Before the push: one that lands and is then killed, or whose second write fails, is still known. */
  pushing(branch: string, pushed: Pushed): void;
  pushed(branch: string, pushed: Pushed): void;
}

/**
 * `base` is what the commit was built on. Replacing the commit drops everything under it too, so it is
 * safe only for a run whose own base still holds `base`; empty when nobody recorded it.
 */
export interface Pushed {
  commit: string;
  base: string;
}

interface Entry {
  repository: string;
  branch: string;
  commits: Pushed[];
}

const MAX_ENTRIES = 2000;
const MAX_COMMITS = 10;

type Log = (message: string) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function entriesIn(value: unknown): Entry[] {
  if (!isRecord(value) || !Array.isArray(value.commits)) return [];
  const { repository, branch } = value;
  if (typeof repository !== "string" || typeof branch !== "string") return [];
  const commits = value.commits.flatMap((each): Pushed[] =>
    isRecord(each) && typeof each.commit === "string"
      ? [{ commit: each.commit, base: typeof each.base === "string" ? each.base : "" }]
      : [],
  );
  return [{ repository, branch, commits }];
}

/** Nothing recorded, so nothing on a remote is taken for this machine's own. */
export const NOTHING_PUSHED: PushedCommits = { ours: () => [], pushing: () => {}, pushed: () => {} };

/**
 * Keyed by repository and not by checkout: two checkouts of one repository push to the same branch.
 * A record that cannot be read or written costs a rerun its usual branch name, never a commit.
 */
export function createPushedCommits(
  store: Store,
  log: Log = (m) => console.error(m),
): (repository: string) => PushedCommits {
  function list(): Entry[] {
    try {
      const parsed: unknown = JSON.parse(store.read() || "[]");
      return Array.isArray(parsed) ? parsed.flatMap(entriesIn) : [];
    } catch {
      return [];
    }
  }

  return (repository) => {
    const ours = (branch: string): Pushed[] =>
      list().find((entry) => entry.repository === repository && entry.branch === branch)?.commits ?? [];

    function record(branch: string, commits: Pushed[]): void {
      const others = list().filter((entry) => entry.repository !== repository || entry.branch !== branch);
      try {
        store.write(JSON.stringify([...others, { repository, branch, commits }].slice(-MAX_ENTRIES)));
      } catch (error) {
        log(`could not record what was pushed to ${branch}: ${String(error)}`);
      }
    }

    return {
      ours,
      pushing: (branch, next) => {
        // The first is the one that landed, so a run of failed pushes must not crowd it out
        const [landed, ...tried] = ours(branch).filter((each) => each.commit !== next.commit);
        record(branch, [...(landed ? [landed] : []), ...[...tried, next].slice(1 - MAX_COMMITS)]);
      },
      pushed: (branch, landed) => record(branch, [landed]),
    };
  };
}
