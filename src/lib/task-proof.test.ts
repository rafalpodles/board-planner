import { Types } from "mongoose";
import { beforeEach, describe, expect, it } from "vitest";
import { pullRequestLook, pullRequestStatusText } from "@/components/tasks/PullRequestBadge";
import { judgeRules } from "./column-rules";
import { reduceRequired } from "./github";
import { MAX_RUNS_READ, taskProofs } from "./task-proof";

const REPO = "https://github.com/acme/board";
const HEAD = "a".repeat(40);
const OLDER = "b".repeat(40);
const TASK = String(new Types.ObjectId());
const OTHER_TASK = String(new Types.ObjectId());
const MINE = String(new Types.ObjectId());
const THEIRS = String(new Types.ObjectId());
const GONE = String(new Types.ObjectId());

const passed = { name: "build", result: "passed" as const };
const refused = { name: "review", result: "refused" as const };

let runs: Record<string, unknown>[];
let project: Record<string, unknown> | null;
let asked: { model: string; filter: unknown; fields: string }[];

const at = (minute: number) => new Date(Date.UTC(2027, 0, 2, 10, minute));
const run = (minute: number, over: Record<string, unknown> = {}) => ({
  _id: new Types.ObjectId(),
  task: TASK,
  worker: MINE,
  outcome: "delivered",
  refusedBy: "",
  detail: "",
  startedAt: at(minute - 1),
  finishedAt: at(minute),
  ...over,
});
const on = (number: number, commit: string, checks?: unknown[]) => ({ url: `${REPO}/pull/${number}`, commit, ...(checks ? { checks } : {}) });
const link = (number: number, over: Record<string, unknown> = {}) =>
  ({
    provider: "github",
    url: `${REPO}/pull/${number}`,
    state: "open",
    updatedAt: at(40),
    ci: "success",
    ciPassed: true,
    ciReadAt: at(40),
    headSha: HEAD,
    baseBranch: "main",
    headRepository: "Acme/Board",
    ...over,
  }) as never;

function query(model: string, filter: unknown, rows: (order: Record<string, number>) => unknown) {
  let order = {};
  let most = Infinity;
  const call = { model, filter, fields: "" };
  asked.push(call);
  const chain = {
    select: (fields: string) => ((call.fields = fields), chain),
    sort: (spec: Record<string, number>) => ((order = spec), chain),
    limit: (n: number) => ((most = n), chain),
    populate: () => chain,
    lean: async () => {
      const found = rows(order);
      return Array.isArray(found) ? found.slice(0, most) : found;
    },
  };
  return chain;
}

const db = {
  AgentRun: {
    find: (filter: { task?: unknown; _id?: { $in: unknown[] } }) =>
      query("AgentRun", filter, ({ finishedAt = 0 }) =>
        runs
          .filter((r) => (filter._id ? filter._id.$in.map(String).includes(String(r._id)) : String(r.task) === String(filter.task)))
          // As the select without it does
          .map(({ detail, ...r }) => (filter._id ? { ...r, detail } : r) as Record<string, unknown>)
          .sort((a, b) => finishedAt * ((a.finishedAt as Date).getTime() - (b.finishedAt as Date).getTime()))
      ),
  },
  Worker: {
    find: (filter: { _id: { $in: string[] } }) =>
      query("Worker", filter, () =>
        [
          { _id: MINE, name: "laptop", owner: { username: "ann" } },
          { _id: THEIRS, name: "build-mini", owner: null },
        ].filter((w) => filter._id.$in.includes(w._id))
      ),
  },
  Project: { findById: (id: string) => query("Project", id, () => project) },
} as never;

const proofOf = async (linkedPRs: never[]) => (await taskProofs(db, "p1", [{ _id: TASK, linkedPRs }])).get(TASK);
const first = async (linkedPRs: never[]) => (await proofOf(linkedPRs))!.pullRequests[0];

beforeEach(() => {
  runs = [];
  asked = [];
  project = { _id: "p1", repositoryUrl: REPO };
});

