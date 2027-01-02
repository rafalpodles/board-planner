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
  /** Every commit of this machine's own that was the branch's newest, in the clone or on the remote. */
  made(branch: string): Pushed[];
  making(branch: string, made: Pushed): void;
  /** What is known to have been on the branch or on one beside it, whoever has moved either since. */
  published(branch: string): string[];
  /** Where the remote's branch was when this machine looked: a push may have landed without an answer. */
  seen(branch: string, head: string): void;
}

/**
 * `base` is what the commit was built on. Replacing the commit drops everything under it too, so it is
 * safe only for a run whose own base still holds `base`; empty when nobody recorded it.
 */
export interface Pushed {
  commit: string;
  base: string;
  /** Made by a run that was told remarks on delivered work, so its content may come from outside the task. */
  afterSendBack?: true;
}

interface Entry {
  repository: string;
  branch: string;
  commits: Pushed[];
  made: Pushed[];
  published: string[];
}

const MAX_ENTRIES = 2000;
const MAX_COMMITS = 10;
/** More than a pull request holds after many corrections. A run asks git about each, so not without end. */
const MAX_MADE = 100;
// Well above what is known as made here, as each run can add two: a commit still known as made but no longer as pushed would count as never pushed
const MAX_PUBLISHED = 300;

type Log = (message: string) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function commitsIn(value: unknown): Pushed[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((each): Pushed[] =>
    isRecord(each) && typeof each.commit === "string"
      ? [{ commit: each.commit, base: typeof each.base === "string" ? each.base : "", ...(each.afterSendBack === true ? { afterSendBack: true as const } : {}) }]
      : [],
  );
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((each) => typeof each === "string") : []);

function entriesIn(value: unknown): Entry[] {
  if (!isRecord(value)) return [];
  const { repository, branch } = value;
  if (typeof repository !== "string" || typeof branch !== "string") return [];
  return [{ repository, branch, commits: commitsIn(value.commits), made: commitsIn(value.made), published: strings(value.published) }];
}

/** Nothing recorded, so nothing on a remote is taken for this machine's own. */
export const NOTHING_PUSHED: PushedCommits = {
  ours: () => [],
  pushing: () => {},
  pushed: () => {},
  made: () => [],
  making: () => {},
  published: () => [],
  seen: () => {},
};

/** Where a commit of a task is kept in the clone alone, out of the way of the runs that reuse the task's branch. */
export function keptBranch(taskKey: string, commit: string): string {
  return `${taskKey.toLowerCase()}/kept-${commit.slice(0, 10)}`;
}

/**
 * The newest commit under `start` that this machine did not make. A run that continues from `start`
 * is recorded as built on this and not on its merge base: a later run that replaced the run's tip
 * while only the merge base held would drop a person's commits between the two (BP-1293).
 */
export function builtOn(record: PushedCommits, branch: string, start: string): string {
  return record.made(branch).find((each) => each.commit === start)?.base || start;
}

/**
 * Keyed by repository and not by checkout: two checkouts of one repository push to the same branch.
 * A record that cannot be read or written costs a rerun its usual branch name, never a commit.
 */
export function createPushedCommits(
  store: Store,
  log: Log = (m) => console.error(m),
): (repository: string, afterSendBack?: boolean) => PushedCommits {
  function list(): Entry[] {
    try {
      const parsed: unknown = JSON.parse(store.read() || "[]");
      return Array.isArray(parsed) ? parsed.flatMap(entriesIn) : [];
    } catch {
      return [];
    }
  }

  return (repository, afterSendBack = false) => {
    const entryOf = (branch: string): Entry =>
      list().find((entry) => entry.repository === repository && entry.branch === branch) ?? {
        repository,
        branch,
        commits: [],
        made: [],
        published: [],
      };
    const ours = (branch: string): Pushed[] => entryOf(branch).commits;

    function record(branch: string, changed: Partial<Pick<Entry, "commits" | "made" | "published">>): void {
      const others = list().filter((entry) => entry.repository !== repository || entry.branch !== branch);
      try {
        store.write(JSON.stringify([...others, { ...entryOf(branch), ...changed }].slice(-MAX_ENTRIES)));
      } catch (error) {
        log(`could not record the worker's commits on ${branch}: ${String(error)}`);
      }
    }

    const publishedWith = (branch: string, head: string): string[] =>
      [...entryOf(branch).published.filter((each) => each !== head), head].slice(-MAX_PUBLISHED);

    const made = (branch: string): Pushed[] => {
      const entry = entryOf(branch);
      return [...entry.made, ...entry.commits];
    };
    const marked = (branch: string, next: Pushed): Pushed =>
      afterSendBack || made(branch).some((each) => each.commit === next.commit && each.afterSendBack) ? { ...next, afterSendBack: true } : next;

    return {
      ours,
      pushing: (branch, next) => {
        // The first is the one that landed, so a run of failed pushes must not crowd it out
        const [landed, ...tried] = ours(branch).filter((each) => each.commit !== next.commit);
        record(branch, { commits: [...(landed ? [landed] : []), ...[...tried, marked(branch, next)].slice(1 - MAX_COMMITS)] });
      },
      pushed: (branch, landed) => {
        record(branch, { commits: [marked(branch, landed)], published: publishedWith(branch, landed.commit) });
      },
      seen: (branch, head) => {
        if (entryOf(branch).published.at(-1) !== head) record(branch, { published: publishedWith(branch, head) });
      },
      published: (branch) =>
        list()
          .filter((entry) => entry.repository === repository && (entry.branch === branch || entry.branch.startsWith(`${branch}-`)))
          .flatMap((entry) => entry.published),
      made,
      making: (branch, next) => {
        const earlier = entryOf(branch).made.filter((each) => each.commit !== next.commit);
        record(branch, { made: [...earlier, marked(branch, next)].slice(-MAX_MADE) });
      },
    };
  };
}
