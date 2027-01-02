/**
 * Cuts the groups a run picked into CI jobs of about even time, from the measured seconds of each
 * spec (e2e/spec-times.json, written by scripts/spec-times.ts). Playwright's own `--shard` counts
 * tests, which left one shard of `project` at twice the minutes of the others (BP-1332).
 *
 * A shard is a run of neighbours in the alphabetical list, the order Playwright runs the files of a
 * job in anyway: a spec keeps the specs before and after it, whatever the times say, and only the
 * cuts move.
 */
import { GROUPS, type GroupName } from "./groups.ts";

/**
 * The most seconds of tests one job is given. The account runs 20 jobs at once for every open pull
 * request together, and each job spends 1.5 to 3 minutes before its first test, so a run wants few
 * jobs; 20 minutes is where the longest jobs of `people`, `automation` and `project` come out even.
 */
export const SHARD_SECONDS = 20 * 60;

export interface E2eJob {
  group: GroupName;
  shard: number;
  /** The files Playwright is given. Each keeps its `e2e/`: a bare `licence.spec.ts` also matches `organisations-licence.spec.ts` */
  specs: string;
  seconds: number;
}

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
  return groups.flatMap((group) => {
    const specs = [...GROUPS[group]].sort();
    const seconds = specs.map((spec) => times[spec] ?? unmeasured);
    const total = seconds.reduce((sum, value) => sum + value, 0);
    const parts = Math.min(specs.length, Math.max(1, Math.ceil(total / SHARD_SECONDS)));
    return evenCuts(seconds, parts).map(([start, end], i) => ({
      group,
      shard: i + 1,
      specs: specs.slice(start, end).map((spec) => `e2e/${spec}`).join(" "),
      seconds: Math.round(seconds.slice(start, end).reduce((sum, value) => sum + value, 0)),
    }));
  });
}