describe("the verdict", () => {
  it.each([
    ["success", "proven"],
    ["running", "waiting"],
    ["failure", "notProven"],
    ["none", "notProven"],
    ["unknown", "notProven"],
  ])("with CI %s is %s", async (ci, verdict) => {
    expect(await first([link(1, { ci })])).toMatchObject({ url: `${REPO}/pull/1`, state: "open", commit: HEAD, verdict, ci, reports: [] });
  });

  it("is never proven by a report alone, whoever sent it", async () => {
    runs = [run(1, { pullRequests: [on(1, HEAD, [passed])] })];
    expect((await first([link(1, { ci: "none" })])).verdict).toBe("notProven");
  });

  it("falls to a refusal of the current commit, even one behind a later pass from another machine", async () => {
    runs = [
      run(1, { pullRequests: [on(1, HEAD, [passed, refused])] }),
      run(9, { worker: THEIRS, pullRequests: [on(1, HEAD, [passed])] }),
    ];
    const proof = await first([link(1)]);
    expect(proof.verdict).toBe("notProven");
    expect(proof.reports.map(({ machine, owner, checks }) => ({ machine, owner, checks }))).toEqual([
      { machine: "laptop", owner: "ann", checks: [passed, refused] },
      { machine: "build-mini", owner: null, checks: [passed] },
    ]);
  });

  it("stands when what was refused is an older commit, which is listed after the current one", async () => {
    runs = [
      run(9, { pullRequests: [on(1, OLDER, [refused])] }),
      run(1, { pullRequests: [on(1, HEAD.toUpperCase(), [passed])] }),
    ];
    const proof = await first([link(1)]);
    expect(proof.verdict).toBe("proven");
    expect(proof.reports.map(({ standing }) => standing)).toEqual(["current", "outOfDate"]);
  });

  it("is none for a pull request closed without merging, and the same rule for a merged one", async () => {
    expect((await first([link(1, { state: "closed" })])).verdict).toBeNull();
    expect((await first([link(1, { state: "merged" })])).verdict).toBe("proven");
  });

  it.each([
    ["nothing ran in it", { ciPassed: false, ciLabel: null }, "nothingRan"],
    ["one that ran did not end in a pass", { ciPassed: false, ciLabel: "e2e" }, "ciIncomplete"],
    ["it was stored before a pass was told apart", { ciPassed: undefined, ciReadAt: undefined, ciLabel: null }, "passNotRecorded"],
    ["the same, with the check it named", { ciPassed: false, ciReadAt: null, ciLabel: "e2e" }, "passNotRecorded"],
  ])("is not proven by a green CI when %s", async (_when, over, objection) => {
    expect(await first([link(1, over)])).toMatchObject({ ci: "success", verdict: "notProven", against: [objection] });
  });

  it("tells no CI result from CI that was not read", async () => {
    expect((await first([link(1, { ci: "none", ciPassed: false })])).ci).toBe("none");
    expect((await first([link(1, { ci: "none", ciPassed: false, ciReadAt: null })])).ci).toBe("unknown");
    expect((await first([link(1, { ci: undefined, ciPassed: undefined, ciReadAt: undefined })])).ci).toBe("unknown");
  });

  it("is never proven for a fork, or for a repository that is gone", async () => {
    expect(await first([link(1)])).toMatchObject({ verdict: "proven", against: [], headRepository: "Acme/Board", baseBranch: "main" });
    expect(await first([link(1, { headRepository: "mallory/board" })])).toMatchObject({
      verdict: "notProven",
      against: ["fork"],
      headRepository: "mallory/board",
    });
    expect(await first([link(1, { headRepository: null })])).toMatchObject({ verdict: "notProven", against: ["headRepositoryGone"] });
    expect((await first([link(1, { headRepository: null, ciReadAt: null })])).against).toEqual([]);
    expect((await first([link(1, { headRepository: "mallory/board", provider: "gitlab" })])).against).toEqual([]);
    expect(await first([link(1, { headRepository: "mallory/board", ci: "running", ciPassed: false })])).toMatchObject({ verdict: "notProven" });
  });

  it("takes no CI from GitLab, nor for a commit it does not know", async () => {
    expect(await first([link(1, { provider: "gitlab", headSha: HEAD })])).toMatchObject({ ci: null, verdict: "notProven" });
    expect(await first([link(1, { headSha: null })])).toMatchObject({ ci: null, commit: null, verdict: "notProven" });
  });
});

