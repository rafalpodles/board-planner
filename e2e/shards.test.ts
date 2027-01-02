import { describe, expect, it } from "vitest";
import { GROUPS, GROUP_NAMES } from "./groups";
import { evenCuts, median, planShards, SHARD_SECONDS, type E2eJob } from "./shards";
import TIMES from "./spec-times.json";

const sizes = (seconds: number[], parts: number) =>
  evenCuts(seconds, parts).map(([start, end]) => seconds.slice(start, end).reduce((a, b) => a + b, 0));
const filesOf = (jobs: E2eJob[]) => jobs.flatMap((job) => job.specs.split(" "));
const inOrder = (group: keyof typeof GROUPS) => [...GROUPS[group]].sort().map((spec) => `e2e/${spec}`);

describe("evenCuts", () => {
  it("cuts by time, not by count", () => {
    expect(evenCuts([100, 10, 10, 10, 10, 60], 2)).toEqual([[0, 1], [1, 6]]);
  });

  it("finds the most even cut, which giving each part its fill in turn would miss", () => {
    expect(sizes([6, 5, 5, 6, 2], 3)).toEqual([6, 10, 8]);
  });

  it("leaves no part empty, even when one spec outweighs the rest", () => {
    expect(evenCuts([1, 1, 500], 3)).toEqual([[0, 1], [1, 2], [2, 3]]);
  });
});

describe("planShards", () => {
  const settings: [string, Record<string, number>][] = [
    ["the measured times", TIMES],
    ["no times at all", {}],
    ["times ten times as long", Object.fromEntries(Object.entries(TIMES).map(([spec, s]) => [spec, s * 10]))],
  ];

  it.each(settings)("runs every spec of every group once, in the order Playwright would, with %s", (_, times) => {
    for (const group of GROUP_NAMES) {
      const jobs = planShards([group], times);
      expect(filesOf(jobs)).toEqual(inOrder(group));
      expect(jobs.map((job) => job.shard)).toEqual(jobs.map((_, i) => i + 1));
    }
  });

  it("gives a job to no group that was not asked for", () => {
    expect(new Set(planShards(["board", "a11y"], TIMES).map((job) => job.group))).toEqual(new Set(["board", "a11y"]));
    expect(planShards([], TIMES)).toEqual([]);
  });

  it("runs a spec nobody measured, and counts it as the median one", () => {
    const { "search.spec.ts": measured, ...rest } = TIMES;
    expect(measured).toBeGreaterThan(0);
    const [before] = planShards(["task-fields"], TIMES);
    const [job] = planShards(["task-fields"], rest);
    expect(job.specs).toBe(before.specs);
    expect(job.seconds).toBe(before.seconds - measured + median(Object.values(rest)));
  });

  it("cuts a group once its tests pass the limit, and no sooner", () => {
    const each = SHARD_SECONDS / GROUPS["task-fields"].length;
    const at = (seconds: number) => Object.fromEntries(GROUPS["task-fields"].map((spec) => [spec, seconds]));
    expect(planShards(["task-fields"], at(each * 0.99))).toHaveLength(1);
    expect(planShards(["task-fields"], at(each * 1.01))).toHaveLength(2);
  });

  it("cannot cut a group of one spec, however long it is", () => {
    expect(planShards(["a11y"], { "a11y-sweep.spec.ts": SHARD_SECONDS * 3 })).toHaveLength(1);
  });

  it("names each file so that Playwright's pattern matches no other", () => {
    const every = Object.values(GROUPS).flat().map((spec) => `/repo/e2e/${spec}`);
    for (const pattern of filesOf(planShards(GROUP_NAMES, TIMES))) {
      expect(every.filter((path) => new RegExp(pattern).test(path)), pattern).toHaveLength(1);
    }
  });
});

describe("e2e/spec-times.json", () => {
  it("holds a positive number of seconds for each spec", () => {
    expect(Object.keys(TIMES).length).toBeGreaterThan(0);
    for (const [spec, seconds] of Object.entries(TIMES)) expect(seconds, spec).toBeGreaterThan(0);
  });

  it("cuts every group into shards that differ by less than a third", () => {
    for (const group of GROUP_NAMES) {
      const seconds = planShards([group], TIMES).map((job) => job.seconds);
      expect(Math.min(...seconds), `${group}: ${seconds}`).toBeGreaterThan((Math.max(...seconds) * 2) / 3);
    }
  });
});
