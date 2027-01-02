import { Types } from "mongoose";
import { beforeEach, describe, expect, it } from "vitest";
import { taskProofs } from "./task-proof";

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
  task: TASK,
  worker: MINE,
  outcome: "delivered",
  refusedBy: "",
  detail: "",
  finishedAt: at(minute),
  ...over,
});
const on = (number: number, commit: string, checks?: unknown[]) => ({ url: `${REPO}/pull/${number}`, commit, ...(checks ? { checks } : {}) });
const link = (number: number, over: Record<string, unknown> = {}) =>
  ({ provider: "github", url: `${REPO}/pull/${number}`, state: "open", ci: "success", headSha: HEAD, ...over }) as never;

function query(model: string, filter: unknown, rows: (order: Record<string, number>) => unknown) {
  let order = {};
  const call = { model, filter, fields: "" };
  asked.push(call);
  const chain = {
    select: (fields: string) => ((call.fields = fields), chain),
    sort: (spec: Record<string, number>) => ((order = spec), chain),
    populate: () => chain,
    lean: async () => rows(order),
  };
  return chain;
}

const db = {
  AgentRun: {
    find: (filter: { project: string; task: { $in: unknown[] } }) =>
      query("AgentRun", filter, ({ finishedAt = 0 }) =>
        runs
          .filter((r) => filter.task.$in.map(String).includes(String(r.task)))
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
    expect(proof.reports.map(({ outOfDate }) => outOfDate)).toEqual([false, true]);
  });

  it("is none for a pull request closed without merging, and the same rule for a merged one", async () => {
    expect((await first([link(1, { state: "closed" })])).verdict).toBeNull();
    expect((await first([link(1, { state: "merged" })])).verdict).toBe("proven");
  });

  it("takes no CI from GitLab, nor for a commit it does not know", async () => {
    expect(await first([link(1, { provider: "gitlab", headSha: HEAD })])).toMatchObject({ ci: null, verdict: "notProven" });
    expect(await first([link(1, { headSha: null })])).toMatchObject({ ci: null, commit: null, verdict: "notProven" });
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
    ["has no result", { ci: "none", ...named }, { ciUrl: null }],
    ["was not read", { ci: "unknown", ...named }, { ciUrl: null }],
    ["is GitLab's", { provider: "gitlab", ci: "failure", ...named }, { ciUrl: null }],
    ["is for a commit not known", { headSha: null, ci: "failure", ...named }, { ciUrl: null }],
  ])("when CI %s", async (_when, over, expected) => {
    const { ciUrl, failedCheck } = await first([link(1, over)]);
    expect({ ciUrl, failedCheck }).toEqual(expected);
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
    expect((await first([link(1)])).reports.map(({ commit, outOfDate, checks }) => ({ commit, outOfDate, checks }))).toEqual([
      { commit: HEAD, outOfDate: false, checks: null },
      { commit: HEAD, outOfDate: false, checks: [] },
      { commit: null, outOfDate: null, checks: null },
    ]);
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
    runs = [run(1, { pullRequests: [on(1, HEAD, [passed]), { ...on(2, HEAD, [refused]), url: `${REPO.toUpperCase()}/PULL/2` }] })];
    const proof = (await proofOf([link(1), link(2)]))!;
    expect(proof.pullRequests.map(({ verdict, reports }) => [verdict, reports[0].checks])).toEqual([
      ["proven", [passed]],
      ["notProven", [refused]],
    ]);
  });

  it("is capped with the count of the rest, and a refusal is not what gets cut", async () => {
    runs = [
      run(0, { pullRequests: [on(1, HEAD, [refused])] }),
      ...Array.from({ length: 30 }, (_, i) => run(i + 1, { pullRequests: [on(1, HEAD, [passed])] })),
    ];
    const proof = await first([link(1)]);
    expect(proof.reports).toHaveLength(20);
    expect(proof.omitted).toBe(11);
    expect(proof.reports[0].checks).toEqual([refused]);
    expect(proof.verdict).toBe("notProven");
  });
});

describe("a pull request only a run knows", () => {
  it("is listed when it is in the board's repository, and proves nothing", async () => {
    runs = [run(1, { pullRequests: [on(40, HEAD, [passed]), { url: "https://evil.example/acme/board/pull/1", commit: HEAD, checks: [passed] }] })];
    expect((await proofOf([]))!.pullRequests).toEqual([
      expect.objectContaining({ url: `${REPO}/pull/40`, state: null, commit: null, verdict: "notProven", ci: null }),
    ]);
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

describe("what is read", () => {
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

  it("asks for no machine and no board when no run was made", async () => {
    await proofOf([link(1)]);
    expect(asked.map(({ model }) => model)).toEqual(["AgentRun"]);
  });
});