describe("where the base branch requires a check", () => {
  const ran = (name: string, conclusion: string) => ({ name, status: "completed", conclusion, html_url: `https://ci.test/${name}` }) as never;
  const required = { checks: [{ name: "gate", appId: null }], partial: false };

  it.each([
    ["passed and another failed", [ran("macOS", "failure"), ran("gate", "success")], { verdict: "proven", against: [], ci: "success" }],
    ["failed and another passed", [ran("macOS", "success"), ran("gate", "failure")], { verdict: "notProven", failedCheck: "gate", ciUrl: "https://ci.test/gate" }],
    ["has not reported and another passed", [ran("macOS", "success")], { verdict: "waiting", waitingFor: "gate", ciUrl: null }],
    ["was skipped and another passed", [ran("macOS", "success"), ran("gate", "skipped")], { verdict: "notProven", against: ["ciIncomplete"] }],
    ["and everything else was skipped", [ran("macOS", "skipped"), ran("gate", "skipped")], { verdict: "notProven", against: ["nothingRan"] }],
  ])("that one decides: it %s", async (_which, checks, expected) => {
    expect(await first([link(1, { ...reduceRequired(required, checks, null) })])).toMatchObject(expected);
  });

  const shipped = {
    repositoryUrl: REPO,
    columns: [{ id: "shipped", label: "Shipped", color: "#111111", role: "done", order: 0 }],
    columnRules: [{ column: "shipped", rule: "ci", categories: ["Bug"] }],
  } as never;

  it.each([
    ["passed", [ran("gate", "success")], ["success", "gate passed"], "proven", undefined],
    ["failed", [ran("gate", "failure"), ran("macOS", "success")], ["failure", "gate failed"], "notProven", "ci_failed"],
    ["has not reported", [ran("macOS", "success")], ["running", "not reported: gate"], "waiting", "ci_not_reported"],
    ["was skipped with all others", [ran("gate", "skipped"), ran("macOS", "neutral")], ["notPassed", "nothing ran in CI"], "notProven", "ci_not_passed"],
    ["was skipped and another passed", [ran("gate", "skipped"), ran("macOS", "success")], ["notPassed", "no full pass from CI"], "notProven", "ci_not_passed"],
    ["was skipped and another was cancelled", [ran("gate", "skipped"), ran("macOS", "cancelled")], ["notPassed", "no full pass from CI"], "notProven", "ci_not_passed"],
  ])("the badge, the proof and a column's rule say the same when it %s", async (_which, checks, badge, verdict, reason) => {
    const said = link(1, { ...reduceRequired(required, checks, null), number: 1 });
    expect([pullRequestLook(said), pullRequestStatusText(said)]).toEqual(badge);
    expect((await first([said])).verdict).toBe(verdict);
    expect(judgeRules(shipped, "shipped", { category: "Bug", linkedPRs: [said] }).missing[0]?.reason).toBe(reason);
  });

  it.each(["open", "merged"] as const)("they say the same of an %s one whose pass a newer run may have replaced", async (state) => {
    const said = link(1, { ...reduceRequired(required, [ran("gate", "success")], null), number: 1, state, ciDoubted: true });
    expect(pullRequestStatusText(said)).toBe(state === "open" ? "checks not read" : "merged");
    expect(await first([said])).toMatchObject({ ci: "unknown", ciUrl: null, verdict: "notProven" });
    expect(judgeRules(shipped, "shipped", { category: "Bug", linkedPRs: [said] }).missing[0]?.reason).toBe("unread");
  });
});

describe("a commit the board has not seen", () => {
  const pushed = (minute: number, over = {}) => run(minute, { pullRequests: [on(1, OLDER, [passed])], ...over });

  it("keeps the older one from reading proven, and is not out of date itself", async () => {
    runs = [pushed(41, { pullRequests: [on(1, OLDER, [refused])] }), run(9, { pullRequests: [on(1, HEAD, [passed])] })];
    const proof = await first([link(1)]);
    expect(proof).toMatchObject({ commit: HEAD, ci: "success", verdict: "notProven", against: ["newerCommit"] });
    expect(proof.reports.map(({ standing }) => standing)).toEqual(["current", "newer"]);
  });

  it("does so when its checks passed, and while CI is running", async () => {
    runs = [pushed(41)];
    expect((await first([link(1)])).verdict).toBe("notProven");
    expect((await first([link(1, { ci: "running", ciPassed: false })])).verdict).toBe("notProven");
  });

  it("is out of date once the pull request has changed since", async () => {
    runs = [pushed(41)];
    expect(await first([link(1, { updatedAt: at(41) })])).toMatchObject({ verdict: "proven", reports: [{ standing: "outOfDate" }] });
  });

  it("cannot be the head of a pull request already merged", async () => {
    runs = [pushed(41)];
    expect(await first([link(1, { state: "merged", mergedAt: at(40) })])).toMatchObject({ verdict: "proven", reports: [{ standing: "outOfDate" }] });
  });

  it("sorts behind the current one, before those with no commit and the older", async () => {
    runs = [
      run(44, { pullRequests: [on(1, "")] }),
      pushed(43),
      pushed(42, { pullRequests: [on(1, OLDER, [refused])] }),
      pushed(5),
      run(2, { pullRequests: [on(1, HEAD, [passed])] }),
    ];
    expect((await first([link(1)])).reports.map(({ standing, at: when }) => [standing, when])).toEqual([
      ["current", at(2).toISOString()],
      ["newer", at(42).toISOString()],
      ["newer", at(43).toISOString()],
      ["unknown", at(44).toISOString()],
      ["outOfDate", at(5).toISOString()],
    ]);
  });
});

