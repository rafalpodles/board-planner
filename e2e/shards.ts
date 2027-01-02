/**
 * Cuts the groups a run picked into CI jobs of about even time, from the measured seconds of each
 * spec (e2e/spec-times.json, written by scripts/spec-times.ts). Playwright's own `--shard` counts
 * tests, which left one shard of `project` at twice the minutes of the others (BP-1332).
 *
 * A job starts one server, so the specs are first parted by the server each needs (e2e/servers.ts), and
 * the specs of all the groups are cut as one list: a group of five minutes needs no job of its own.
 *
 * A shard is a run of neighbours in that list, which is in the order Playwright runs a job in anyway,
 * group by group and the files of each alphabetically: a spec keeps the specs before and after it,
 * whatever the times say, and only the cuts move.
 */
import { GROUPS, GROUP_NAMES, type GroupName } from "./groups.ts";
import { IN_THE_PRODUCTION_JOB, serverOf, type ServerName } from "./servers.ts";

/**
 * The most seconds of tests one job is given. The account runs 20 jobs at once for every open pull
 * request together, and each job spends 1.5 to 3 minutes before its first test, so a run wants few
 * jobs; and a pull request waits for its longest one.
 */
export const SHARD_SECONDS = 15 * 60;

export interface E2eJob {
  server: ServerName;
  /** Counted for each server on its own */
  shard: number;
  /** The Playwright projects of its specs, a space between them */
  groups: string;
  /** The files Playwright is given. Each keeps its `e2e/`: a bare `licence.spec.ts` also matches `organisations-licence.spec.ts` */
  specs: string;
  seconds: number;
}

const SERVERS: readonly ServerName[] = ["production", "dev"];

export type SpecTimes = Readonly<Record<string, number>>;

export function median(values: readonly number[]): number {
  if (values.length === 0) return 1;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
}

/** Where to cut the list into `parts` consecutive runs, none empty, whose sums are as even as they get. */
export function evenCuts(seconds: readonly number[], parts: number): number[][] {
  const upTo = [0];
  for (const value of seconds) upTo.push(upTo[upTo.length - 1] + value);

  const cost = [[0, ...seconds.map(() => Infinity)]];
  const cutAt: number[][] = [[]];
  for (let part = 1; part <= parts; part++) {
    cost.push(upTo.map(() => Infinity));
    cutAt.push([]);
    for (let end = part; end < upTo.length; end++) {
      for (let start = part - 1; start < end; start++) {
        const total = cost[part - 1][start] + (upTo[end] - upTo[start]) ** 2;
        if (total < cost[part][end]) {
          cost[part][end] = total;
          cutAt[part][end] = start;
        }
      }
    }
  }

  const ranges: number[][] = [];
  for (let part = parts, end = seconds.length; part > 0; part--) {
    const start = cutAt[part][end];
    ranges.unshift([start, end]);
    end = start;
  }
  return ranges;
}

export function planShards(groups: readonly GroupName[], times: SpecTimes): E2eJob[] {
  const unmeasured = median(Object.values(times));
  const secondsOf = (specs: readonly { spec: string }[]) => specs.map(({ spec }) => times[spec] ?? unmeasured);
  const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
  const all = GROUP_NAMES.filter((group) => groups.includes(group)).flatMap((group) =>
    [...GROUPS[group]].sort().map((spec) => ({ group, spec }))
  );

  return SERVERS.flatMap((server) => {
    const list = all.filter(({ spec }) => serverOf(spec) === server && !IN_THE_PRODUCTION_JOB.includes(spec));
    if (list.length === 0) return [];
    const parts = Math.min(list.length, Math.ceil(sum(secondsOf(list)) / SHARD_SECONDS));
    return evenCuts(secondsOf(list), parts).map(([start, end], i) => {
      const own = list.slice(start, end);
      return {
        server,
        shard: i + 1,
        groups: [...new Set(own.map(({ group }) => group))].join(" "),
        specs: own.map(({ spec }) => `e2e/${spec}`).join(" "),
        seconds: Math.round(sum(secondsOf(own))),
      };
    });
  });
}
