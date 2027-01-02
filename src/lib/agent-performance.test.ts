import { describe, expect, it } from "vitest";
import { agentPerformance, costOfRun, daysOrRefusal, type FinishedRun, type LinkedPullRequest } from "./agent-performance";

const SENT = "a".repeat(40);
const OTHER = "b".repeat(40);
const URL = "https://github.com/acme/web/pull/7";
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 0, minutes));

function run(over: Partial<FinishedRun> = {}): FinishedRun {
  return {
    task: "t1",
    agent: "a1",
    agentName: "Ship it",
    outcome: "delivered",
    refusedBy: "",
    detail: "",
    startedAt: at(0),
    finishedAt: at(10),
    costUsd: 1,
    costReported: true,
    ...over,
  };
}
const delivered = (over: Partial<FinishedRun> = {}) => run({ pullRequests: [{ url: URL, commit: SENT }], ...over });
const link = (over: Partial<LinkedPullRequest> = {}): LinkedPullRequest => ({ url: URL, state: "merged", headSha: SENT, mergedAt: at(60), ...over });

const count = (runs: FinishedRun[], links: LinkedPullRequest[] = [], names = new Map<string, string | null>([["a1", "Ship it"]])) =>
  agentPerformance(runs, new Map([["t1", links]]), names);
const only = (...args: Parameters<typeof count>) => {
  const rows = count(...args);
  expect(rows).toHaveLength(1);
  return rows[0];
};
const NONE = { asDelivered: 0, changedFirst: 0, unknown: 0 };

describe("what an agent delivered", () => {
  it("counts a run whose merge was refused as delivered, and not among the ones that were not", () => {
    const row = only([
      delivered(),
      delivered({ outcome: "failed", stoppedAtMerge: true }),
      run({ outcome: "failed", detail: "Error: gh pr merge failed (exit 1): blocked", pullRequests: undefined }),
      run({ outcome: "failed", detail: "Error: gh pr create failed (exit 1)" }),
    ]);

    expect(row).toMatchObject({ runs: 4, delivered: 3, mergeRefused: 2 });
    expect(row.undelivered).toEqual([{ outcome: "failed", refusedBy: "", count: 1 }]);
  });

  it("does not count a run that opened one pull request and failed to open the next", () => {
    expect(only([delivered({ outcome: "failed", stoppedAtMerge: false })])).toMatchObject({ delivered: 0, mergeRefused: 0, merged: NONE, unlinked: 0 });
  });

  it("groups refusals by the check that refused, the most common ending first", () => {
    const row = only([
      run({ outcome: "refused", refusedBy: "diff-size" }),
      run({ outcome: "refused", refusedBy: "review-gate" }),
      run({ outcome: "refused", refusedBy: "review-gate" }),
      run({ outcome: "blocked" }),
      run({ outcome: "blocked" }),
      run({ outcome: "blocked" }),
    ]);

    expect(row.undelivered).toEqual([
      { outcome: "blocked", refusedBy: "", count: 3 },
      { outcome: "refused", refusedBy: "review-gate", count: 2 },
      { outcome: "refused", refusedBy: "diff-size", count: 1 },
    ]);
    expect(row.questions).toBe(3);
  });
});