describe("a refused run", () => {
  const refusedRun = (minute: number, over = {}) => run(minute, { outcome: "refused", refusedBy: "review", ...over });

  it("with no checks refuses the commit it names, and says what refused it", async () => {
    runs = [refusedRun(5, { pullRequests: [on(1, HEAD)] })];
    expect(await first([link(1)])).toMatchObject({ verdict: "notProven", against: ["runRefused"], reports: [{ refusedBy: "review" }] });
    runs = [refusedRun(5, { refusedBy: undefined, pullRequests: [on(1, HEAD)] })];
    expect((await first([link(1)])).reports[0].refusedBy).toBe("");
  });

  it("holds back the commit it names though every check listed there passed, or none is", async () => {
    runs = [refusedRun(5, { pullRequests: [on(1, HEAD, [passed]), on(2, OLDER, [refused])] })];
    const proof = (await proofOf([link(1), link(2, { headSha: OLDER })]))!;
    expect(proof.pullRequests.map(({ verdict, against }) => [verdict, against])).toEqual([
      ["notProven", ["runRefused"]],
      ["notProven", ["checkRefused"]],
    ]);
    expect(proof.pullRequests[0].reports[0].refusedBy).toBe("review");
    expect(proof.pullRequests[1].reports[0]).not.toHaveProperty("refusedBy");

    runs = [refusedRun(5, { pullRequests: [on(1, HEAD, [])] })];
    expect(await first([link(1)])).toMatchObject({ verdict: "notProven", against: ["runRefused"], reports: [{ checks: [], refusedBy: "review" }] });
  });

  it("that names no pull request withholds the proof until the pull request changes", async () => {
    for (const pullRequests of [undefined, [], [on(1, "")]]) {
      runs = [refusedRun(41, { pullRequests }), run(9, { pullRequests: [on(1, HEAD, [passed])] })];
      expect(await first([link(1)])).toMatchObject({ verdict: "notProven", against: ["laterRunRefused"] });
      expect(await first([link(1, { headSha: OLDER, updatedAt: at(42) })])).toMatchObject({ verdict: "proven", against: [] });
    }
  });

  it("is told apart from one that names its commit, one of another pull request, and one not refused", async () => {
    for (const [over, against] of [
      [{ outcome: "refused", pullRequests: [on(1, OLDER, [refused])] }, ["newerCommit"]],
      [{ outcome: "refused", pullRequests: [on(1, HEAD, [refused])] }, ["checkRefused"]],
      [{ outcome: "refused", pullRequests: [on(2, OLDER, [refused])] }, []],
      [{ outcome: "delivered", pullRequests: [on(1, "")] }, []],
    ] as const) {
      runs = [run(41, over)];
      expect((await first([link(1)])).against, JSON.stringify(over)).toEqual(against);
    }
  });

  it("is listed before a pass on the same commit, with no check to say so", async () => {
    runs = [run(9, { pullRequests: [on(1, HEAD, [passed])] }), refusedRun(5, { pullRequests: [on(1, HEAD)] })];
    expect((await first([link(1)])).reports.map(({ refusedBy }) => refusedBy)).toEqual(["review", undefined]);
  });

  it("is not hidden by a later run that says nothing of the pull request, and is by one that does", async () => {
    runs = [run(43, { outcome: "failed" }), refusedRun(41)];
    expect((await first([link(1)])).against).toEqual(["laterRunRefused"]);
    runs = [run(43, { pullRequests: [on(1, HEAD, [passed])] }), refusedRun(41)];
    expect((await first([link(1)])).verdict).toBe("proven");
  });

  it("says nothing of a pull request merged before it started", async () => {
    const merged = { state: "merged", mergedAt: at(40) };
    runs = [refusedRun(45)];
    expect((await first([link(1, merged)])).verdict).toBe("proven");
    runs = [refusedRun(45, { startedAt: at(30) })];
    expect((await first([link(1, merged)])).against).toEqual(["laterRunRefused"]);
  });
});

describe("a run that stopped with a question", () => {
  const asking = (over: object) => run(50, { outcome: "blocked", ...over });

  it("is no refusal: what its checks said of the current commit stands", async () => {
    runs = [asking({ pullRequests: [on(1, HEAD, [passed])] })];
    const proof = await first([link(1)]);
    expect(proof).toMatchObject({ verdict: "proven", against: [], reports: [{ standing: "current", checks: [passed] }] });
    expect(proof.reports[0]).not.toHaveProperty("refusedBy");
  });

  it("leaves a green pull request proven when it stopped before pushing anything", async () => {
    runs = [asking({ pullRequests: [], pushedCommits: [] })];
    expect(await first([link(1)])).toMatchObject({ verdict: "proven", against: [] });
  });

  it("withholds the proof when it pushed a commit the board has not seen", async () => {
    runs = [asking({ pullRequests: [], pushedCommits: [{ commit: OLDER, checks: [passed] }] })];
    expect(await first([link(1)])).toMatchObject({ verdict: "notProven", against: ["newerCommit"] });
  });

  it("is named as the last run while no pull request speaks for it", async () => {
    runs = [asking({ pullRequests: [] })];
    expect((await proofOf([]))!).toMatchObject({ pullRequests: [], lastRunWithoutPullRequest: { outcome: "blocked", machine: "laptop" } });
  });
});

