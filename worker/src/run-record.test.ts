import { describe, it, expect } from "vitest";
import { onTheRemote, recordFor, toldOfTheRemote } from "./run-record.js";
import { ClaimedTask } from "./types.js";
import { OutcomeKind } from "./telemetry.js";

const task = {
  taskId: "t1",
  taskKey: "CP-1",
  runId: "run-7",
  agent: { agentId: "a1", name: "Default", sequence: [] },
} as unknown as ClaimedTask;

describe("recordFor", () => {
  // BP-758: the record is sent after the final status change has released the task, so the board
  // matches it to this machine by the run it names — and stores one per run however often it is sent
  it("names the run it is the record of", () => {
    expect(recordFor(task, "merged", "", 0, 1000, 0).runId).toBe("run-7");
  });

  // An agent can be renamed or deleted; a record of what ran must not change when it is
  it("carries the agent by name as well as by id", () => {
    expect(recordFor(task, "delivered", "", 0, 1000, 0.5)).toMatchObject({
      agentId: "a1",
      agentName: "Default",
    });
  });

  // A report reads "refused by size-strict", so the key belongs in its own field rather than buried
  // in prose a query cannot group by
  it("names the block that refused, and leaves the detail empty", () => {
    expect(recordFor(task, "gateRejected", "size-strict", 0, 1000, 0)).toMatchObject({
      outcome: "refused",
      refusedBy: "size-strict",
      detail: "",
    });
  });

  // BP-289: detail used to be forced blank for every rejection, because nothing read it back. It
  // now carries the gate's own reason, which the next claim resurfaces to the coding step so that
  // attempt does not start cold — refusedBy is unchanged, still the short label the UI renders.
  it("carries the gate's reason into detail, when one is given", () => {
    expect(
      recordFor(task, "gateRejected", "size-strict", 0, 1000, 0, "the diff is 900 lines, limit is 400")
    ).toMatchObject({
      outcome: "refused",
      refusedBy: "size-strict",
      detail: "the diff is 900 lines, limit is 400",
    });
  });

  it("cuts a long reason the same way it cuts everything else bound for this record", () => {
    expect(
      recordFor(task, "gateRejected", "size-strict", 0, 1000, 0, "x".repeat(5000)).detail
    ).toHaveLength(2000);
  });

  it("keeps the detail for every other outcome, where nothing refused", () => {
    expect(recordFor(task, "blocked", "the scope is ambiguous", 0, 1000, 0)).toMatchObject({
      outcome: "blocked",
      refusedBy: "",
      detail: "the scope is ambiguous",
    });
  });

  // The list the server accepts is asserted against its source in catalog-contract.test.ts — the
  // worker is a separate package, and importing the app's types here would drag its whole graph in
  it("maps every worker outcome onto one the server accepts", () => {
    const accepted = [
      "delivered",
      "merged",
      "unchanged",
      "refused",
      "blocked",
      "failed",
      "requeued",
      "released",
      "machineFault",
      "stopped",
    ];
    // A Record, not an array: a new OutcomeKind is a type error here rather than an outcome this
    // loop silently never visits.
    const kinds = Object.keys({
      delivered: true,
      merged: true,
      unchanged: true,
      gateRejected: true,
      blocked: true,
      failed: true,
      requeued: true,
      released: true,
      machineFault: true,
      stopped: true,
    } satisfies Record<OutcomeKind, true>) as OutcomeKind[];

    for (const kind of kinds) {
      expect(accepted).toContain(recordFor(task, kind, "", 0, 1, 0).outcome);
    }
  });

  // A machine fault is released on the board — attempt refunded, task back in the queue — and it
  // is only the recorded outcome that separates it from a usage limit or an operator's stop. Read
  // as `released`, the runs list cannot tell an operator which of their machines is broken.
  it("records a machine fault apart from a release", () => {
    expect(recordFor(task, "machineFault", "this machine has no sandbox", 0, 1, 0)).toMatchObject({
      outcome: "machineFault",
      refusedBy: "",
      detail: "this machine has no sandbox",
    });
    expect(recordFor(task, "released", "usage limit reached", 0, 1, 0).outcome).toBe("released");
  });

  // A failed fetch puts the whole of git's stderr in the detail, and this record is retried from
  // the outbox. The server cuts at the same number after reading the body, so the only thing this
  // changes is how many bytes cross the wire to be thrown away (found in review).
  it("cuts the detail where the server would, rather than sending it all to be cut there", () => {
    const record = recordFor(task, "machineFault", "x".repeat(5000), 0, 1, 0);

    expect(record.detail).toHaveLength(2000);
    // The same cut on the field a refusal writes instead. Added in the same change and pinned by
    // nothing, which is how one of two identical lines rots (found in review). The server stores
    // this one unbounded, so here the cut is ours rather than a match — a gate's name never
    // approaches it either way.
    expect(recordFor(task, "gateRejected", "x".repeat(5000), 0, 1, 0).refusedBy).toHaveLength(2000);
  });

  it("sends the times as instants the server can parse", () => {
    const record = recordFor(task, "merged", "", 1_700_000_000_000, 1_700_000_060_000, 0.25);

    expect(record.startedAt).toBe(new Date(1_700_000_000_000).toISOString());
    expect(record.finishedAt).toBe(new Date(1_700_000_060_000).toISOString());
    expect(record.costUsd).toBe(0.25);
  });
});

describe("what a comment says is on the remote", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const told = (...legs: [pushedCommit: string | null, prUrl?: string][]) =>
    toldOfTheRemote(
      onTheRemote(legs.map(([pushedCommit, prUrl = ""], n) => ({ pushedCommit, prUrl, checks: [], repositoryId: `id-${n}` }))),
      "bp-1/worker",
      (id) => `label of ${id}`,
    );

  it("is that nothing was pushed, where nothing was", () => {
    expect(told([""], [""])).toBe("Nothing was pushed, in any repository: a run that spans several delivers all of them or none.");
  });

  it("is each commit and where it went, by its pull request where it has one", () => {
    expect(told([""], [SHA])).toBe("An earlier step of this run pushed to `bp-1/worker`: label of id-1 at `0123456789`. Nothing was pushed after that, in any repository.");
    expect(told([SHA, "https://x/pull/1"], [SHA])).toContain(": https://x/pull/1 at `0123456789`, label of id-1 at `0123456789`. Nothing");
  });

  it("claims neither that a push without an answer landed nor that it did not", () => {
    const unsure = "The worker could not confirm every push of this run, so `bp-1/worker` may or may not have its work.";
    expect(told([null], [""])).toBe(unsure);
    expect(told([null], [SHA])).toBe(unsure);
    expect(told([null, "https://x/pull/1"], [SHA, "https://x/pull/2"])).toBe(
      `${unsure} An earlier step of this run pushed to \`bp-1/worker\`: https://x/pull/2 at \`0123456789\`. At a commit the worker does not know: https://x/pull/1.`,
    );
  });
});