describe("what became of a delivered pull request", () => {
  it("was merged as delivered when the head at the merge is the commit the run pushed", () => {
    expect(only([delivered()], [link()]).merged).toEqual({ ...NONE, asDelivered: 1 });
    expect(only([delivered({ outcome: "merged" })], [link()]).merged).toEqual({ ...NONE, asDelivered: 1 });
  });

  it("was changed first when it is another", () => {
    expect(only([delivered()], [link({ headSha: OTHER })]).merged).toEqual({ ...NONE, changedFirst: 1 });
  });

  it("is unknown when either commit is missing", () => {
    expect(only([delivered()], [link({ headSha: null })]).merged).toEqual({ ...NONE, unknown: 1 });
    expect(only([delivered({ pullRequests: [{ url: URL, commit: "" }] })], [link()]).merged).toEqual({ ...NONE, unknown: 1 });
  });

  it("is unknown for an older worker's run, whose address is in its detail", () => {
    expect(only([run({ detail: URL })], [link()]).merged).toEqual({ ...NONE, unknown: 1 });
  });

  describe("when an older worker named no address for the pull request it could not merge", () => {
    const refused = (over: Partial<FinishedRun> = {}) => run({ outcome: "failed", detail: "Error: gh pr merge failed (exit 1): blocked", ...over });

    it("is asked of the links of the run's own task", () => {
      expect(only([refused()], [link()])).toMatchObject({ merged: { ...NONE, unknown: 1 }, unlinked: 0 });
      expect(only([refused()], [link({ state: "open", mergedAt: null })])).toMatchObject({ merged: NONE, unlinked: 0 });
      expect(only([refused()], [])).toMatchObject({ merged: NONE, unlinked: 1 });
    });

    it("is not found in a pull request merged before the run began", () => {
      expect(only([refused({ startedAt: at(70), finishedAt: at(80) })], [link()])).toMatchObject({ merged: NONE, unlinked: 1 });
    });

    it("still counts one merge once, for the last run of the task", () => {
      const rows = count([refused(), refused({ agent: "a2", startedAt: at(20), finishedAt: at(30) })], [link()]);

      expect(rows.find((row) => row.id === "a1")).toMatchObject({ merged: NONE, unlinked: 0 });
      expect(rows.find((row) => row.id === "a2")!.merged).toEqual({ ...NONE, unknown: 1 });
    });
  });

  describe("when the run says it opened none, as a read-only agent does", () => {
    const readOnly = (over: Partial<FinishedRun> = {}) =>
      run({ agent: "a2", agentName: "Reader", pullRequests: [], startedAt: at(20), finishedAt: at(30), ...over });

    it("takes no credit from the agent that delivered", () => {
      const rows = count([delivered(), readOnly()], [link()]);

      expect(rows.find((row) => row.id === "a1")!.merged).toEqual({ ...NONE, asDelivered: 1 });
      expect(rows.find((row) => row.id === "a2")).toMatchObject({ merged: NONE, unlinked: 0 });
    });

    it("takes none from a person's own pull request", () => {
      expect(only([readOnly()], [link()])).toMatchObject({ merged: NONE, unlinked: 0 });
    });

    // BP-1257: its push moved the branch of the pull request another run opened
    it("takes none for a commit it only pushed, refused or not", () => {
      for (const outcome of ["refused", "delivered"] as const) {
        const pushed = { ...readOnly({ outcome }), pushedCommits: [{ commit: SENT }] };
        const rows = count([delivered({ pullRequests: [{ url: URL, commit: OTHER }] }), pushed], [link()]);

        expect(rows.find((row) => row.id === "a1")!.merged).toEqual({ ...NONE, unknown: 1 });
        expect(rows.find((row) => row.id === "a2")).toMatchObject({ merged: NONE, unlinked: 0 });
      }
    });

    it("is not missing a link it never had", () => {
      expect(only([readOnly()])).toMatchObject({ merged: NONE, unlinked: 0 });
    });

    it("is believed over the task's links however the run ended", () => {
      expect(only([readOnly({ outcome: "failed", stoppedAtMerge: true })], [link()])).toMatchObject({ merged: NONE, unlinked: 0 });
    });

    it("is the same from an older worker, whose delivered run named no address", () => {
      expect(only([readOnly({ pullRequests: undefined })], [link()])).toMatchObject({ merged: NONE, unlinked: 0 });
    });
  });

  it("stays merged for an older worker's run whose pull request a later run delivered again", () => {
    const merged = run({ outcome: "merged" });
    const later = delivered({ agent: "a2", startedAt: at(20), finishedAt: at(30) });

    const rows = count([merged, later], [link()]);

    expect(rows.find((row) => row.id === "a1")!.merged).toEqual({ ...NONE, unknown: 1 });
  });

  it("is merged on the run's own word when the board links nothing", () => {
    expect(only([run({ outcome: "merged" })]).merged).toEqual({ ...NONE, unknown: 1 });
    expect(only([delivered({ outcome: "merged" })]).merged).toEqual({ ...NONE, unknown: 1 });
  });

  it("is not merged while it is open, and cannot be told when the board links nothing", () => {
    expect(only([delivered()], [link({ state: "open" })])).toMatchObject({ merged: NONE, unlinked: 0 });
    expect(only([delivered()])).toMatchObject({ merged: NONE, unlinked: 1 });
  });

  it("belongs to the last run that delivered it, so one merge is counted once", () => {
    const first = delivered({ agent: "a1", finishedAt: at(10) });
    const second = delivered({ agent: "a2", agentName: "Again", startedAt: at(20), finishedAt: at(30), pullRequests: [{ url: URL, commit: OTHER }] });

    const rows = count([first, second], [link({ headSha: OTHER })]);

    expect(rows.find((row) => row.id === "a1")!.merged).toEqual(NONE);
    expect(rows.find((row) => row.id === "a2")!.merged).toEqual({ ...NONE, asDelivered: 1 });
  });

  it("does not blame a person for a commit a later run of the task may have pushed", () => {
    const later = run({ outcome: "refused", refusedBy: "review-gate", startedAt: at(20), finishedAt: at(30) });
    const afterTheMerge = { ...later, startedAt: at(70), finishedAt: at(80) };

    expect(only([delivered(), later], [link({ headSha: OTHER })]).merged).toEqual({ ...NONE, unknown: 1 });
    expect(only([delivered(), afterTheMerge], [link({ headSha: OTHER })]).merged).toEqual({ ...NONE, changedFirst: 1 });
  });

  it("takes every pull request of a run across repositories together", () => {
    const api = "https://github.com/acme/api/pull/3";
    const both = run({ pullRequests: [{ url: URL, commit: SENT }, { url: api, commit: SENT }] });

    expect(only([both], [link(), link({ url: api })]).merged).toEqual({ ...NONE, asDelivered: 1 });
    expect(only([both], [link(), link({ url: api, headSha: OTHER })]).merged).toEqual({ ...NONE, changedFirst: 1 });
    expect(only([both], [link(), link({ url: api, headSha: null })]).merged).toEqual({ ...NONE, unknown: 1 });
    expect(only([both], [link(), link({ url: api, state: "open" })])).toMatchObject({ merged: NONE, unlinked: 0 });
  });
});