describe("a commit a run pushed without a pull request", () => {
  const SECOND = "https://github.com/acme/site";
  const pushing = (minute: number, entry: Record<string, unknown> | null, over = {}) =>
    run(minute, { outcome: "refused", refusedBy: "review", pullRequests: [], pushedCommits: entry ? [entry] : [], ...over });
  const against = async (linkedPRs = [link(1)]) => (await first(linkedPRs)).against;

  it("is refused by its own checks when it is the head, even one the board read since", async () => {
    runs = [pushing(41, { commit: HEAD.toUpperCase(), checks: [passed, refused] })];
    for (const updatedAt of [at(40), at(45)]) {
      expect(await first([link(1, { updatedAt })])).toMatchObject({
        verdict: "notProven",
        against: ["checkRefused"],
        reports: [{ standing: "current", checks: [passed, refused], machine: "laptop" }],
      });
    }
  });

  it("is held back by the refusal of its run, whatever its own checks say", async () => {
    for (const checks of [[passed], [], undefined]) {
      runs = [pushing(41, { commit: HEAD, checks })];
      expect(await first([link(1)])).toMatchObject({ verdict: "notProven", against: ["runRefused"], reports: [{ refusedBy: "review" }] });
    }
  });

  it("is newer when the board has not seen it, and of no interest once the pull request moved on", async () => {
    runs = [pushing(41, { commit: OLDER, checks: [refused] })];
    expect(await first([link(1)])).toMatchObject({ against: ["newerCommit"], reports: [{ standing: "newer", commit: OLDER }] });
    expect(await first([link(1, { updatedAt: at(42) })])).toMatchObject({ verdict: "proven", reports: [] });
    expect(await first([link(1, { state: "merged", mergedAt: at(40) })])).toMatchObject({ verdict: "proven", reports: [] });
    runs = [pushing(41, { commit: OLDER, checks: [refused] }, { startedAt: at(20) })];
    expect(await against([link(1, { state: "merged", mergedAt: at(40) })])).toEqual([]);
  });

  it("is not ruled out by an empty list: one accepted later is pushed with no record", async () => {
    runs = [pushing(41, null), run(9, { pullRequests: [on(1, HEAD, [passed])] })];
    expect(await first([link(1)])).toMatchObject({ verdict: "notProven", against: ["laterRunRefused"] });
    expect(await first([link(1, { headSha: OLDER, updatedAt: at(42) })])).toMatchObject({ verdict: "proven", against: [] });
  });

  it("belongs to the pull request of its own repository", async () => {
    project = { _id: "p1", repositories: [{ _id: "r1", url: REPO }, { _id: "r2", url: SECOND }] };
    runs = [pushing(41, { commit: OLDER, checks: [refused], repository: `${REPO}.git` })];
    expect(await against()).toEqual(["newerCommit"]);
    runs = [pushing(41, { commit: OLDER, checks: [refused], repository: SECOND })];
    expect(await against()).toEqual([]);
  });

  it("is not guessed about when its repository is not known, which still withholds the proof", async () => {
    project = { _id: "p1", repositories: [{ _id: "r1", url: REPO }, { _id: "r2", url: SECOND }] };
    runs = [pushing(41, { commit: OLDER, checks: [refused] })];
    expect(await first([link(1)])).toMatchObject({ against: ["laterRunRefused"], reports: [] });
    runs = [pushing(41, { commit: OLDER, checks: [passed] }, { outcome: "failed" })];
    expect(await against()).toEqual([]);
    runs = [pushing(41, { commit: HEAD, checks: [refused] })];
    expect(await against()).toEqual(["checkRefused"]);

    runs = [pushing(41, { commit: OLDER, checks: [refused], repository: SECOND })];
    const renamed = link(1, { url: "https://github.com/acme/renamed/pull/1", headRepository: "acme/renamed" });
    expect(await against([renamed])).toEqual(["laterRunRefused"]);
  });

  it("does not list a pull request, nor hide how the run ended", async () => {
    runs = [pushing(41, { commit: HEAD, checks: [refused] })];
    expect((await proofOf([]))!.pullRequests).toEqual([]);
    expect((await proofOf([link(1)]))!.lastRunWithoutPullRequest).toMatchObject({ outcome: "refused", refusedBy: "review" });
  });
});

describe("where CI's result opens", () => {
  const CHECKS = `${REPO}/pull/1/checks`;
  const named = { ciLabel: "e2e", ciUrl: "https://ci.test/7" };

  it.each([
    ["failed", { ci: "failure", ...named }, { ciUrl: "https://ci.test/7", failedCheck: "e2e" }],
    ["failed, its page not stored", { ci: "failure", ciLabel: "e2e" }, { ciUrl: CHECKS, failedCheck: "e2e" }],
    ["failed, the check not named", { ci: "failure", ciLabel: null, ciUrl: null }, { ciUrl: CHECKS }],
    ["passed", { ci: "success", ...named }, { ciUrl: CHECKS }],
    ["is running", { ci: "running", ...named }, { ciUrl: CHECKS }],
    ["waits for a required check that has not reported", { ci: "running", ...named, ciNotReported: true }, { ciUrl: null, waitingFor: "e2e" }],
    ["failed, which a stale flag does not change", { ci: "failure", ...named, ciNotReported: true }, { ciUrl: "https://ci.test/7", failedCheck: "e2e" }],
    ["has no result", { ci: "none", ...named }, { ciUrl: null }],
    ["was not read", { ci: "unknown", ...named }, { ciUrl: null }],
    ["is GitLab's", { provider: "gitlab", ci: "failure", ...named }, { ciUrl: null }],
    ["is for a commit not known", { headSha: null, ci: "failure", ...named }, { ciUrl: null }],
  ])("when CI %s", async (_when, over, expected) => {
    const { ciUrl, failedCheck, waitingFor } = await first([link(1, over)]);
    expect({ ciUrl, failedCheck, waitingFor }).toEqual(expected);
  });

  it("is nowhere for a pull request the board has not read", async () => {
    runs = [run(1, { pullRequests: [on(40, HEAD, [passed])] })];
    expect(await first([])).toMatchObject({ state: null, ciUrl: null });
  });

  it("keeps one slash when the stored address ends in one", async () => {
    expect((await first([link(1, { url: `${REPO}/pull/1/` })])).ciUrl).toBe(CHECKS);
  });
});

