import { describe, expect, it } from "vitest";
import { GROUPS, GROUP_NAMES, type GroupName } from "./groups";
import { IN_THE_PRODUCTION_JOB, serverOf } from "./servers";
import { evenCuts, median, planShards, SHARD_SECONDS, type E2eJob } from "./shards";
import TIMES from "./spec-times.json";

const sizes = (seconds: number[], parts: number) =>
  evenCuts(seconds, parts).map(([start, end]) => seconds.slice(start, end).reduce((a, b) => a + b, 0));
const filesOf = (jobs: E2eJob[]) => jobs.flatMap((job) => job.specs.split(" "));
const inOrder = (groups: readonly GroupName[]) =>
  (["production", "dev"] as const).flatMap((server) =>
    groups.flatMap((group) =>
      [...GROUPS[group]]
        .sort()
        .filter((spec) => serverOf(spec) === server && !IN_THE_PRODUCTION_JOB.includes(spec))
        .map((spec) => `e2e/${spec}`)
    )
  );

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
    for (const groups of [GROUP_NAMES, ...GROUP_NAMES.map((group) => [group])]) {
      const jobs = planShards(groups, times);
      expect(filesOf(jobs)).toEqual(inOrder(groups));
      for (const server of ["production", "dev"]) {
        const own = jobs.filter((job) => job.server === server);
        expect(own.map((job) => job.shard)).toEqual(own.map((_, i) => i + 1));
      }
    }
  });

  it("gives a job to no group that was not asked for", () => {
    const named = planShards(["board", "a11y"], TIMES).flatMap((job) => job.groups.split(" "));
    expect(new Set(named)).toEqual(new Set(["board", "a11y"]));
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

  it("names the groups of a job's specs, all of them: Playwright runs no other", () => {
    for (const { groups, specs } of planShards(GROUP_NAMES, TIMES)) {
      const owners = GROUP_NAMES.filter((group) => GROUPS[group].some((spec) => specs.split(" ").includes(`e2e/${spec}`)));
      expect(groups.split(" ")).toEqual(owners);
    }
  });

  it("cuts a group once its tests pass the limit, and no sooner", () => {
    const each = SHARD_SECONDS / GROUPS["task-fields"].length;
    const at = (seconds: number) => Object.fromEntries(GROUPS["task-fields"].map((spec) => [spec, seconds]));
    expect(planShards(["task-fields"], at(each * 0.99))).toHaveLength(1);
    expect(planShards(["task-fields"], at(each * 1.01))).toHaveLength(2);
  });

  it("cannot cut one spec, however long it is", () => {
    const jobs = planShards(["a11y"], { "a11y-sweep.spec.ts": SHARD_SECONDS * 3 });
    expect(jobs.filter((job) => job.server === "production")).toHaveLength(1);
  });

  it("starts one server in a job, the one its specs are declared for", () => {
    for (const { server, specs } of planShards(GROUP_NAMES, TIMES)) {
      expect(specs.split(" ").filter((spec) => serverOf(spec.slice("e2e/".length)) !== server)).toEqual([]);
    }
  });

  it("leaves out only what the production job runs on every push", () => {
    const planned = filesOf(planShards(GROUP_NAMES, TIMES)).map((spec) => spec.slice("e2e/".length));
    const left = Object.values(GROUPS).flat().filter((spec) => !planned.includes(spec));
    expect(left.sort()).toEqual([...IN_THE_PRODUCTION_JOB].sort());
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

  it("cuts a full run into shards that differ by less than a third on one server", () => {
    for (const server of ["production", "dev"]) {
      const seconds = planShards(GROUP_NAMES, TIMES).filter((job) => job.server === server).map((job) => job.seconds);
      expect(Math.min(...seconds), `${server}: ${seconds}`).toBeGreaterThan((Math.max(...seconds) * 2) / 3);
    }
  });
});