describe("which row a run belongs to", () => {
  it("stays one row through a rename, under the name the agent has now", () => {
    const rows = count([run({ agentName: "Old" }), run({ agentName: "Older" })], [], new Map([["a1", "New"]]));

    expect(rows).toMatchObject([{ name: "New", runs: 2, deleted: false }]);
  });

  it("keeps the last name a deleted agent ran under, and says it is gone", () => {
    const runs = [run({ agentName: "Old", finishedAt: at(1) }), run({ agentName: "Last", finishedAt: at(9) })];

    expect(only(runs, [], new Map())).toMatchObject({ name: "Last", deleted: true });
  });

  it("does not hand out the current name of somebody's own agent", () => {
    expect(only([run({ agentName: "Recorded" })], [], new Map([["a1", null]]))).toMatchObject({ name: "Recorded", deleted: false });
  });

  it("puts the busiest agent first", () => {
    expect(count([run({ agent: "a2" }), run(), run()]).map((row) => row.id)).toEqual(["a1", "a2"]);
  });
});

describe("what it cost and how long it took", () => {
  it("adds up what was reported", () => {
    expect(only([run({ costUsd: 1.25 }), run({ costUsd: 0.5 })])).toMatchObject({ costUsd: 1.75, costComplete: true });
  });

  it("is not reported, rather than nothing, when no run said", () => {
    expect(only([run({ costUsd: 0, costReported: false }), run({ costUsd: 0, costReported: undefined })])).toMatchObject({ costUsd: null, costComplete: false });
  });

  it("is not reported, rather than nothing, when the only run that vouches for its cost called no model", () => {
    const unpriced = run({ costUsd: 0, costReported: false });
    const fault = run({ outcome: "machineFault", costUsd: 0, costReported: true });

    expect(only([unpriced, unpriced, fault])).toMatchObject({ costUsd: null, costComplete: false });
  });

  it("is a lower bound when one run did not say, or came from a worker that missed the reviewer", () => {
    expect(only([run({ costUsd: 1 }), run({ costUsd: 0, costReported: false })])).toMatchObject({ costUsd: 1, costComplete: false });
    expect(costOfRun({ costUsd: 0.4 })).toEqual({ costUsd: 0.4, costComplete: false });
  });

  it("is no price at all for a run, or an agent, that never called a model", () => {
    const idle = run({ costUsd: 0, costReported: true });
    expect(costOfRun(idle).costUsd).toBeNull();
    expect(only([idle, idle]).costUsd).toBeNull();
  });

  it("takes the median time, so one stuck run does not stand for the rest", () => {
    expect(only([10, 12, 300].map((minutes) => run({ finishedAt: at(minutes) }))).medianMinutes).toBe(12);
  });
});

it("accepts a period of 1 to 365 whole days, 30 when none is named", () => {
  expect(daysOrRefusal(null)).toEqual({ days: 30 });
  expect(daysOrRefusal("365")).toEqual({ days: 365 });
  for (const bad of ["0", "366", "1.5", "week", "-3"]) expect(daysOrRefusal(bad), bad).toHaveProperty("error");
});