describe("a report", () => {
  it("keeps not reported, no result, and an unknown commit apart", async () => {
    runs = [
      run(3, { pullRequests: [on(1, HEAD)] }),
      run(2, { pullRequests: [on(1, HEAD, [])] }),
      run(1, { pullRequests: [on(1, "")] }),
    ];
    expect((await first([link(1)])).reports.map(({ commit, standing, checks }) => ({ commit, standing, checks }))).toEqual([
      { commit: HEAD, standing: "current", checks: null },
      { commit: HEAD, standing: "current", checks: [] },
      { commit: null, standing: "unknown", checks: null },
    ]);
  });

  it("with no result is not taken for a refusal", async () => {
    runs = [run(1, { outcome: "failed", refusedBy: "", pullRequests: [on(1, HEAD)] })];
    expect((await first([link(1)])).reports[0]).not.toHaveProperty("refusedBy");
  });

  it("says when no worker sent it, and when the machine is gone", async () => {
    runs = [
      run(3, { worker: null, pullRequests: [on(1, HEAD, [passed])] }),
      run(2, { worker: GONE, pullRequests: [on(1, HEAD, [passed])] }),
      run(1, { worker: null, runId: "r1", pullRequests: [on(1, HEAD, [passed])] }),
    ];
    expect((await first([link(1)])).reports.map(({ fromWorker, machine }) => ({ fromWorker, machine }))).toEqual([
      { fromWorker: false, machine: null },
      { fromWorker: true, machine: null },
      { fromWorker: true, machine: null },
    ]);
  });

  it("is about the pull request it names, and of several in one run each gets its own", async () => {
    runs = [run(1, { pullRequests: [on(1, HEAD, [passed]), { ...on(2, OLDER, [refused]), url: `${REPO.toUpperCase()}/PULL/2` }] })];
    const proof = (await proofOf([link(1), link(2, { headSha: OLDER })]))!;
    expect(proof.pullRequests.map(({ verdict, reports }) => [verdict, reports[0].checks])).toEqual([
      ["proven", [passed]],
      ["notProven", [refused]],
    ]);
  });

  it("for an older commit stays with its pull request and is listed nowhere else", async () => {
    runs = [run(1, { pullRequests: [on(1, OLDER, [refused])] })];
    expect((await proofOf([link(1)]))!.pullRequests).toMatchObject([{ url: `${REPO}/pull/1`, reports: [{ commit: OLDER }] }]);
  });

  it("finds its pull request past a slash at the end of either address", async () => {
    runs = [run(1, { pullRequests: [{ ...on(1, HEAD, [refused]), url: `${REPO}/pull/1/` }] })];
    expect((await proofOf([link(1)]))!.pullRequests).toMatchObject([{ reports: [{ checks: [refused] }] }]);
    expect((await proofOf([link(1, { url: `${REPO}/pull/1//` })]))!.pullRequests).toMatchObject([{ reports: [{ checks: [refused] }], against: ["checkRefused"] }]);
  });

  it("is capped with the count of the rest, and a refusal is not what gets cut", async () => {
    runs = [
      run(0, { pullRequests: [on(1, HEAD, [refused])] }),
      ...Array.from({ length: 30 }, (_, i) => run(i + 1, { pullRequests: [on(1, HEAD, [passed])] })),
    ];
    const proof = await first([link(1)]);
    expect(proof.reports).toHaveLength(20);
    expect(proof.omitted).toBe(11);
    expect(proof).not.toHaveProperty("omittedRefused");
    expect(proof.reports[0].checks).toEqual([refused]);
    expect(proof.verdict).toBe("notProven");
  });

  it("says how many of those cut are refusals, whichever way each was refused", async () => {
    runs = [
      ...Array.from({ length: 20 }, (_, i) => run(i, { pullRequests: [on(1, HEAD, [passed])] })),
      run(30, { pullRequests: [on(1, OLDER, [refused])] }),
      run(31, { outcome: "refused", refusedBy: "review", pullRequests: [on(1, OLDER, [passed])] }),
      run(32, { pullRequests: [on(1, OLDER, [passed])] }),
    ];
    expect(await first([link(1)])).toMatchObject({ omitted: 3, omittedRefused: 2 });
  });
});

