import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchChecks, type ParsedPR, requiredChecksOf, withChecks } from "./github";
import { RECENT_LIST_MS, type RequiredChecks, requiredChecksReader } from "./required-checks";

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
let workflowRuns: unknown[];
let rules: Record<string, unknown>;
let branches: Record<string, unknown>;
let refused: { match: string; status: number; headers?: Record<string, string>; body?: string } | null;
let asked: string[];
let queries: Record<string, string>;

beforeEach(() => {
  commit = { runs: [], status: posted() };
  workflowRuns = [];
  rules = {};
  branches = {};
  refused = null;
  asked = [];
  queries = {};
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn(async (address: string) => {
      const { pathname, search } = new URL(String(address));
      const path = pathname.replace("/repos/o/r/", "");
      queries[path] = search;
      asked.push(path);
      if (refused && path.startsWith(refused.match)) {
        return new Response(refused.body ?? "no", { status: refused.status, headers: refused.headers });
      }
      const branch = decodeURIComponent(path.split("/").at(-1)!);
      const body = path.startsWith("rules/branches/")
        ? (rules[branch] ?? [])
        : path.startsWith("branches/")
          ? (branches[branch] ?? unprotected)
          : path === "actions/runs"
            ? { total_count: workflowRuns.length, workflow_runs: workflowRuns }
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
  const [{ ci, ciLabel, ciPassed, ciNotReported }] = await withChecks([pr(over)], "o", "r", "t");
  return { ci, ciLabel, ciPassed, ...(ciNotReported ? { ciNotReported } : {}) };
};
const without = async () => {
  const { ci, ciLabel, ciPassed } = await fetchChecks("o", "r", "sha1", "t");
  return { ci, ciLabel, ciPassed };
};

const passed = (ciLabel: string) => ({ ci: "success", ciLabel, ciPassed: true });
const failed = (ciLabel: string) => ({ ci: "failure", ciLabel, ciPassed: false });
const running = (ciLabel: string) => ({ ci: "running", ciLabel, ciPassed: false });
const notReported = (ciLabel: string) => ({ ...running(ciLabel), ciNotReported: true });
const unknown = { ci: "unknown", ciLabel: null, ciPassed: false };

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

  it("opens the required one that failed, not the first that did, and nothing for one that has not reported", async () => {
    const fetched = async () => (await withChecks([pr()], "o", "r", "t"))[0];
    const page = (name: string) => ({ html_url: `https://ci.test/${name}` });
    rules.main = [ruleset({ context: "gate" })];
    commit.runs = [run("macOS", "failure", page("macOS")), run("gate", "failure", page("gate"))];
    expect(await fetched()).toMatchObject({ ci: "failure", ciLabel: "gate", ciUrl: "https://ci.test/gate" });

    commit.runs = [run("macOS", "failure", page("macOS"))];
    expect(await fetched()).toMatchObject({ ci: "running", ciLabel: "gate", ciNotReported: true, ciUrl: null });

    commit = {
      runs: [],
      status: {
        state: "failure",
        total_count: 2,
        statuses: ["lint", "gate"].map((context) => ({ context, state: "failure", target_url: `https://ci.test/${context}` })),
      },
    };
    expect(await fetched()).toMatchObject({ ci: "failure", ciLabel: "gate", ciUrl: "https://ci.test/gate" });
  });

  it("waits for a required one that is running, has not reported, or went stale", async () => {
    commit.runs = [run("unit", "success"), run("CI passed", null)];
    expect(await judged()).toEqual(running("CI passed"));

    commit.runs = [run("unit", "success")];
    expect(await without()).toEqual(passed("unit"));
    expect(await judged()).toEqual(notReported("CI passed"));

    commit.runs = [run("unit", "success"), run("CI passed", "stale")];
    expect(await judged()).toEqual(notReported("CI passed"));
  });

  it("waits when nothing at all has run, or only a job nobody requires failed", async () => {
    expect(await judged()).toEqual(notReported("CI passed"));

    commit.runs = [run("macOS", "cancelled")];
    expect(await judged()).toEqual(notReported("CI passed"));
  });

  it("needs every required one, and names the one that is missing", async () => {
    rules.main = [ruleset({ context: "CI passed" }), ruleset({ context: "licence" })];
    commit.runs = [run("CI passed", "success")];
    expect(await judged()).toEqual(notReported("licence"));

    commit.status = posted(["licence", "success"]);
    expect(await judged()).toMatchObject({ ci: "success", ciPassed: true });
  });

  it("does not take one of two runs of a required name for the answer", async () => {
    commit.runs = [run("CI passed", "success"), run("CI passed", "failure")];
    expect(await judged()).toEqual(failed("CI passed"));

    commit.runs = [run("CI passed", "success"), run("CI passed", null)];
    expect(await judged()).toEqual(running("CI passed"));
  });

  it("needs both a run and a status of the required name to pass", async () => {
    commit = { runs: [run("CI passed", "success")], status: posted(["CI passed", "failure"]) };
    expect(await judged()).toEqual(failed("CI passed"));

    commit.status = posted(["CI passed", "pending"]);
    expect(await judged()).toEqual(running("CI passed"));
  });

  it("accepts a skipped one as GitHub does, without calling a commit where all were skipped a pass", async () => {
    commit.runs = [run("CI passed", "skipped"), run("unit", "success")];
    expect(await judged()).toEqual({ ci: "success", ciLabel: "unit", ciPassed: false });

    const skipped = run("CI passed", "skipped");
    for (const [runs, status] of [
      [[skipped, run("macOS", "cancelled")], posted()],
      [[skipped, run("e2e", null)], posted()],
      [[skipped], posted(["coverage", "failure"])],
    ] as const) {
      commit = { runs: [...runs], status };
      expect(await judged()).toEqual({ ci: "success", ciLabel: "CI passed", ciPassed: false });
    }
    commit = { runs: [skipped, run("macOS", "cancelled")], status: posted(["coverage", "failure"], ["licence", "success"]) };
    expect(await judged()).toEqual({ ci: "success", ciLabel: "licence", ciPassed: false });
    commit.status = posted();

    commit.runs = [run("CI passed", "skipped"), run("unit", "skipped")];
    expect(await judged()).toEqual({ ci: "success", ciLabel: null, ciPassed: false });

    commit.runs = [run("CI passed", "skipped"), run("unit", "success")];
    rules.main = [ruleset({ context: "CI passed" }, { context: "unit" })];
    expect(await judged()).toEqual(passed("unit"));
  });

  it("does not match a name by its case or its beginning", async () => {
    commit.runs = [run("ci passed", "success"), run("CI passed (2)", "success")];
    expect(await judged()).toEqual(notReported("CI passed"));
  });
});

describe("a required check tied to one app", () => {
  beforeEach(() => {
    rules.main = [ruleset({ context: "CI passed", integration_id: ACTIONS })];
  });

  it("is not met by another app's run of that name", async () => {
    commit.runs = [run("CI passed", "success", { app: { id: 7 } })];
    expect(await judged()).toEqual(notReported("CI passed"));

    commit.runs = [run("CI passed", "success", { app: null })];
    expect(await judged()).toEqual(notReported("CI passed"));

    commit.runs = [run("CI passed", "failure", { app: { id: 7 } }), run("CI passed", "success")];
    expect(await judged()).toEqual(passed("CI passed"));
  });

  it("leaves every check to decide when only a status carries the name, since a status names no app", async () => {
    commit = { runs: [run("macOS", "cancelled")], status: posted(["CI passed", "success"]) };
    expect(await judged()).toEqual(failed("macOS"));

    commit = { runs: [run("macOS", "success")], status: posted(["CI passed", "pending"]) };
    expect(await judged()).toEqual(running("CI passed"));
  });
});

describe("evidence that was read in part", () => {
  beforeEach(() => {
    rules.main = [ruleset({ context: "CI passed" })];
  });

  it("is unknown, not failed, when what was read failed only where nothing is required", async () => {
    commit.runs = [run("macOS", "cancelled"), run("CI passed", "success")];
    refused = { match: "commits/sha1/status", status: 500 };
    expect(await judged()).toEqual(unknown);
  });

  it("still fails on a required failure it did read", async () => {
    commit.runs = [run("CI passed", "failure")];
    refused = { match: "commits/sha1/status", status: 500 };
    expect(await judged()).toEqual(failed("CI passed"));
  });

  it("asks for a hundred statuses, and past that counts every check as well as the required ones", async () => {
    const more = { ...posted(["a", "success"]), total_count: 101 };
    commit = { runs: [run("CI passed", "success"), run("macOS", "cancelled")], status: more };
    expect(await judged()).toEqual(failed("macOS"));
    expect(queries["commits/sha1/status"]).toBe("?per_page=100");

    commit = { runs: [run("unit", "success")], status: more };
    expect(await judged()).toEqual(notReported("CI passed"));

    commit = { runs: [run("CI passed", "success")], status: more };
    expect(await judged()).toEqual(passed("CI passed"));

    commit = { runs: [run("CI passed", "success")], status: { ...more, state: "failure" } };
    expect(await judged()).toMatchObject({ ci: "failure", ciPassed: false });
  });
});

describe("a list of required checks that was read only in part", () => {
  const gate = ruleset({ context: "CI passed" });
  const inPart: [string, () => void][] = [
    ["the branch is refused, as it is without Contents access", () => void (refused = { match: "branches/", status: 403 })],
    ["the branch is gone", () => void (refused = { match: "branches/", status: 404 })],
    ["a protected branch does not say what it requires", () => void (branches.main = { protected: true })],
    ["a protected branch says it in a shape nobody knows", () => void (branches.main = { protected: true, protection: { required_status_checks: { contexts: "all" } } })],
    ["another required check has no name", () => void (rules.main = [ruleset({ context: "CI passed" }, {} as never)])],
    ["there is a full page of rules", () => void (rules.main = [gate, ...Array(99).fill({ type: "deletion" })])],
    ...["workflows", "code_scanning", "code_quality", "code_coverage", "required_deployments", "license_compliance_scanning", "not_invented_yet"].map(
      (type): [string, () => void] => [`a ruleset also has ${type}`, () => void (rules.main = [gate, { type }])]
    ),
    ["the rulesets are refused and classic protection names it", () => {
      refused = { match: "rules/", status: 403 };
      branches.main = classic(["CI passed"]);
    }],
  ];

  it.each(inPart)("needs the known ones and every other check to pass when %s", async (_why, arrange) => {
    rules.main = [gate];
    arrange();

    commit.runs = [run("unit", "success")];
    expect(await without()).toEqual(passed("unit"));
    expect(await judged()).toEqual(notReported("CI passed"));

    commit.runs = [run("unit", "success"), run("CI passed", null)];
    expect(await judged()).toEqual(running("CI passed"));

    commit.runs = [run("macOS", "cancelled"), run("CI passed", "success")];
    expect(await judged()).toEqual(failed("macOS"));

    commit.runs = [run("macOS", "cancelled")];
    expect(await judged()).toEqual(failed("macOS"));

    commit.runs = [run("macOS", "cancelled"), run("CI passed", "failure")];
    expect(await judged()).toEqual(failed("CI passed"));

    commit.runs = [run("unit", "success"), run("CI passed", "success")];
    expect(await judged()).toMatchObject({ ci: "success", ciPassed: true });

    commit.runs = [run("unit", "success"), run("CI passed", "skipped")];
    expect(await judged()).toMatchObject({ ci: "success", ciPassed: false });
  });
});

describe("when nothing is known to be required", () => {
  const commits: { runs: unknown[]; status: unknown }[] = [
    { runs: [run("macOS", "cancelled"), run("CI passed", "success")], status: posted() },
    { runs: [run("unit", "success")], status: posted() },
    { runs: [run("unit", null)], status: posted(["coverage", "success"]) },
    { runs: [run("unit", "skipped")], status: posted() },
    { runs: [], status: posted() },
  ];
  const everyCheckCounts = async () => {
    for (const each of commits) {
      commit = each;
      expect(await judged()).toEqual(await without());
    }
  };

  it("counts every check when nothing is required", async () => {
    rules.main = [{ type: "pull_request", parameters: {} }, { type: "deletion" }, { type: "non_fast_forward" }];
    await everyCheckCounts();
    expect(asked).toContain("branches/main");
  });

  it.each([403, 404])("counts every check when the rulesets answer %i", async (status) => {
    rules.main = [ruleset({ context: "CI passed" })];
    refused = { match: "rules/", status };
    await everyCheckCounts();
  });

  it("counts every check when the rulesets are not a list", async () => {
    rules.main = { message: "moved" };
    await everyCheckCounts();
  });

  it("counts every check for a pull request with no base branch, and asks nothing about it", async () => {
    commit = commits[0];
    expect(await judged({ baseBranch: null })).toEqual(await without());
    expect(asked.filter((path) => !path.startsWith("commits/"))).toEqual([]);
  });
});

describe("when GitHub gives no answer this time about what is required", () => {
  it.each([
    ["an error", { status: 502 }],
    ["the hourly limit", { status: 403, headers: { "x-ratelimit-remaining": "0" } }],
    ["a limit with a time to wait", { status: 429, headers: { "retry-after": "60" } }],
    ["a limit only its message names", { status: 403, body: "You have exceeded a secondary rate limit." }],
  ])("is unknown and not read, whatever the checks say, on %s", async (_why, refusal) => {
    rules.main = [ruleset({ context: "CI passed" })];
    for (const match of ["rules/", "branches/"]) {
      for (const conclusion of ["success", "failure"]) {
        commit.runs = [run("CI passed", conclusion)];
        refused = { match, ...refusal };
        const [answer] = await withChecks([pr()], "o", "r", "t");
        expect(answer).toMatchObject({ ...unknown, ciReadAt: null, requirementsUnread: true, missingAccess: [] });
      }
    }
  });

  it("still says what the token may not read", async () => {
    vi.mocked(fetch).mockImplementation(async (address) => new Response("no", { status: String(address).includes("/commits/") ? 403 : 502 }));
    const [answer] = await withChecks([pr()], "o", "r", "t");
    expect(answer).toMatchObject({ ci: "unknown", ciReadAt: null, missingAccess: ["checks", "statuses"] });
  });
});

describe("what a base branch requires", () => {
  let clock = 0;
  const required = (branch = "main"): Promise<RequiredChecks | null> => requiredChecksOf("o", "r", "t")(branch);

  it("is read from its rulesets and its classic protection together", async () => {
    rules.main = [ruleset({ context: "CI passed", integration_id: ACTIONS }, { context: "licence" })];
    branches.main = classic(["build", "lint", "old"], [
      { context: "build", app_id: ACTIONS },
      { context: "lint", app_id: -1 },
    ]);

    expect(await required()).toEqual({
      checks: [
        { name: "CI passed", appId: ACTIONS },
        { name: "licence", appId: null },
        { name: "build", appId: ACTIONS },
        { name: "lint", appId: null },
        { name: "old", appId: null },
      ],
      partial: false,
    });
    expect(queries["rules/branches/main"]).toBe("?per_page=100");
  });

  it.each([
    "creation", "update", "deletion", "required_linear_history", "merge_queue", "required_signatures", "pull_request",
    "non_fast_forward", "commit_message_pattern", "commit_author_email_pattern", "committer_email_pattern",
    "branch_name_pattern", "tag_name_pattern", "file_path_restriction", "max_file_path_length",
    "file_extension_restriction", "max_file_size", "copilot_code_review", "repository_create", "repository_delete",
    "repository_transfer", "repository_visibility",
  ])("is the whole list beside a %s rule, which is about no check", async (type) => {
    rules.main = [{ type }, ruleset({ context: "CI passed" })];
    expect(await required()).toEqual({ checks: [{ name: "CI passed", appId: null }], partial: false });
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
    const read = requiredChecksReader(ask, () => false);

    expect(await Promise.all([read("main"), read("main")])).toEqual([null, null]);
    expect(await read("main")).toBeNull();
    expect(ask).toHaveBeenCalledTimes(1);
  });

  describe("for a caller that takes a recent list", () => {
    const recently = (repo = "r", token = "recent", branch = "main") => requiredChecksOf("o", repo, token, { tokenId: `id of ${token}`, accept: true })(branch);
    const gate = { checks: [{ name: "gate", appId: null }], partial: false };
    beforeEach(() => void vi.useFakeTimers({ now: new Date("2027-01-02T10:00:00Z").getTime() + clock++ * 10 * RECENT_LIST_MS }));
    afterEach(() => void vi.useRealTimers());

    it("is asked about again only when the list is five minutes old", async () => {
      rules.main = [ruleset({ context: "gate" })];
      expect(await recently()).toEqual(gate);
      vi.advanceTimersByTime(RECENT_LIST_MS - 1);
      expect(await recently()).toEqual(gate);
      expect(asked).toHaveLength(2);

      rules.main = [];
      vi.advanceTimersByTime(1);
      expect(await recently()).toEqual({ checks: [], partial: false });
      expect(asked).toHaveLength(4);
    });

    it("is never answered from another branch, repository or token", async () => {
      await recently();
      await recently("r", "recent", "next");
      await recently("r", "another");
      await recently("other");
      expect(asked).toHaveLength(8);
    });

    it("removes a list once it is too old to be taken", async () => {
      const readAt = Date.now();
      await recently();
      vi.setSystemTime(readAt + RECENT_LIST_MS);
      await recently("r", "recent", "next");
      // Back to when the first list would still be taken, had it been left there
      vi.setSystemTime(readAt);
      await recently();
      expect(asked.filter((path) => path === "branches/main")).toHaveLength(2);
    });

    it("keeps an answer GitHub will go on giving, and not a moment without one", async () => {
      refused = { match: "rules/", status: 502 };
      expect(await recently()).toBeNull();
      refused = { match: "rules/", status: 403 };
      expect(await recently()).toEqual({ checks: [], partial: true });
      refused = null;
      expect(await recently()).toEqual({ checks: [], partial: true });
      expect(asked).toEqual(["rules/branches/main", "rules/branches/main", "branches/main"]);
    });
  });
});

// The shapes are GitHub's own answers for a commit one workflow ran on three times, cut to what differs
describe("a commit one workflow ran on more than once", () => {
  const CI = 7958226;
  const OTHER = 3911051;
  let suites = 143245861786;
  let old: number;
  let middle: number;
  let newest: number;

  const at = (suite: number, seconds: number) => new Date(Date.UTC(2026, 11, 31, 11, 57 + (suite - old), seconds)).toISOString();
  const job = (suite: number, name: string, conclusion: string | null) => ({
    id: suite + 28278479916,
    name,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    started_at: at(suite, 1),
    completed_at: conclusion === null ? null : at(suite, 30),
    html_url: `https://github.com/o/r/actions/runs/${suite}/job/${name.length}`,
    check_suite: { id: suite },
    app: { id: ACTIONS, slug: "github-actions" },
  });
  const workflowRun = (suite: number, workflow: number, event = "pull_request") => ({
    id: suite - 90285481507,
    check_suite_id: suite,
    workflow_id: workflow,
    event,
    head_sha: "sha1",
    run_attempt: 1,
  });
  const lookups = () => asked.filter((path) => path === "actions/runs").length;

  beforeEach(() => {
    [old, middle, newest] = [++suites, ++suites, ++suites];
    rules.main = [ruleset({ context: "gate" })];
    workflowRuns = [newest, middle, old].map((suite) => workflowRun(suite, CI));
  });

  it.each(["cancelled", "failure", "timed_out"])("passes when it ended %s first and passed in the newest", async (first) => {
    commit.runs = [job(newest, "gate", "success"), job(middle, "gate", first), job(old, "gate", first)];
    const [fetched] = await withChecks([pr()], "o", "r", "t");
    expect(fetched).toMatchObject({ ...passed("gate"), ciReadAt: expect.any(Date) });
    expect(queries["actions/runs"]).toBe("?head_sha=sha1&per_page=100");
  });

  it.each(["cancelled", "failure"])("does not pass when it passed first and ended %s in the newest", async (last) => {
    commit.runs = [job(newest, "gate", last), job(old, "gate", "success")];
    expect(await judged()).toEqual(failed("gate"));
    expect(lookups()).toBe(0);
  });

  it.each(["success", "failure", "cancelled"])("is running while the newest is, although the one before ended %s", async (before) => {
    commit.runs = [job(newest, "gate", null), job(old, "gate", before)];
    expect(await judged()).toEqual(running("gate"));
  });

  it.each(["success", "failure", "cancelled"])(
    "is running while the newest has not come to it yet, although the one before ended %s",
    async (before) => {
      commit.runs = [job(newest, "unit", null), job(old, "unit", "success"), job(old, "gate", before)];
      const [fetched] = await withChecks([pr()], "o", "r", "t");
      expect(fetched).toMatchObject({ ...running("gate"), ciUrl: null });
      expect(fetched.ciNotReported).toBeUndefined();
    }
  );

  it("needs both of two workflows that each have a job of the name, whichever ran last", async () => {
    workflowRuns = [workflowRun(newest, OTHER), workflowRun(old, CI)];
    commit.runs = [job(newest, "gate", "success"), job(old, "gate", "cancelled")];
    expect(await judged()).toEqual(failed("gate"));

    commit.runs = [job(newest, "gate", "success"), job(old, "gate", null)];
    expect(await judged()).toEqual(running("gate"));
  });

  it("takes the newest of each of two workflows", async () => {
    workflowRuns = [workflowRun(newest, CI), workflowRun(middle, OTHER), workflowRun(old, CI)];
    commit.runs = [job(newest, "gate", "success"), job(middle, "gate", "success"), job(old, "gate", "failure")];
    expect(await judged()).toEqual(passed("gate"));

    commit.runs = [job(newest, "gate", "success"), job(middle, "gate", "failure"), job(old, "gate", "failure")];
    expect(await judged()).toEqual(failed("gate"));
  });

  it("does not let a run started by another event speak for the one before", async () => {
    workflowRuns = [workflowRun(newest, CI, "push"), workflowRun(old, CI)];
    commit.runs = [job(newest, "gate", "success"), job(old, "gate", "failure")];
    expect(await judged()).toEqual(failed("gate"));
  });

  it("lets the whole older run go where every check has to pass", async () => {
    rules.main = [ruleset({ context: "gate" }), { type: "workflows" }];
    commit.runs = [job(newest, "unit", "success"), job(newest, "gate", "success"), job(old, "unit", "cancelled"), job(old, "gate", "cancelled")];
    expect(await judged()).toMatchObject({ ci: "success", ciPassed: true });
  });

  it.each([
    ["was refused", () => void (refused = { match: "actions/runs", status: 403 })],
    ["was out of requests", () => void (refused = { match: "actions/runs", status: 403, headers: { "x-ratelimit-remaining": "0" } })],
    ["did not name the older run", () => void workflowRuns.pop()],
    ["made no sense", () => void (workflowRuns = [null, { check_suite_id: "x" }])],
  ])("keeps what it said before when the question which workflow ran %s", async (_name, arrange) => {
    arrange();
    commit.runs = [job(newest, "gate", "success"), job(old, "gate", "cancelled")];
    expect(await judged()).toEqual(failed("gate"));
    expect(lookups()).toBe(1);

    refused = null;
  });

  it("asks which workflow ran once, however many syncs follow", async () => {
    commit.runs = [job(newest, "gate", "success"), job(old, "gate", "cancelled")];
    for (let sync = 0; sync < 3; sync++) expect(await judged()).toEqual(passed("gate"));
    expect(lookups()).toBe(1);
  });

  it.each([
    ["the runs agree", () => [job(newest, "gate", "success"), job(old, "gate", "skipped")]],
    ["the newest failed too", () => [job(newest, "gate", "failure"), job(old, "gate", "cancelled")]],
    ["there is one run", () => [job(old, "gate", "failure"), job(old, "unit", "success")]],
    ["another workflow is still going", () => [job(newest, "nightly", null), job(old, "gate", "success"), job(old, "unit", "success")]],
    ["only a job nobody requires disagrees", () => [job(newest, "gate", "success"), job(newest, "unit", "success"), job(old, "unit", "cancelled")]],
  ])("asks nothing more when %s", async (_name, runs) => {
    commit.runs = runs();
    await judged();
    expect(lookups()).toBe(0);
  });

  it("asks nothing more, and says what it did, where nothing is required", async () => {
    rules = {};
    commit.runs = [job(newest, "gate", "success"), job(old, "gate", "cancelled")];
    expect(await judged()).toEqual(failed("gate"));
    expect(lookups()).toBe(0);
  });
});
