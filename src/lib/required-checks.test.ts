import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchChecks, type ParsedPR, requiredChecksOf, withChecks } from "./github";
import { type RequiredCheck, requiredChecksReader } from "./required-checks";

const ACTIONS = 15368;

const run = (name: string, conclusion: string | null, over: Record<string, unknown> = {}) => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  app: { id: ACTIONS },
  ...over,
});
const posted = (...statuses: [string, string][]) => ({
  state: statuses.some(([, state]) => state === "failure" || state === "error")
    ? "failure"
    : statuses.length > 0 && statuses.every(([, state]) => state === "success")
      ? "success"
      : "pending",
  total_count: statuses.length,
  statuses: statuses.map(([context, state]) => ({ context, state })),
});

const ruleset = (...checks: { context: string; integration_id?: number }[]) => ({
  type: "required_status_checks",
  parameters: { strict_required_status_checks_policy: true, required_status_checks: checks },
});
const unprotected = {
  protected: false,
  protection: { enabled: false, required_status_checks: { enforcement_level: "off", contexts: [], checks: [] } },
};
const classic = (contexts: string[], checks: { context: string; app_id: number | null }[] = []) => ({
  protected: true,
  protection: { enabled: true, required_status_checks: { enforcement_level: "non_admins", contexts, checks } },
});

let commit: { runs: unknown[]; status: unknown };
let rules: Record<string, unknown>;
let branches: Record<string, unknown>;
let refused: { match: string; status: number; headers?: Record<string, string> } | null;
let asked: string[];