describe("a record under another address than the pull request's", () => {
  const reopened = [link(1, { state: "closed" }), link(2)];
  const renamed = (number: number, commit: string, checks?: unknown[]) => ({ ...on(number, commit, checks), url: `https://github.com/acme/old-board/pull/${number}/` });

  it("holds back a pull request opened again from the commit it refused", async () => {
    for (const [over, against] of [
      [{ pullRequests: [on(1, HEAD, [refused])] }, ["checkRefused"]],
      [{ outcome: "refused", refusedBy: "review", pullRequests: [on(1, HEAD.toUpperCase(), [passed])] }, ["runRefused"]],
    ] as const) {
      runs = [run(5, over)];
      const proof = (await proofOf(reopened))!;
      expect(proof.pullRequests.map(({ verdict, reports }) => [verdict, reports.length])).toEqual([[null, 1], ["notProven", 1]]);
      expect(proof.pullRequests[1]).toMatchObject({ against, reports: [{ standing: "current" }] });
      expect(await first([link(2)])).toMatchObject({ url: `${REPO}/pull/2`, verdict: "notProven", against });
    }
  });

  it("says nothing of one with another head, or whose head is not known", async () => {
    runs = [run(5, { pullRequests: [on(1, OLDER, [refused])] })];
    expect((await proofOf(reopened))!.pullRequests[1]).toMatchObject({ verdict: "proven", reports: [] });
    runs = [run(5, { pullRequests: [on(1, "", [refused])] })];
    expect((await proofOf([link(1), link(2, { headSha: "" })]))!.pullRequests[1].reports).toEqual([]);
  });

  it("is found after the repository was renamed, and listed once", async () => {
    project = { _id: "p1", repositoryUrl: "https://github.com/acme/old-board" };
    runs = [run(5, { outcome: "refused", pullRequests: [renamed(1, HEAD, [refused])] })];
    const proof = (await proofOf([link(1)]))!;
    expect(proof.pullRequests).toMatchObject([{ url: `${REPO}/pull/1`, verdict: "notProven", against: ["checkRefused"], reports: [{ checks: [refused] }] }]);
    expect(proof.lastRunWithoutPullRequest).toBeNull();
  });

  it("does not hide a pull request the board has not read behind one with the same commit", async () => {
    runs = [run(5, { pullRequests: [on(2, HEAD, [passed])] })];
    expect((await proofOf([link(1, { state: "closed" })]))!.pullRequests).toMatchObject([
      { url: `${REPO}/pull/1`, verdict: null },
      { url: `${REPO}/pull/2`, state: null, verdict: "notProven", reports: [{ checks: [passed] }] },
    ]);
  });

  it("leaves under the old address only what names another commit", async () => {
    project = { _id: "p1", repositoryUrl: "https://github.com/acme/old-board" };
    runs = [run(5, { pullRequests: [renamed(1, HEAD, [passed])] }), run(3, { pullRequests: [renamed(1, OLDER, [refused])] })];
    expect((await proofOf([link(1)]))!.pullRequests.map(({ url, verdict, reports }) => [url, verdict, reports.map(({ commit }) => commit)])).toEqual([
      [`${REPO}/pull/1`, "proven", [HEAD]],
      ["https://github.com/acme/old-board/pull/1/", "notProven", [OLDER]],
    ]);
  });
});

describe("a pull request only a run knows", () => {
  it("is listed when it is in the board's repository, and proves nothing", async () => {
    runs = [run(1, { pullRequests: [on(40, HEAD, [passed]), { url: "https://evil.example/acme/board/pull/1", commit: HEAD, checks: [passed] }] })];
    expect(await proofOf([])).not.toHaveProperty("omitted");
    expect((await proofOf([]))!.pullRequests).toEqual([
      expect.objectContaining({ url: `${REPO}/pull/40`, state: null, commit: null, verdict: "notProven", ci: null }),
    ]);
  });

  it("is listed once however it is spelled, and no more than ten are", async () => {
    runs = [
      run(2, { pullRequests: [{ ...on(40, HEAD), url: `${REPO}/pull/40/`.replace("acme", "ACME") }] }),
      run(1, { pullRequests: Array.from({ length: 12 }, (_, i) => on(40 + i, HEAD)) }),
    ];
    const proof = (await proofOf([]))!;
    expect(proof.pullRequests).toHaveLength(10);
    expect(proof.pullRequests[0].reports).toHaveLength(2);
    expect(proof.pullRequests[0].url).toBe("https://github.com/ACME/board/pull/40/");
    expect(proof.omitted).toBe(2);
    expect(proof.lastRunWithoutPullRequest).toBeNull();

    runs = [run(1, { pullRequests: Array.from({ length: 10 }, (_, i) => on(40 + i, HEAD)) })];
    expect(await proofOf([])).not.toHaveProperty("omitted");
  });

  it("is not listed on a board that names no repository, or is gone", async () => {
    runs = [run(1, { pullRequests: [on(40, HEAD, [passed])] })];
    for (const board of [{ _id: "p1", repositoryUrl: "" }, null]) {
      project = board;
      expect((await proofOf([]))!.pullRequests).toEqual([]);
    }
  });
});

