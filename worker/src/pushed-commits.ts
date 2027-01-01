import { Store } from "./outbox.js";

/**
 * What this machine itself put on a branch, which is the only thing a later run may replace there.
 * Neither the clone's tracking refs nor a commit's author can say it: any `git fetch` moves the
 * first, and the second is whatever somebody configured (BP-1292).
 */
export interface PushedCommits {
  ours(branch: string): string[];
  /** Before the push: one that lands and is then killed, or whose second write fails, is still known. */
  pushing(branch: string, commit: string): void;
  pushed(branch: string, commit: string): void;
}

interface Entry {
  repository: string;
  branch: string;
  commits: string[];
}

const MAX_ENTRIES = 2000;
const MAX_COMMITS = 10;

type Log = (message: string) => void;

function isEntry(value: unknown): value is Entry {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.repository === "string" &&
    typeof entry.branch === "string" &&
    Array.isArray(entry.commits) &&
    entry.commits.every((commit) => typeof commit === "string")
  );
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
      return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
    } catch {
      return [];
    }
  }

  return (repository) => {
    const ours = (branch: string): string[] =>
      list().find((entry) => entry.repository === repository && entry.branch === branch)?.commits ?? [];

    function record(branch: string, commits: string[]): void {
      const others = list().filter((entry) => entry.repository !== repository || entry.branch !== branch);
      try {
        store.write(JSON.stringify([...others, { repository, branch, commits }].slice(-MAX_ENTRIES)));
      } catch (error) {
        log(`could not record what was pushed to ${branch}: ${String(error)}`);
      }
    }

    return {
      ours,
      pushing: (branch, commit) => {
        // The first is the one that landed, so a run of failed pushes must not crowd it out
        const [landed, ...tried] = ours(branch).filter((each) => each !== commit);
        record(branch, [...(landed ? [landed] : []), ...[...tried, commit].slice(1 - MAX_COMMITS)]);
      },
      pushed: (branch, commit) => record(branch, [commit]),
    };
  };
}
