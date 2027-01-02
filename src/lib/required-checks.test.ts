import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CiVerdict, ciVerdict } from "./ci-verdict";
import { failedChecks, fetchChecks, type ParsedPR, requiredChecksOf, withChecks } from "./github";
import { MAX_KEPT_SUITES } from "./workflow-reruns";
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
      const path = pathname.replace(/^\/repos\/o\/[^/]+\//, "");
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
  headBranch: "cp-5/change",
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
  let repository = 0;

  const job = (suite: number, name: string, conclusion: string | null, over: Record<string, unknown> = {}) => ({
    id: suite + 28278479916,
    name,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    started_at: new Date(Date.UTC(2026, 11, 31, 11, suite % 50, 1)).toISOString(),
    completed_at: conclusion === null ? null : new Date(Date.UTC(2026, 11, 31, 11, suite % 50, 30)).toISOString(),
    html_url: `https://github.com/o/r/actions/runs/${suite}/job/${name.length}`,
    check_suite: { id: suite },
    app: { id: ACTIONS, slug: "github-actions" },
    ...over,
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
  const check = async (token = "t") => (await withChecks([pr()], "o", "r", token))[0];
  const verdict = async (token?: string) => ciVerdict(await check(token));

  beforeEach(() => {
    vi.stubEnv("GITHUB_API_BASE_URL", `https://ghe-${++repository}.test/api/v3`);
    vi.mocked(fetch).mockClear();
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((address, init) => answer(String(address).replace("/api/v3", ""), init));
    [old, middle, newest] = [++suites, ++suites, ++suites];
    rules.main = [ruleset({ context: "gate" })];
    workflowRuns = [newest, middle, old].map((suite) => workflowRun(suite, CI));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  type Said = "passed" | "failed" | "cancelled" | "skipped" | "going" | "notReached" | "without";
  /** What one run of the workflow says about `gate`, after a job nobody requires */
  const said = (suite: number, what: Said) => [
    job(suite, "unit", what === "notReached" ? null : "skipped"),
    ...({
      passed: () => [job(suite, "gate", "success")],
      failed: () => [job(suite, "gate", "failure")],
      cancelled: () => [job(suite, "gate", "cancelled")],
      skipped: () => [job(suite, "gate", "skipped")],
      going: () => [job(suite, "gate", null)],
      notReached: () => [],
      without: () => [],
    })[what](),
  ];

  /**
   * The rule, whole. The newest run of a workflow decides, as on GitHub. One that skipped the check lets
   * GitHub merge but says nothing about it, so the last run that did say something decides whether it passed;
   * a failure there is never a pass.
   */
  const BEFORE = ["passed", "failed", "cancelled", "skipped", "going", "notReached", "without"] as const;
  const TABLE: Record<Said, readonly CiVerdict[]> = {
    //            passed         failed         cancelled      skipped        going          notReached     without
    passed:     ["passed",      "passed",      "passed",      "passed",      "passed",      "passed",      "passed"],
    failed:     ["failed",      "failed",      "failed",      "failed",      "failed",      "failed",      "failed"],
    cancelled:  ["failed",      "failed",      "failed",      "failed",      "failed",      "failed",      "failed"],
    going:      ["running",     "running",     "running",     "running",     "running",     "running",     "running"],
    skipped:    ["passed",      "incomplete",  "incomplete",  "nothingRan",  "running",     "incomplete",  "nothingRan"],
    notReached: ["running",     "running",     "running",     "running",     "running",     "notReported", "notReported"],
    without:    ["notReported", "notReported", "notReported", "notReported", "notReported", "notReported", "notReported"],
  };
  /**
   * The same pairs where GitHub will not tell which workflow ran. What no answer could make a pass, or take
   * the pass from, is said at once. What an answer could change is "unread", and no rule passes on that.
   */
  const NOT_TOLD: Record<Said, readonly CiVerdict[]> = {
    //            passed         failed         cancelled      skipped        going          notReached     without
    passed:     ["passed",      "unread",      "unread",      "passed",      "unread",      "passed",      "passed"],
    failed:     ["failed",      "failed",      "failed",      "failed",      "failed",      "failed",      "failed"],
    cancelled:  ["failed",      "failed",      "failed",      "failed",      "failed",      "failed",      "failed"],
    going:      ["running",     "running",     "running",     "running",     "running",     "running",     "running"],
    skipped:    ["passed",      "unread",      "unread",      "nothingRan",  "running",     "incomplete",  "nothingRan"],
    notReached: ["unread",      "failed",      "failed",      "unread",      "running",     "notReported", "notReported"],
    without:    ["unread",      "failed",      "failed",      "unread",      "running",     "notReported", "notReported"],
  };
  const ROWS = (Object.keys(TABLE) as Said[]).flatMap((last) => BEFORE.map((before, i) => [last, before, TABLE[last][i], NOT_TOLD[last][i]] as const));

  describe.each([403, 502])("when GitHub will not tell which workflow ran (%s)", (status) => {
    it.each(ROWS)("newest %s, before it %s: %s, not told: %s", async (last, before, _told, expected) => {
      refused = { match: "actions/runs", status };
      commit.runs = [...said(newest, last), ...said(old, before)];
      expect(await verdict()).toBe(expected);
    });

    it.each(ROWS)("newest %s, before it %s, and another workflow last: %s, not told: %s", async (last, before, _told, expected) => {
      refused = { match: "actions/runs", status };
      commit.runs = [job(++suites, "lint", "success"), ...said(newest, last), ...said(old, before)];
      expect(await verdict()).toBe(expected === "nothingRan" ? "incomplete" : expected);
    });
  });

  it.each(ROWS)("newest %s, before it %s: %s", async (last, before, expected) => {
    commit.runs = [...said(newest, last), ...said(old, before)];
    expect(await verdict()).toBe(expected);
  });

  it.each(ROWS)("and with another required check that passed, newest %s, before it %s", async (last, before, alone) => {
    rules.main = [ruleset({ context: "gate" }, { context: "build" })];
    commit.runs = [...said(newest, last), job(newest, "build", "success"), ...said(old, before)];
    const nothingSpokeAgainst = last === "skipped" && ["skipped", "without", "notReached"].includes(before);
    expect(await verdict()).toBe(nothingSpokeAgainst ? "passed" : alone);
  });

  it.each([
    [["without", "passed", "failed"], "notReported"],
    [["notReached", "passed", "failed"], "running"],
    [["skipped", "passed", "cancelled"], "passed"],
    [["skipped", "failed", "passed"], "incomplete"],
    [["skipped", "skipped", "failed"], "incomplete"],
    [["skipped", "without", "failed"], "incomplete"],
    [["passed", "without", "failed"], "passed"],
    [["failed", "passed", "passed"], "failed"],
  ] as [[Said, Said, Said], CiVerdict][])("of three runs, newest first, %j: %s", async ([last, second, first], expected) => {
    commit.runs = [...said(newest, last), ...said(middle, second), ...said(old, first)];
    expect(await verdict()).toBe(expected);
  });

  it("names no failure a newer run replaced, and nothing at all while that is not known", async () => {
    const reports = async () => (await fetchChecks("o", "r", "sha1", "t", (await requiredChecksOf("o", "r", "t")("main"))!)).reports;
    commit.runs = [...said(newest, "passed"), ...said(old, "failed")];
    refused = { match: "actions/runs", status: 502 };
    expect(await reports()).toBeUndefined();
    refused = null;
    const { required, runs, status } = (await reports())!;
    expect(failedChecks(required, runs, status)).toEqual([]);
  });

  it("names the failure behind a run that only skipped its job", async () => {
    commit.runs = [...said(newest, "skipped"), ...said(old, "failed")];
    const { required, runs, status } = (await fetchChecks("o", "r", "sha1", "t", (await requiredChecksOf("o", "r", "t")("main"))!)).reports!;
    expect(failedChecks(required, runs, status)).toHaveLength(1);
  });

  it("names the check and no page while a newer run has not come to it", async () => {
    commit.runs = [...said(newest, "notReached"), ...said(old, "passed")];
    expect(await check()).toMatchObject({ ...running("gate"), ciUrl: null });

    commit.runs = [...said(newest, "without"), ...said(old, "passed")];
    expect(await check()).toMatchObject({ ...notReported("gate"), ciUrl: null });
  });

  it("needs both of two workflows that each have a job of the name, whichever ran last", async () => {
    workflowRuns = [workflowRun(newest, OTHER), workflowRun(old, CI)];
    for (const [first, expected] of [["cancelled", "failed"], ["failed", "failed"], ["going", "running"], ["passed", "passed"]] as const) {
      commit.runs = [...said(newest, "passed"), ...said(old, first)];
      expect(await verdict(), first).toBe(expected);
    }
    commit.runs = [...said(newest, "without"), ...said(old, "passed")];
    expect(await verdict()).toBe("passed");
  });

  it("takes the newest of each of two workflows", async () => {
    workflowRuns = [workflowRun(newest, CI), workflowRun(middle, OTHER), workflowRun(old, CI)];
    commit.runs = [...said(newest, "passed"), ...said(middle, "passed"), ...said(old, "failed")];
    expect(await verdict()).toBe("passed");

    commit.runs = [...said(newest, "passed"), ...said(middle, "failed"), ...said(old, "failed")];
    expect(await verdict()).toBe("failed");

    commit.runs = [...said(newest, "without"), ...said(middle, "passed"), ...said(old, "failed")];
    expect(await verdict()).toBe("notReported");
  });

  it("does not let a run started by another event speak for the one before", async () => {
    workflowRuns = [workflowRun(newest, CI, "push"), workflowRun(old, CI)];
    commit.runs = [...said(newest, "passed"), ...said(old, "failed")];
    expect(await verdict()).toBe("failed");
  });

  it("never lets a workflow replace what another app reported under the same name", async () => {
    const theirs = { app: { id: 18001, slug: "circleci-checks" } };
    commit.runs = [...said(newest, "passed"), job(old, "gate", "failure", theirs)];
    expect(await verdict()).toBe("failed");
    expect(lookups()).toBe(0);
  });

  it("lets the whole older run go where every check has to pass", async () => {
    rules.main = [ruleset({ context: "gate" }), { type: "workflows" }];
    commit.runs = [job(newest, "unit", "success"), ...said(newest, "passed"), job(old, "unit", "cancelled"), ...said(old, "cancelled")];
    expect(await verdict()).toBe("passed");
  });

  describe("when GitHub does not answer", () => {
    const rerun = () => (commit.runs = [...said(newest, "passed"), ...said(old, "cancelled")]);

    it("does not call the older failure the result when only the statuses were refused", async () => {
      rerun();
      refused = { match: "commits/sha1/status", status: 502 };
      expect(await verdict()).toBe("unread");
    });

    it.each([
      ["was refused", () => void (refused = { match: "actions/runs", status: 403 })],
      ["was out of requests", () => void (refused = { match: "actions/runs", status: 403, headers: { "x-ratelimit-remaining": "0" } })],
      ["failed", () => void (refused = { match: "actions/runs", status: 502 })],
      ["did not name the older run", () => void workflowRuns.pop()],
      ["made no sense", () => void (workflowRuns = [null, { check_suite_id: "x" }])],
    ])("says it was not read, so that what is stored stands, when the question which workflow ran %s", async (_name, arrange) => {
      arrange();
      rerun();
      expect(await verdict()).toBe("unread");

      commit.runs = [...said(newest, "without"), ...said(old, "passed")];
      expect(await verdict()).toBe("unread");
    });

    it("does not say a job nobody requires failed in a run that may have been replaced", async () => {
      rules.main = [ruleset({ context: "gate" }), { type: "workflows" }];
      refused = { match: "actions/runs", status: 502 };
      rerun();
      commit.runs.push(job(old, "e2e", "cancelled"));
      expect(await verdict()).toBe("unread");
    });

    it("still says what another required check failed on", async () => {
      rules.main = [ruleset({ context: "gate" }, { context: "build" })];
      refused = { match: "actions/runs", status: 502 };
      rerun();
      commit.runs.push(job(newest, "build", "failure"));
      expect(await check()).toMatchObject(failed("build"));
    });

    it("asks again at once when the answer did not come, or a run was not listed yet", async () => {
      rerun();
      refused = { match: "actions/runs", status: 502 };
      expect(await verdict()).toBe("unread");
      expect((await check()).ciReadAt).toBeNull();
      refused = null;
      const [late] = workflowRuns.splice(0, 1);
      const before = lookups();
      expect(await verdict()).toBe("unread");
      expect(lookups()).toBe(before + 1);
      workflowRuns.unshift(late);
      expect(await verdict()).toBe("passed");
    });

    it("waits an hour after a refusal, for that token and that repository only", async () => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T08:00:00Z") });
      rerun();
      refused = { match: "actions/runs", status: 403 };
      for (let sync = 0; sync < 3; sync++) expect(await verdict()).toBe("unread");
      expect(lookups()).toBe(1);

      refused = null;
      expect(await verdict()).toBe("unread");
      expect(lookups()).toBe(1);
      expect(ciVerdict((await withChecks([pr()], "o", "other", "t"))[0])).toBe("passed");
      vi.setSystemTime(new Date("2027-01-02T09:00:01Z"));
      expect(await verdict()).toBe("passed");
      expect(lookups()).toBe(3);
    });

    it("asks again when somebody asks for it, once for all the pull requests of that round", async () => {
      rerun();
      refused = { match: "actions/runs", status: 403 };
      await check();
      const refresh = async () => {
        await new Promise((resolve) => setTimeout(resolve, 2));
        return withChecks([pr()], "o", "r", "t", undefined, undefined, undefined, Date.now());
      };
      expect(ciVerdict((await refresh())[0])).toBe("unread");
      expect(lookups()).toBe(2);
      refused = null;
      expect(ciVerdict((await refresh())[0])).toBe("passed");
      expect(lookups()).toBe(3);

      const later = ++suites;
      workflowRuns.unshift(workflowRun(later, CI));
      commit.runs.unshift(...said(later, "passed"));
      expect(await verdict()).toBe("passed");
      expect(lookups()).toBe(4);
    });

    it("lets another token ask", async () => {
      rerun();
      refused = { match: "actions/runs", status: 404 };
      await check("one");
      refused = null;
      expect(await verdict("other")).toBe("passed");
    });
  });

  it.each([
    ["says the same where the newest names a job it splits", "unit (node 26)", "unit", "unread"],
    ["says the same where it calls another workflow", "unit / node", "unit", "unread"],
    ["and not of a workflow with other jobs", "unit tests", "unit", "passed"],
  ] as const)("does not know a newer run of the same workflow from its jobs alone: %s", async (_name, later, earlier, expected) => {
    refused = { match: "actions/runs", status: 502 };
    commit.runs = [job(newest, later, "success"), job(old, earlier, "success"), job(old, "gate", "success")];
    expect(await verdict()).toBe(expected);
  });

  it("does not know whether a run between two passes is a later one of the first", async () => {
    refused = { match: "actions/runs", status: 502 };
    commit.runs = [job(newest, "gate", "success"), job(middle, "unit", null), job(old, "unit", "success"), job(old, "gate", "success")];
    expect(await verdict()).toBe("unread");
  });

  it("says which required check is going though another is not known, but never that it passed", async () => {
    rules.main = [ruleset({ context: "gate" }, { context: "build" })];
    refused = { match: "actions/runs", status: 502 };
    commit.runs = [...said(newest, "passed"), job(newest, "build", null), ...said(old, "cancelled")];
    expect(await check()).toMatchObject({ ci: "unknown", ciPassed: false, workflowsUnread: "failed" });
  });

  it("needs to know only the suites from the check's first run on", async () => {
    const before = ++suites - 1000;
    workflowRuns = [workflowRun(newest, OTHER), workflowRun(old, CI)];
    commit.runs = [job(newest, "unit", "success"), ...said(old, "passed"), job(before, "unit", "success")];
    for (let sync = 0; sync < 2; sync++) expect(await verdict()).toBe("passed");
    expect(lookups()).toBe(1);
  });

  it("reads the next page for a suite the first did not name, and no further than it must", async () => {
    const page = (from: number) => Array.from({ length: 100 }, (_, i) => workflowRun(from + i, OTHER));
    const pages = [page(1), [workflowRun(newest, CI), workflowRun(old, CI), ...page(1000).slice(2)], page(2000)];
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((address, init) => {
      const { pathname, searchParams } = new URL(String(address));
      if (pathname.endsWith("/actions/runs")) workflowRuns = pages[Number(searchParams.get("page")) - 1];
      return answer(address, init);
    });
    commit.runs = [...said(newest, "passed"), ...said(old, "cancelled")];
    expect(await verdict()).toBe("passed");
    expect(lookups()).toBe(2);

    pages[1] = page(1000);
    commit.runs = [...said(++suites, "passed"), ...said(newest, "cancelled")];
    expect(await verdict()).toBe("unread");
    expect(lookups()).toBe(5);
  });

  it("lets a newer run that has no job yet speak, as one that waits for an approval, at every later sync", async () => {
    workflowRuns.unshift(workflowRun(suites + 10, CI), workflowRun(suites + 11, OTHER));
    commit.runs = [...said(newest, "passed"), ...said(old, "cancelled")];
    for (let sync = 0; sync < 2; sync++) expect(await verdict()).toBe("notReported");
    expect(lookups()).toBe(1);

    commit.runs.unshift(...said(suites + 10, "passed"));
    expect(await verdict()).toBe("passed");
    suites += 20;
  });

  it("asks which workflow ran once, however many syncs follow, and by commit", async () => {
    commit.runs = [...said(newest, "passed"), ...said(old, "cancelled")];
    for (let sync = 0; sync < 3; sync++) expect(await verdict()).toBe("passed");
    expect(lookups()).toBe(1);
    expect(queries["actions/runs"]).toBe("?head_sha=sha1&per_page=100&page=1");
  });

  it("does not take one repository's workflows for another's", async () => {
    commit.runs = [...said(newest, "passed"), ...said(old, "cancelled")];
    expect(await verdict()).toBe("passed");
    workflowRuns = [workflowRun(newest, OTHER), workflowRun(old, CI)];
    expect(ciVerdict((await withChecks([pr()], "o", "other", "t"))[0])).toBe("failed");
  });

  it("keeps no more than it may, and asks again about the oldest", async () => {
    commit.runs = [...said(newest, "passed"), ...said(old, "cancelled")];
    await check();
    const commits = 20;
    for (let one = 0; one < commits; one++) {
      const many = Array.from({ length: MAX_KEPT_SUITES / commits }, () => ++suites);
      const [first, second, ...rest] = many;
      commit.runs = [...said(second, "passed"), ...said(first, "cancelled"), ...rest.map((suite) => job(suite, "unit", "success"))];
      workflowRuns.splice(0, Infinity, ...many.map((suite) => workflowRun(suite, OTHER)));
      await check();
    }
    expect(lookups()).toBe(1 + commits);

    workflowRuns.splice(0, Infinity, ...[newest, old].map((suite) => workflowRun(suite, OTHER)));
    commit.runs = [...said(newest, "passed"), ...said(old, "cancelled")];
    expect(await verdict()).toBe("passed");
    expect(lookups()).toBe(2 + commits);
  });

  it.each([
    ["every run was accepted", () => [...said(newest, "passed"), ...said(old, "skipped")]],
    ["the newest failed too", () => [...said(newest, "failed"), ...said(old, "cancelled")]],
    ["there is one run", () => [...said(old, "failed"), job(old, "unit", "success")]],
    ["nothing ran after it", () => [...said(newest, "passed"), job(newest, "unit", "success"), job(old, "unit", "cancelled")]],
  ])("asks nothing more when %s", async (_name, runs) => {
    commit.runs = runs();
    await check();
    expect(lookups()).toBe(0);
  });

  it("asks nothing more, and says what it did, where nothing is required", async () => {
    rules = {};
    commit.runs = [...said(newest, "passed"), ...said(old, "cancelled")];
    expect(await verdict()).toBe("failed");
    expect(lookups()).toBe(0);
  });
});

describe("which checks stand in the way of a failed commit (BP-1274)", () => {
  const page = (id: number) => `https://github.com/o/r/actions/runs/7/job/${id}`;
  const failedOf = ({ reports }: Awaited<ReturnType<typeof fetchChecks>>) => reports && failedChecks(reports.required, reports.runs, reports.status);
  const withFailed = async () => failedOf(await fetchChecks("o", "r", "sha1", "t", (await requiredChecksOf("o", "r", "t")("main"))!))!;

  it("marks the required ones that failed, and not the same name of another app", async () => {
    rules.main = [ruleset({ context: "CI passed" }, { context: "lint", integration_id: ACTIONS })];
    commit.runs = [run("macOS", "failure"), run("CI passed", "failure"), run("lint", "success"), run("lint", "failure", { app: { id: 9 } })];
    expect((await withFailed()).map(({ name, blocks }) => [name, blocks])).toEqual([["macOS", false], ["CI passed", true], ["lint", false]]);
  });

  it("names every one that failed where none is required, posted statuses with them, each with its job where a log is kept", async () => {
    commit = {
      runs: [
        run("test", "failure", { id: 2, html_url: page(2), app: { id: ACTIONS, slug: "github-actions" } }),
        run("Jest Tests", "failure", { id: 5, html_url: "https://github.com/o/r/runs/5", app: { id: ACTIONS, slug: "github-actions" } }),
        run("deploy", "timed_out", { id: 3, html_url: "https://github.com/o/r/runs/3", app: { id: 9, slug: "railway" } }),
        run("slow", "cancelled"),
        run("unit", "success"),
      ],
      status: posted(["coverage", "error"], ["size", "success"]),
    };
    expect(await withFailed()).toEqual([
      { name: "test", url: page(2), job: 2, blocks: true, cancelled: false },
      { name: "Jest Tests", url: "https://github.com/o/r/runs/5", job: null, blocks: true, cancelled: false },
      { name: "deploy", url: "https://github.com/o/r/runs/3", job: null, blocks: true, cancelled: false },
      { name: "slow", url: null, job: null, blocks: true, cancelled: true },
      { name: "coverage", url: null, job: null, blocks: true, cancelled: false },
    ]);
  });

  it("marks every one that failed where the list of required ones may be short", async () => {
    commit.runs = [run("macOS", "failure"), run("CI passed", "failure")];
    const checks = [{ name: "CI passed", appId: null }];
    const blocking = async (partial: boolean) => failedOf(await fetchChecks("o", "r", "sha1", "t", { checks, partial }))!.map(({ name, blocks }) => [name, blocks]);
    expect(await blocking(true)).toEqual([["macOS", true], ["CI passed", true]]);
    expect(await blocking(false)).toEqual([["macOS", false], ["CI passed", true]]);
  });

  it.each(["check-runs", "status"])("has nothing to name them from where GitHub refused the %s", async (half) => {
    commit.runs = [run("macOS", "failure")];
    refused = { match: `commits/sha1/${half}`, status: 403 };
    expect(failedOf(await fetchChecks("o", "r", "sha1", "t", { checks: [], partial: false }))).toBeUndefined();
  });
});