beforeEach(() => {
  commit = { runs: [], status: posted() };
  rules = {};
  branches = {};
  refused = null;
  asked = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (address: string) => {
      const { pathname } = new URL(String(address));
      const path = pathname.replace("/repos/o/r/", "");
      asked.push(path);
      if (refused && path.startsWith(refused.match)) {
        return new Response("no", { status: refused.status, headers: refused.headers });
      }
      const branch = decodeURIComponent(path.split("/").at(-1)!);
      const body = path.startsWith("rules/branches/")
        ? (rules[branch] ?? [])
        : path.startsWith("branches/")
          ? (branches[branch] ?? unprotected)
          : path.endsWith("/status")
            ? commit.status
            : { total_count: commit.runs.length, check_runs: commit.runs };
      return new Response(JSON.stringify(body), { status: 200 });
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

const pr = (over: Partial<ParsedPR> = {}): ParsedPR => ({
  number: 1,
  title: "Some change",
  state: "open",
  url: "https://github.com/o/r/pull/1",
  mergedAt: null,
  updatedAt: new Date("2026-09-01T00:00:00Z"),
  matchedTaskNumbers: [5],
  headSha: "sha1",
  baseBranch: "main",
  draft: false,
  headRepository: "o/r",
  ...over,
});

const judged = async (over: Partial<ParsedPR> = {}) => {
  const [{ ci, ciLabel, ciPassed }] = await withChecks([pr(over)], "o", "r", "t");
  return { ci, ciLabel, ciPassed };
};
const without = async () => {
  const { ci, ciLabel, ciPassed } = await fetchChecks("o", "r", "sha1", "t");
  return { ci, ciLabel, ciPassed };
};

const passed = (ciLabel: string) => ({ ci: "success", ciLabel, ciPassed: true });
const failed = (ciLabel: string) => ({ ci: "failure", ciLabel, ciPassed: false });
const waiting = (ciLabel: string) => ({ ci: "running", ciLabel, ciPassed: false });

describe("a commit onto a branch that requires checks", () => {
  beforeEach(() => {
    rules.main = [ruleset({ context: "CI passed" })];
  });

  it.each(["cancelled", "failure", "timed_out"])("passes although a job nobody requires ended %s", async (conclusion) => {
    commit.runs = [run("macOS", conclusion), run("CI passed", "success")];

    expect(await without()).toEqual(failed("macOS"));
    expect(await judged()).toEqual(passed("CI passed"));
  });

  it("passes although a status nobody requires failed, or a job nobody requires is running", async () => {
    commit = { runs: [run("CI passed", "success"), run("nightly", null)], status: posted(["coverage", "failure"]) };
    expect(await judged()).toEqual(passed("CI passed"));
  });

  it.each(["failure", "cancelled", "timed_out", "action_required", "startup_failure"])(
    "fails when the required one ended %s",
    async (conclusion) => {
      commit.runs = [run("unit", "success"), run("CI passed", conclusion)];
      expect(await judged()).toEqual(failed("CI passed"));
    }
  );

  it("waits for a required one that is running, has not reported, or went stale", async () => {
    commit.runs = [run("unit", "success"), run("CI passed", null)];
    expect(await judged()).toEqual(waiting("CI passed"));

    commit.runs = [run("unit", "success")];
    expect(await without()).toEqual(passed("unit"));
    expect(await judged()).toEqual(waiting("CI passed"));

    commit.runs = [run("unit", "success"), run("CI passed", "stale")];
    expect(await judged()).toEqual(waiting("CI passed"));
  });

  it("waits when nothing at all has run, or only a job nobody requires failed", async () => {
    expect(await judged()).toEqual(waiting("CI passed"));

    commit.runs = [run("macOS", "cancelled")];
    expect(await judged()).toEqual(waiting("CI passed"));
  });

  it("needs every required one, and names the one that is missing", async () => {
    rules.main = [ruleset({ context: "CI passed" }), ruleset({ context: "licence" })];
    commit.runs = [run("CI passed", "success")];
    expect(await judged()).toEqual(waiting("licence"));

    commit.status = posted(["licence", "success"]);
    expect(await judged()).toMatchObject({ ci: "success", ciPassed: true });
  });

  it("does not take one of two runs of a required name for the answer", async () => {
    commit.runs = [run("CI passed", "success"), run("CI passed", "failure")];
    expect(await judged()).toEqual(failed("CI passed"));

    commit.runs = [run("CI passed", "success"), run("CI passed", null)];
    expect(await judged()).toEqual(waiting("CI passed"));
  });

  it("needs both a run and a status of the required name to pass", async () => {
    commit = { runs: [run("CI passed", "success")], status: posted(["CI passed", "failure"]) };
    expect(await judged()).toEqual(failed("CI passed"));

    commit.status = posted(["CI passed", "pending"]);
    expect(await judged()).toEqual(waiting("CI passed"));
  });

  it("accepts a skipped one as GitHub does, without calling a commit where all were skipped a pass", async () => {
    commit.runs = [run("CI passed", "skipped"), run("unit", "success")];
    expect(await judged()).toMatchObject({ ci: "success", ciPassed: false });

    rules.main = [ruleset({ context: "CI passed" }, { context: "unit" })];
    expect(await judged()).toEqual(passed("unit"));
  });

  it("does not match a name by its case or its beginning", async () => {
    commit.runs = [run("ci passed", "success"), run("CI passed (2)", "success")];
    expect(await judged()).toEqual(waiting("CI passed"));
  });
});

describe("a required check tied to one app", () => {
  beforeEach(() => {
    rules.main = [ruleset({ context: "CI passed", integration_id: ACTIONS })];
  });

  it("is not met by another app's run of that name", async () => {
    commit.runs = [run("CI passed", "success", { app: { id: 7 } })];
    expect(await judged()).toEqual(waiting("CI passed"));

    commit.runs = [run("CI passed", "success", { app: null })];
    expect(await judged()).toEqual(waiting("CI passed"));

    commit.runs = [run("CI passed", "failure", { app: { id: 7 } }), run("CI passed", "success")];
    expect(await judged()).toEqual(passed("CI passed"));
  });

  it("leaves every check to decide when only a status carries the name, since a status names no app", async () => {
    commit = { runs: [run("macOS", "cancelled")], status: posted(["CI passed", "success"]) };
    expect(await judged()).toEqual(failed("macOS"));

    commit = { runs: [run("macOS", "success")], status: posted(["CI passed", "pending"]) };
    expect(await judged()).toEqual(waiting("CI passed"));
  });
});

describe("evidence that was read in part", () => {
  beforeEach(() => {
    rules.main = [ruleset({ context: "CI passed" })];
  });

  it("is unknown, not failed, when what was read failed only where nothing is required", async () => {
    commit.runs = [run("macOS", "cancelled"), run("CI passed", "success")];
    refused = { match: "commits/sha1/status", status: 500 };
    expect(await judged()).toEqual({ ci: "unknown", ciLabel: null, ciPassed: false });
  });

  it("still fails on a required failure it did read", async () => {
    commit.runs = [run("CI passed", "failure")];
    refused = { match: "commits/sha1/status", status: 500 };
    expect(await judged()).toEqual(failed("CI passed"));
  });

  it("leaves every check to decide when more statuses were posted than one page lists", async () => {
    commit = { runs: [run("CI passed", "success"), run("macOS", "cancelled")], status: { ...posted(["a", "success"]), total_count: 31 } };
    expect(await judged()).toEqual(failed("macOS"));
  });
});

describe("when what is required is not known", () => {
  const commits: { runs: unknown[]; status: unknown }[] = [
    { runs: [run("macOS", "cancelled"), run("CI passed", "success")], status: posted() },
    { runs: [run("unit", "success")], status: posted() },
    { runs: [run("unit", null)], status: posted(["coverage", "success"]) },
    { runs: [run("unit", "skipped")], status: posted() },
    { runs: [], status: posted() },
  ];
  const sameAsToday = async () => {
    for (const each of commits) {
      commit = each;
      expect(await judged()).toEqual(await without());
    }
  };

  it("answers as before when nothing is required", async () => {
    rules.main = [{ type: "pull_request", parameters: {} }, { type: "deletion" }, { type: "non_fast_forward" }];
    await sameAsToday();
    expect(asked).toContain("branches/main");
  });

  it.each([
    ["the rulesets are refused", { match: "rules/", status: 403 }],
    ["the rulesets are not found", { match: "rules/", status: 404 }],
    ["GitHub is out of requests", { match: "rules/", status: 403, headers: { "x-ratelimit-remaining": "0" } }],
    ["the branch is refused, as it is without Contents access", { match: "branches/", status: 403 }],
    ["the branch is gone", { match: "branches/", status: 404 }],
  ])("answers as before when %s", async (_why, refusal) => {
    rules.main = [ruleset({ context: "CI passed" })];
    refused = refusal;
    await sameAsToday();
  });

  it.each([
    ["a rule of a kind that requires checks without naming them", () => void (rules.main = [ruleset({ context: "CI passed" }), { type: "workflows" }])],
    ["a full page of rules", () => void (rules.main = [ruleset({ context: "CI passed" }), ...Array(99).fill({ type: "deletion" })])],
    ["rules that are not a list", () => void (rules.main = { message: "moved" })],
    ["a required check with no name", () => void (rules.main = [{ type: "required_status_checks", parameters: { required_status_checks: [{}] } }])],
    ["a protected branch that does not say what it requires", () => void (branches.main = { protected: true })],
  ])("answers as before with %s", async (_what, arrange) => {
    rules.main = [ruleset({ context: "CI passed" })];
    arrange();
    await sameAsToday();
  });

  it("answers as before for a pull request with no base branch, and asks nothing about it", async () => {
    commit = commits[0];
    expect(await judged({ baseBranch: null })).toEqual(await without());
    expect(asked.filter((path) => !path.startsWith("commits/"))).toEqual([]);
  });
});

describe("what a base branch requires", () => {
  const required = (branch = "main"): Promise<RequiredCheck[]> => requiredChecksOf("o", "r", "t")(branch);

  it("is read from its rulesets and its classic protection together", async () => {
    rules.main = [ruleset({ context: "CI passed", integration_id: ACTIONS }, { context: "licence" })];
    branches.main = classic(["build", "lint", "old"], [
      { context: "build", app_id: ACTIONS },
      { context: "lint", app_id: -1 },
    ]);

    expect(await required()).toEqual([
      { name: "CI passed", appId: ACTIONS },
      { name: "licence", appId: null },
      { name: "build", appId: ACTIONS },
      { name: "lint", appId: null },
      { name: "old", appId: null },
    ]);
  });

  it("is read for the branch each pull request is onto", async () => {
    rules["release/2"] = [ruleset({ context: "CI passed" })];
    commit.runs = [run("macOS", "cancelled"), run("CI passed", "success")];

    expect(await judged({ baseBranch: "release/2" })).toEqual(passed("CI passed"));
    expect(await judged({ baseBranch: "main" })).toEqual(failed("macOS"));
    expect(asked).toContain("rules/branches/release%2F2");
  });

  it("is asked about once per branch in a sync, however many pull requests are onto it", async () => {
    const onto = (baseBranch: string, count: number) =>
      Array.from({ length: count }, (_, i) => pr({ number: i, baseBranch, headSha: `${baseBranch}${i}` }));

    await withChecks([...onto("main", 9), ...onto("next", 3)], "o", "r", "t");

    expect(asked.filter((path) => !path.startsWith("commits/")).sort()).toEqual([
      "branches/main",
      "branches/next",
      "rules/branches/main",
      "rules/branches/next",
    ]);
  });

  it("asks once about a branch GitHub refuses, too", async () => {
    const ask = vi.fn().mockRejectedValue(new Error("no"));
    const read = requiredChecksReader(ask);

    expect(await Promise.all([read("main"), read("main")])).toEqual([[], []]);
    expect(await read("main")).toEqual([]);
    expect(ask).toHaveBeenCalledTimes(1);
  });
});