describe("the last run", () => {
  it("is told apart when it reported on no pull request shown", async () => {
    runs = [
      run(1, { pullRequests: [on(1, HEAD, [passed])] }),
      run(5, { worker: THEIRS, outcome: "refused", refusedBy: "review", detail: "src/private.ts", pullRequests: [] }),
    ];
    const proof = await proofOf([link(1)]);
    expect(proof!.lastRunWithoutPullRequest).toEqual({
      outcome: "refused",
      refusedBy: "review",
      mergeRefused: false,
      fromWorker: true,
      machine: "build-mini",
      owner: null,
      at: at(5).toISOString(),
    });
    expect(JSON.stringify(proof)).not.toContain("private");
  });

  it("is left to its pull request otherwise, and told apart for a worker too old to name one", async () => {
    runs = [run(1, { pullRequests: [on(1, HEAD, [passed])] })];
    expect((await proofOf([link(1)]))!.lastRunWithoutPullRequest).toBeNull();
    runs = [run(1)];
    expect((await proofOf([link(1)]))!).toMatchObject({
      pullRequests: [{ reports: [] }],
      lastRunWithoutPullRequest: { outcome: "delivered", machine: "laptop" },
    });
  });
});

describe("the last run that stopped at the merge", () => {
  const last = async () => (await proofOf([link(1)]))!.lastRunWithoutPullRequest!.mergeRefused;

  it("is known from its record, without its text", async () => {
    runs = [run(5, { outcome: "failed", stoppedAtMerge: true, pullRequests: [] })];
    expect(await last()).toBe(true);
    runs = [run(5, { outcome: "failed", stoppedAtMerge: false, detail: "gh pr merge failed: blocked" })];
    expect(await last()).toBe(false);
    runs = [run(5, { outcome: "refused" })];
    expect(await last()).toBe(false);
    expect(asked.filter(({ fields }) => fields.includes("detail"))).toEqual([]);
  });

  it("is read from the text of an older worker's, and of no other run", async () => {
    runs = [run(5, { outcome: "failed", detail: "gh pr merge failed: blocked" }), run(4, { outcome: "failed", detail: "private" })];
    expect(await last()).toBe(true);
    expect(asked.filter(({ fields }) => fields.includes("detail"))).toEqual([
      { model: "AgentRun", filter: { _id: { $in: [runs[0]._id] } }, fields: "detail" },
    ]);
  });
});

describe("what the board says beside it", () => {
  it("expects reports where workers run or one has run", async () => {
    expect((await proofOf([link(1)]))!.expectsReports).toBe(false);
    project = { ...project, worker: { enabled: true } };
    expect((await proofOf([link(1)]))!.expectsReports).toBe(true);
    project = { ...project, worker: { enabled: true, lockedByInstance: true } };
    expect((await proofOf([link(1)]))!.expectsReports).toBe(false);
    runs = [run(1)];
    expect((await proofOf([link(1)]))!.expectsReports).toBe(true);
  });

  it("says since when GitHub refuses the board", async () => {
    expect(await proofOf([link(1)])).not.toHaveProperty("githubRejectedAt");
    project = { ...project, githubConnection: { rejectedAt: at(3) } };
    expect((await proofOf([link(1)]))!.githubRejectedAt).toBe(at(3).toISOString());
  });
});

describe("what is read", () => {
  it("stops at a limit, past which nothing is proven", async () => {
    runs = Array.from({ length: MAX_RUNS_READ }, (_, i) => run(i / 10));
    expect((await first([link(1)])).verdict).toBe("proven");
    runs.push(run(0, { pullRequests: [on(1, HEAD, [refused])], finishedAt: at(-1) }));
    expect(await first([link(1)])).toMatchObject({ verdict: "notProven", against: ["tooManyRuns"] });
  });

  it("is newest first, whatever order the records are stored in", async () => {
    runs = [
      run(1, { pullRequests: [on(1, HEAD, [passed])] }),
      run(5, { worker: THEIRS, pullRequests: [on(1, HEAD, [passed])] }),
    ];
    expect((await first([link(1)])).reports.map(({ machine }) => machine)).toEqual(["build-mini", "laptop"]);
  });

  it("answers each task from its own runs, and leaves out one with nothing", async () => {
    runs = [run(1, { pullRequests: [on(1, HEAD, [refused])] })];
    const proofs = await taskProofs(db, "p1", [
      { _id: TASK, linkedPRs: [link(1)] },
      { _id: OTHER_TASK, linkedPRs: [link(1)] },
      { _id: GONE, linkedPRs: [] },
    ]);
    expect([...proofs].map(([id, { pullRequests }]) => [id, pullRequests[0].verdict])).toEqual([
      [TASK, "notProven"],
      [OTHER_TASK, "proven"],
    ]);
    expect(asked[0]).toMatchObject({ model: "AgentRun", filter: { project: "p1" } });
  });

  it("asks for no machine when no run was made, and for nothing more when there is no pull request either", async () => {
    await proofOf([link(1)]);
    expect(asked.map(({ model }) => model)).toEqual(["AgentRun", "Project"]);
    asked = [];
    expect(await proofOf([])).toBeUndefined();
    expect(asked.map(({ model }) => model)).toEqual(["AgentRun"]);
  });
});
