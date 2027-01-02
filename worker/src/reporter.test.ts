import { RedOnBase, redOnBaseComment } from "./red-on-base.js";
import { describe, it, expect, vi } from "vitest";
import { ApiClient, StatusIds } from "./api.js";
import { inItsWords } from "./repair.js";
import { createReporter, ReleaseMemory } from "./reporter.js";
import { inOneLine } from "./repair.js";
import { QueuedMerge } from "./queued-merges.js";
import { ClaimedTask } from "./types.js";
import { claimedTask } from "./__fixtures__/task.js";

const task = claimedTask();

// Deliberately none of the seeded ids, so any surviving literal fails
const statuses: StatusIds = { approved: "ready", review: "checking", done: "shipped" };

function apiSpy() {
  return {
    claim: vi.fn(),
    setStatus: vi.fn<ApiClient["setStatus"]>().mockResolvedValue(undefined),
    comment: vi
      .fn<(projectId: string, taskId: string, body: string) => Promise<void>>()
      .mockResolvedValue(undefined),
    release: vi.fn<(projectId: string, taskId: string) => Promise<void>>().mockResolvedValue(undefined),
    statusIds: vi.fn<() => Promise<StatusIds>>().mockResolvedValue(statuses),
    // Not used by the reporter, but an ApiClient carries them — and this mock stands in for one
    boardColumns: vi.fn<ApiClient["boardColumns"]>().mockResolvedValue([]),
    postEvent: vi.fn().mockResolvedValue({ applied: true }),
    postJournal: vi.fn().mockResolvedValue({ full: false }),
    postRun: vi.fn().mockResolvedValue(undefined),
    createDecision: vi.fn().mockResolvedValue(undefined),
    askQuestion: vi.fn().mockResolvedValue(undefined),
    settleDecision: vi.fn().mockResolvedValue(undefined),
    ci: vi.fn(),
    picture: vi.fn(),
  };
}

describe("createReporter", () => {
  it("routes a blocked task to the board's review column with the reason", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).blocked(task, "requirements are ambiguous");

    expect(api.setStatus).toHaveBeenCalledWith("CP", "t1", "checking", { endedWithQuestion: true });
    expect(api.comment.mock.calls[0][2]).toMatch(/requirements are ambiguous/);
  });

  it("keeps the question on a status that has to wait in the outbox", async () => {
    const api = apiSpy();
    api.setStatus.mockRejectedValueOnce(new Error("503"));
    const outbox = { add: vi.fn(), flush: vi.fn(), pending: vi.fn() };
    await createReporter(api, statuses, vi.fn(), outbox).blocked(task, "which one?");

    expect(outbox.add).toHaveBeenCalledWith({ kind: "status", projectId: "CP", taskId: "t1", status: "checking", endedWithQuestion: true });
  });

  it("says that commits were added to a pull request, where the run opened none", async () => {
    const api = apiSpy();
    const reporter = createReporter(api, statuses);
    await reporter.delivered(task, "https://github.com/x/y/pull/7", "did it", false, [], true);
    await reporter.delivered(task, "https://github.com/x/y/pull/7", "did it", true, [], true);

    expect(api.comment.mock.calls[0][2]).toBe("Added commits to https://github.com/x/y/pull/7 for review. The worker did not merge it.\n\ndid it");
    expect(api.comment.mock.calls[1][2]).toMatch(/^Added commits to https:\/\/github\.com\/x\/y\/pull\/7 with auto-merge armed/);
  });

  it("puts a run that changed nothing in review with what its agent said, or with nothing where it said nothing", async () => {
    const api = apiSpy();
    const reporter = createReporter(api, statuses);
    await reporter.unchanged(task, "https://github.com/x/y/pull/7", "It is there. ghp_0123456789abcdefghijABCDEFGHIJ012345");
    await reporter.unchanged(task, "https://github.com/x/y/pull/7", " ");

    expect(api.setStatus).toHaveBeenCalledWith("CP", "t1", "checking");
    const [said, silent] = api.comment.mock.calls.map(([, , body]) => body);
    expect(said).toBe("The agent changed nothing, so no commit was added to https://github.com/x/y/pull/7 and no check was run. What it said:\n\nIt is there. [redacted]");
    expect(silent).toMatch(/no check was run\.$/);
  });

  it("names the gate and the pushed branch when a gate rejects", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).gateRejected(task, "diff-size", "diff is 900 lines, limit is 400", "cp-158/worker");

    expect(api.setStatus).toHaveBeenCalledWith("CP", "t1", "checking");
    expect(api.comment.mock.calls[0][2]).toMatch(/diff-size/);
    expect(api.comment.mock.calls[0][2]).toMatch(/900 lines/);
    expect(api.comment.mock.calls[0][2]).toMatch(/cp-158\/worker/);
  });

  it("posts a note scrubbed, and leaves the task where it is (BP-795)", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).noted(task, "removed ghp_0123456789abcdefghijABCDEFGHIJ012345.test.js");

    expect(api.setStatus).not.toHaveBeenCalled();
    expect(api.release).not.toHaveBeenCalled();
    expect(api.comment.mock.calls[0][2]).toMatch(/^removed /);
    expect(api.comment.mock.calls[0][2]).not.toContain("ghp_0123456789");
  });

  it("releases through the release endpoint so the attempt is given back", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).released(task, "usage limit reached");

    expect(api.release).toHaveBeenCalledWith("CP", "t1");
    expect(api.setStatus).not.toHaveBeenCalled();
    expect(api.comment.mock.calls[0][2]).toMatch(/usage limit reached/);
  });

  // BP-1278
  it("explains a stopped run first, then ends that run by its id", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).stopped(task, "Ann", "What it had committed is on the branch `x`.");

    expect(api.comment).toHaveBeenCalledWith("CP", "t1", "The run was stopped by Ann.\n\nWhat it had committed is on the branch `x`.");
    expect(api.release).toHaveBeenCalledWith("CP", "t1", { stoppedRun: task.runId });
    expect(api.comment.mock.invocationCallOrder[0]).toBeLessThan(api.release.mock.invocationCallOrder[0]);
    expect(api.setStatus).not.toHaveBeenCalled();
  });

  it("posts no secret that the reason for a failed push carried", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).stopped(task, "Ann", "could not be pushed: https://x:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com");

    expect(api.comment.mock.calls[0][2]).toContain("could not be pushed");
    expect(api.comment.mock.calls[0][2]).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("queues the ending of a stopped run, with its id, when the board does not answer", async () => {
    const api = apiSpy();
    api.release.mockRejectedValue(new Error("offline"));
    const outbox = { add: vi.fn(), flush: vi.fn(), pending: () => 0 };
    await createReporter(api, statuses, vi.fn(), outbox).stopped(task, "Ann", "Nothing had been committed.");

    expect(outbox.add).toHaveBeenCalledWith({ kind: "release", projectId: "CP", taskId: "t1", refund: true, stoppedRun: task.runId });
  });

  it("requeues a crashed run through the release endpoint, charging the attempt", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).requeued(task, "the run timed out");

    expect(api.release).toHaveBeenCalledWith("CP", "t1", { refund: false });
    expect(api.setStatus).not.toHaveBeenCalled();
    expect(api.comment.mock.calls[0][2]).toMatch(/the run timed out/);
  });

  // BP-1278: a task whose run was stopped meanwhile, or whose attempts ran out, goes to review instead
  it.each([
    ["released", "The worker stopped working on the task: the run timed out"],
    ["requeued", "The run failed.\n\nthe run timed out"],
  ] as const)("says only what the worker did when a run is %s, because the board or a person decides where the task goes", async (ending, said) => {
    const api = apiSpy();
    await createReporter(api, statuses)[ending]({ ...task, attempts: 0 }, "the run timed out");

    expect(api.comment.mock.calls[0][2]).toBe(said);
  });

  it("says which attempt failed when it requeues, so a board reader can see them climb", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).requeued({ ...task, attempts: 2 }, "the run timed out");

    expect(api.comment.mock.calls[0][2]).toMatch(/attempt 2/);
  });

  it("survives a release endpoint that rejects a requeue", async () => {
    const api = apiSpy();
    api.release.mockRejectedValue(new Error("503"));

    await expect(
      createReporter(api, statuses, vi.fn()).requeued(task, "the run timed out")
    ).resolves.toBeUndefined();
  });

  it("closes a merged task in the board's done column with the PR url", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).merged(task, "https://github.com/x/y/pull/7", "added the thing");

    expect(api.setStatus).toHaveBeenCalledWith("CP", "t1", "shipped");
    expect(api.comment.mock.calls[0][2]).toMatch(/pull\/7/);
    expect(api.comment.mock.calls[0][2]).toMatch(/added the thing/);
  });

  it("leaves a delivered task in review, saying the worker did not merge it", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).delivered(task, "https://github.com/x/y/pull/7", "added the thing");

    expect(api.setStatus).toHaveBeenCalledWith("CP", "t1", "checking");
    expect(api.comment.mock.calls[0][2]).toMatch(/did not merge it/);
  });

  it("says auto-merge is armed when the Merge step queued the pull request (BP-1127)", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).delivered(task, "https://github.com/x/y/pull/7", "added the thing", true);

    expect(api.setStatus).toHaveBeenCalledWith("CP", "t1", "checking");
    expect(api.comment.mock.calls[0][2]).toMatch(/auto-merge armed/);
    expect(api.comment.mock.calls[0][2]).not.toMatch(/did not merge it/);
  });

  // BP-1128: nothing else ever moves this task once the run has ended
  it("watches a queued pull request, and only a queued one, from the review column it reported into", async () => {
    const added: QueuedMerge[] = [];
    const merges = { add: (entry: QueuedMerge) => added.push(entry), list: () => added, replace: vi.fn(), remove: vi.fn() };
    const api = apiSpy();
    const watchedBeforeTheComment: number[] = [];
    api.comment.mockImplementation(async () => void watchedBeforeTheComment.push(added.length));
    const reporter = createReporter(api, statuses, vi.fn(), undefined, new Map(), merges);

    await reporter.delivered(task, "https://github.com/x/y/pull/7, https://github.com/x/z/pull/8", "s", true);
    await reporter.delivered(task, "https://github.com/x/y/pull/9", "s");

    expect(added).toEqual([
      expect.objectContaining({
        projectId: "CP",
        taskId: "t1",
        runId: task.runId,
        prUrls: ["https://github.com/x/y/pull/7", "https://github.com/x/z/pull/8"],
        review: "checking",
        done: "shipped",
      }),
    ]);
    // Recorded before the report, so a stop while the board is slow cannot lose it
    expect(watchedBeforeTheComment[0]).toBe(1);
  });

  // The url is not free text and so does not go through safeText, which made it a path around the
  // one place everything else is scrubbed. delivery.ts builds it from gh output with a regex that
  // admits userinfo, so a credential-bearing remote publishes its token permanently.
  it("redacts a credential the PR url carries in its userinfo", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).merged(
      task,
      "https://x-access-token:ghp_0123456789abcdefghijABCDEFGHIJ012345@github.com/o/r/pull/7",
      "done"
    );

    const body = api.comment.mock.calls[0][2];
    expect(body).not.toContain("ghp_0123456789");
    expect(body).not.toContain("x-access-token");
    expect(body).toContain("github.com/o/r/pull/7");
  });

  it("comments before it moves the task, so the reason survives a failed status update", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).merged(task, "https://x/pull/7", "done");

    expect(api.comment.mock.invocationCallOrder[0]).toBeLessThan(api.setStatus.mock.invocationCallOrder[0]);
  });

  it("comments before it releases, so the reason survives a failed release", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).released(task, "usage limit reached");

    expect(api.comment.mock.invocationCallOrder[0]).toBeLessThan(api.release.mock.invocationCallOrder[0]);
  });

  it("comments even when the status update fails, so nothing is silently lost", async () => {
    const api = apiSpy();
    api.setStatus.mockRejectedValue(new Error("boom"));
    await expect(createReporter(api, statuses, vi.fn()).blocked(task, "x")).resolves.toBeUndefined();
    expect(api.comment).toHaveBeenCalled();
  });

  it("still moves the task when the comment fails", async () => {
    const api = apiSpy();
    api.comment.mockRejectedValue(new Error("boom"));
    await expect(createReporter(api, statuses, vi.fn()).blocked(task, "x")).resolves.toBeUndefined();
    expect(api.setStatus).toHaveBeenCalledWith("CP", "t1", "checking", { endedWithQuestion: true });
  });

  it("survives an api client that throws synchronously", async () => {
    const api = apiSpy();
    api.comment.mockImplementation(() => {
      throw new Error("no fetch");
    });
    api.setStatus.mockImplementation(() => {
      throw new Error("no fetch");
    });
    await expect(createReporter(api, statuses, vi.fn()).merged(task, "url", "s")).resolves.toBeUndefined();
  });

  it("survives a release endpoint that throws synchronously", async () => {
    const api = apiSpy();
    api.release.mockImplementation(() => {
      throw new Error("no fetch");
    });
    await expect(createReporter(api, statuses, vi.fn()).released(task, "usage limit reached")).resolves.toBeUndefined();
  });

  it("logs to stderr by default so an unattended run leaves a trace", async () => {
    const api = apiSpy();
    api.setStatus.mockRejectedValue(new Error("board is down"));
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});

    await createReporter(api, statuses).blocked(task, "x");

    expect(stderr).toHaveBeenCalledTimes(1);
    stderr.mockRestore();
  });

  it("logs a swallowed reporting failure instead of failing silently", async () => {
    const api = apiSpy();
    api.setStatus.mockRejectedValue(new Error("board is down"));
    const log = vi.fn();

    await createReporter(api, statuses, log).blocked(task, "x");

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/CP-158/);
    expect(log.mock.calls[0][0]).toMatch(/checking/);
    expect(log.mock.calls[0][0]).toMatch(/board is down/);
  });

  it("logs a failed release instead of dropping the task silently", async () => {
    const api = apiSpy();
    api.release.mockRejectedValue(new Error("board is down"));
    const log = vi.fn();

    await createReporter(api, statuses, log).released(task, "usage limit reached");

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/CP-158/);
    expect(log.mock.calls[0][0]).toMatch(/board is down/);
  });

  it("caps an oversized agent-authored reason", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).blocked(task, "x".repeat(50_000));

    const body = api.comment.mock.calls[0][2];
    expect(body.length).toBeLessThan(3000);
    expect(body).toMatch(/truncated/);
  });

  it("caps an oversized agent-authored summary", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).merged(task, "https://x/pull/7", "y".repeat(50_000));

    expect(api.comment.mock.calls[0][2].length).toBeLessThan(3000);
  });

  it("does not repeat the release comment when the same task is released for the same reason", async () => {
    const api = apiSpy();
    const reporter = createReporter(api, statuses);

    await reporter.released(task, "usage limit reached");
    await reporter.released(task, "usage limit reached");

    expect(api.comment).toHaveBeenCalledTimes(1);
    expect(api.release).toHaveBeenCalledTimes(2);
  });

  // The reporter is built per run (pipeline.ts), so a dedupe that lives inside one can never fire
  // across runs — which is the only place it matters. A base that cannot be resolved recurs on
  // every poll: at the default 30 s that is ~120 identical comments an hour on one card, each
  // dispatching a webhook and a notification.
  it("does not repeat the release comment across runs, given the memory that outlives them", async () => {
    const api = apiSpy();
    const memory: ReleaseMemory = new Map();

    await createReporter(api, statuses, vi.fn(), undefined, memory).released(task, "no route to host");
    await createReporter(api, statuses, vi.fn(), undefined, memory).released(task, "no route to host");
    await createReporter(api, statuses, vi.fn(), undefined, memory).released(task, "no route to host");

    expect(api.comment).toHaveBeenCalledTimes(1);
    expect(api.release).toHaveBeenCalledTimes(3);
  });

  it("comments again across runs when the fault itself changes", async () => {
    const api = apiSpy();
    const memory: ReleaseMemory = new Map();

    await createReporter(api, statuses, vi.fn(), undefined, memory).released(task, "no route to host");
    await createReporter(api, statuses, vi.fn(), undefined, memory).released(task, "usage limit reached");

    expect(api.comment).toHaveBeenCalledTimes(2);
  });

  it("comments for every task released for the same reason, not just the first", async () => {
    const api = apiSpy();
    const reporter = createReporter(api, statuses);

    await reporter.released(task, "usage limit reached");
    await reporter.released({ ...task, taskId: "t2", taskKey: "CP-159" }, "usage limit reached");

    expect(api.comment).toHaveBeenCalledTimes(2);
    expect(api.comment.mock.calls[1][1]).toBe("t2");
  });

  it("retries the release comment when the first one never landed", async () => {
    const api = apiSpy();
    const reporter = createReporter(api, statuses, vi.fn());
    api.comment.mockRejectedValueOnce(new Error("board is down"));

    await reporter.released(task, "usage limit reached");
    await reporter.released(task, "usage limit reached");

    expect(api.comment).toHaveBeenCalledTimes(2);
  });

  it("comments again when a release reason changes", async () => {
    const api = apiSpy();
    const reporter = createReporter(api, statuses);

    await reporter.released(task, "usage limit reached");
    await reporter.released(task, "the run timed out");

    expect(api.comment).toHaveBeenCalledTimes(2);
  });

  it("comments again on a release that follows another outcome", async () => {
    const api = apiSpy();
    const reporter = createReporter(api, statuses);

    await reporter.released(task, "usage limit reached");
    await reporter.blocked(task, "ambiguous");
    await reporter.released(task, "usage limit reached");

    expect(api.comment).toHaveBeenCalledTimes(3);
  });

  // BP-1293
  it("gives the attempt back for a commit that could not be continued from, and holds no other task", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).startUnavailable(task, "it is a merge commit");

    expect(api.setStatus).toHaveBeenCalledWith("CP", "t1", "checking", { refundAttempt: true });
    const body = api.comment.mock.calls[0][2];
    expect(body).toMatch(/did not spend an attempt\.\n\nit is a merge commit$/);
  });

  it("says what is beside a refusal after the output that refused it, and not at its cost", async () => {
    const api = apiSpy();
    const output = `${"x".repeat(1900)} the failure itself`;
    await createReporter(api, statuses).gateRejected(task, "test-run", output, "bp-1/worker", "", `also ${"y".repeat(2500)} to the end`);

    const body = api.comment.mock.calls[0][2];
    expect(body).toContain(`${output}\n\`\`\`\n\nalso `);
    expect(body).toContain("to the end\n\nThe work is pushed");
  });

  it("says what is the worker's own outside the block that holds the agent's", async () => {
    const api = apiSpy();
    const reporter = createReporter(api, statuses);
    await reporter.blocked(task, "Which one?\n1. Postgres\n2. `db/schema.sql`", "\n\nThe worktree is kept at `/wt`.");
    await reporter.gateRejected(task, "review", "no test", "bp-1/worker", "", "1 of these fails on base too.", "In web:");

    expect(api.comment.mock.calls.map(([, , body]) => body)).toEqual([
      "The execution worker stopped: the agent reported it could not finish.\n\n```question\nWhich one?\n1. Postgres\n2. `db/schema.sql`\n```\n\nThe worktree is kept at `/wt`.",
      "The execution worker blocked the merge at the **review** gate.\n\nIn web:\n\n```question\nno test\n```\n\n1 of these fails on base too.\n\nThe work is pushed to `bp-1/worker` for inspection.",
    ]);
  });

  it("writes no empty block where an agent gave no reason", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).blocked(task, " \u200b\n");

    expect(api.comment.mock.calls[0][2]).toBe("The execution worker stopped: the agent reported it could not finish.");
  });

  it("cuts a long reason inside its block, and says so outside it", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).blocked(task, `${"x".repeat(1999)}\u{1f600}${"`".repeat(50)}`, "Kept.");

    expect(api.comment.mock.calls[0][2]).toBe(
      `The execution worker stopped: the agent reported it could not finish.\n\n\`\`\`question\n${"x".repeat(1999)}\n\`\`\`\n\n[truncated to 2000 characters]\n\nKept.`
    );
  });

  it("lists what was refused and repaired on the way after a long summary, and nothing where nothing was", async () => {
    const api = apiSpy();
    const reporter = createReporter(api, statuses);
    await reporter.delivered(task, "https://x/pull/7", "s".repeat(5_000), false, ["**review**: no", "**build**: ghp_0123456789abcdefghijABCDEFGHIJ012345"]);
    await reporter.merged(task, "https://x/pull/7", "did it", ["**review**: no"]);
    await reporter.delivered(task, "https://x/pull/7", "did it");

    const [delivered, merged, plain] = api.comment.mock.calls.map(([, , body]) => body);
    expect(delivered.endsWith("\n\nRefused earlier in this run, and repaired:\n\n- **review**: no\n- **build**: [redacted]")).toBe(true);
    expect(merged.endsWith("did it\n\nRefused earlier in this run, and repaired:\n\n- **review**: no")).toBe(true);
    expect(plain.endsWith("did it")).toBe(true);
  });

  it.each([
    ["a name whose end a scrub would take with what follows it", ["sends bp_session=", "![x](https://a.example/p.png)"], "` sends bp_session= `, ` ![x](https://a.example/p.png) `"],
    ["names with nothing to show", ["", "\u200b", "![x](https://a.example/p.png)"], "` ![x](https://a.example/p.png) `"],
  ])("shows the names of repaired tests as code: %s", async (_what, tests, shown) => {
    const api = apiSpy();
    const suite = { code: 1, tests, lines: null, fingerprint: "", lastLines: [] };
    const line = inOneLine({ gate: "Tests", verdict: { ok: false, reason: "the test suite failed (exit 1)", suite } });
    await createReporter(api, statuses).delivered(task, "https://x/pull/7", "did it", false, [line]);

    expect(api.comment.mock.calls[0][2].split("\n").at(-1)).toBe(`- **Tests**: the test suite failed (exit 1): ${shown}`);
  });

  describe("redOnBase", () => {
    const red: RedOnBase = { kind: "red-on-base", remote: "r", baseSha: "0123456789abcdef", tests: ["a > b"], lastLines: [], sincePassed: 1, entries: [] };

    it("says why on the task, then moves it to a person in the one write that gives the attempt back", async () => {
      const api = apiSpy();
      await createReporter(api, statuses).redOnBase(task, red, "main", "It is pushed.");

      expect(api.comment.mock.calls[0][2]).toBe(redOnBaseComment(red, "main", "It is pushed."));
      expect(api.setStatus.mock.calls).toEqual([["CP", "t1", "checking", { refundAttempt: true }]]);
      expect(api.release).not.toHaveBeenCalled();
      expect(api.comment.mock.invocationCallOrder[0]).toBeLessThan(api.setStatus.mock.invocationCallOrder[0]);
    });

    it("keeps what stands between two names that only together look like a secret", async () => {
      const api = apiSpy();
      const tests = ['sends "access_token": "', 'a name of more than twenty characters', 'reads "b"'];
      await createReporter(api, statuses).redOnBase(task, { ...red, tests }, "main", "It is pushed.");

      for (const name of tests) expect(api.comment.mock.calls[0][2]).toContain(`- \`${name}\``);
    });
  });

  describe("a settings fault", () => {
    const fault = "./bin/tst is named by a gate command, and this checkout has no such executable file";

    it("moves the task in the one write that gives the attempt back", async () => {
      const api = apiSpy();
      await createReporter(api, statuses).settingsFault(task, fault);

      expect(api.setStatus).toHaveBeenCalledTimes(1);
      expect(api.setStatus).toHaveBeenCalledWith("CP", "t1", "checking", { refundAttempt: true });
      expect(api.release).not.toHaveBeenCalled();
    });

    it("says why, that the others are held, and what lifts it", async () => {
      const api = apiSpy();
      await createReporter(api, statuses).settingsFault(task, fault);

      const body = api.comment.mock.calls[0][2];
      expect(body).toContain(fault);
      expect(body).toMatch(/did not spend an attempt/);
      expect(body).toMatch(/other tasks on this agent in their column/);
      expect(body).toMatch(/commands, repositories or base branch change, or the agent's gates do/);
      expect(body).toMatch(/within a day, or at once if the worker is restarted/);
      expect(body).not.toMatch(/on attempt/);
    });

    it("says so on the task before it moves it", async () => {
      const api = apiSpy();
      await createReporter(api, statuses).settingsFault(task, fault);

      expect(api.comment.mock.invocationCallOrder[0]).toBeLessThan(api.setStatus.mock.invocationCallOrder[0]);
    });

    it("forgets the release comment the task last had, as every other ending does", async () => {
      const api = apiSpy();
      const memory: ReleaseMemory = new Map([["t1", "an earlier reason"]]);
      await createReporter(api, statuses, vi.fn(), undefined, memory).settingsFault(task, fault);

      expect(memory.has("t1")).toBe(false);
    });

    it("keeps the refund when the status has to wait in the outbox", async () => {
      const api = apiSpy();
      api.setStatus.mockRejectedValueOnce(new Error("503"));
      const outbox = { add: vi.fn(), flush: vi.fn(), pending: vi.fn() };
      await createReporter(api, statuses, vi.fn(), outbox).settingsFault(task, fault);

      expect(outbox.add).toHaveBeenCalledWith({ kind: "status", projectId: "CP", taskId: "t1", status: "checking", refundAttempt: true });
    });

    it("scrubs what it quotes", async () => {
      const api = apiSpy();
      await createReporter(api, statuses).settingsFault(task, "ghp_0123456789abcdefghijABCDEFGHIJ012345 is not a program");

      expect(api.comment.mock.calls[0][2]).not.toContain("ghp_0123456789");
    });
  });

  it("names the attempt it gave up on without mangling the grammar", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).failed(task, "merge failed");

    expect(api.setStatus).toHaveBeenCalledWith("CP", "t1", "checking");
    expect(api.comment.mock.calls[0][2]).toMatch(/attempt 1\b/);
    expect(api.comment.mock.calls[0][2]).not.toMatch(/1 attempts/);
    expect(api.comment.mock.calls[0][2]).toMatch(/merge failed/);
  });

  it("omits the attempt count when the board did not report one", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).failed({ ...task, attempts: 0 }, "merge failed");

    expect(api.comment.mock.calls[0][2]).not.toMatch(/attempt 0/);
    expect(api.comment.mock.calls[0][2]).toMatch(/merge failed/);
  });
});

describe("reports the server refused", () => {
  function outboxSpy() {
    return { add: vi.fn(), flush: vi.fn(), pending: vi.fn().mockReturnValue(0) };
  }

  it("queues a merge comment the server would not take, so the task is not stranded", async () => {
    const api = apiSpy();
    api.comment.mockRejectedValue(new Error("502 Bad Gateway"));
    const outbox = outboxSpy();

    await createReporter(api, statuses, vi.fn(), outbox).merged(task, "https://x/pull/7", "did it");

    expect(outbox.add).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "comment", projectId: "CP", taskId: "t1" })
    );
  });

  it("queues the status move too, so the board catches up on both", async () => {
    const api = apiSpy();
    api.setStatus.mockRejectedValue(new Error("502"));
    const outbox = outboxSpy();

    await createReporter(api, statuses, vi.fn(), outbox).merged(task, "https://x/pull/7", "did it");

    expect(outbox.add).toHaveBeenCalledWith({
      kind: "status",
      projectId: "CP",
      taskId: "t1",
      status: "shipped",
    });
  });

  it("preserves the refund flag when a requeue cannot be delivered", async () => {
    const api = apiSpy();
    api.release.mockRejectedValue(new Error("503"));
    const outbox = outboxSpy();

    await createReporter(api, statuses, vi.fn(), outbox).requeued(task, "timed out");

    expect(outbox.add).toHaveBeenCalledWith({
      kind: "release",
      projectId: "CP",
      taskId: "t1",
      refund: false,
    });
  });

  it("marks a usage-limit release as refunding", async () => {
    const api = apiSpy();
    api.release.mockRejectedValue(new Error("503"));
    const outbox = outboxSpy();

    await createReporter(api, statuses, vi.fn(), outbox).released(task, "usage limit reached");

    expect(outbox.add).toHaveBeenCalledWith({
      kind: "release",
      projectId: "CP",
      taskId: "t1",
      refund: true,
    });
  });

  it("queues nothing when the server accepts the report", async () => {
    const outbox = outboxSpy();

    await createReporter(apiSpy(), statuses, vi.fn(), outbox).merged(task, "https://x/pull/7", "ok");

    expect(outbox.add).not.toHaveBeenCalled();
  });
});

describe("secrets in free text bound for the board", () => {
  const credential = `cpw_${"9f3c".repeat(16)}`;

  it("redacts a credential in a gate rejection and keeps the rest of the line", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).gateRejected(
      task,
      "build",
      `\`npm ci\` failed: ${credential} was rejected by the registry`,
      "cp-158/worker"
    );

    const body = api.comment.mock.calls[0][2];
    expect(body).not.toContain(credential);
    expect(body).toContain("`npm ci` failed: [redacted] was rejected by the registry");
    expect(body).toContain("build");
    expect(body).toContain("cp-158/worker");
  });

  it("redacts a credential the agent put in its blocked reason", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).blocked(task, `no access with ${credential}, need a new one`);

    const body = api.comment.mock.calls[0][2];
    expect(body).not.toContain(credential);
    expect(body).toContain("no access with [redacted], need a new one");
  });

  it("redacts the body it queues, so a replayed report does not publish the secret", async () => {
    const api = apiSpy();
    api.comment.mockRejectedValue(new Error("502"));
    const outbox = { add: vi.fn(), flush: vi.fn(), pending: vi.fn().mockReturnValue(0) };

    await createReporter(api, statuses, vi.fn(), outbox).merged(
      task,
      "https://x/pull/7",
      `pushed with ${credential}`
    );

    const op = outbox.add.mock.calls[0][0] as { body: string };
    expect(op.body).not.toContain(credential);
    expect(op.body).toContain("pushed with [redacted]");
  });

  it("redacts a secret straddling the truncation point instead of clipping it in half", async () => {
    const api = apiSpy();
    await createReporter(api, statuses).blocked(task, `${"x".repeat(1990)}${credential}`);

    const body = api.comment.mock.calls[0][2];
    expect(body).not.toContain("cpw_");
    expect(body).toContain("[redacted]");
  });
});

// BP-380 follow-up. Two tasks in an afternoon were refused by protected-paths, and both times the
// work the gate wanted a human to read existed only in a worktree on one machine. A patch in a
// comment executes nothing, so the reading can happen where the task is.
describe("a refusal that withholds the branch carries the change itself", () => {
  const body = (api: ReturnType<typeof apiSpy>) => api.comment.mock.calls[0][2];

  it("puts the refused patch in the comment", async () => {
    const api = apiSpy();

    await createReporter(api, statuses).gateRejected(
      task,
      "protected-paths",
      "the change touches files later steps execute (Dockerfile)",
      "",
      "diff --git a/Dockerfile b/Dockerfile\n-FROM node:20-slim\n+FROM node:22-slim\n"
    );

    expect(body(api)).toContain("```diff");
    expect(body(api)).toContain("+FROM node:22-slim");
  });

  it("keeps a patch that holds a fence of its own inside its block", async () => {
    const api = apiSpy();
    const patch = "diff --git a/README.md b/README.md\n+x\n```\n````\n+y";
    await createReporter(api, statuses).gateRejected(task, "protected-paths", "refused", "", patch);

    expect(body(api)).toMatch(/\n\n`{5}diff\n/);
    expect(body(api).endsWith(`${patch}\n\`\`\`\`\``)).toBe(true);
  });

  it("stays within what the board takes when every part is as long as it gets, each block closed", async () => {
    const api = apiSpy();
    const marks = "`".repeat(50_000);
    await createReporter(api, statuses).gateRejected(task, "protected-paths", marks, "", marks, inItsWords(marks), "In web:");

    expect(body(api).length).toBeLessThanOrEqual(20_000);
    const lines = body(api).split("\n");
    for (const tag of ["question", "diff"]) {
      for (const opening of lines.filter((line) => line.endsWith(`\`${tag}`))) expect(lines).toContain(opening.slice(0, -tag.length));
    }
    expect(lines.filter((line) => /^`+(question|diff)$/.test(line))).toHaveLength(3);
    expect(body(api)).toContain("[patch truncated]");
  });

  // A pushed branch is the better copy — it has history and can be checked out. Repeating it as a
  // patch would double every rejection comment for no reader's benefit.
  it("says nothing extra when the branch was pushed", async () => {
    const api = apiSpy();

    await createReporter(api, statuses).gateRejected(
      task,
      "build",
      "npm run build failed",
      "bp-1/x",
      "diff --git a/x b/x\n"
    );

    expect(body(api)).not.toContain("```diff");
    expect(body(api)).toContain("bp-1/x");
  });

  // The same redaction every other agent-authored string gets. A patch is the likeliest place for a
  // credential to appear, because it is the one thing quoted verbatim.
  it("redacts a secret the patch happens to carry", async () => {
    const api = apiSpy();

    await createReporter(api, statuses).gateRejected(
      task,
      "protected-paths",
      "refused",
      "",
      "diff --git a/.npmrc b/.npmrc\n+_authToken=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n"
    );

    expect(body(api)).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  // A board comment is not pushed, so it gets the .env rule a decision diff does not (BP-324)
  it("redacts a committed .env line in the patch", async () => {
    const api = apiSpy();

    await createReporter(api, statuses).gateRejected(
      task,
      "protected-paths",
      "refused",
      "",
      "diff --git a/.env b/.env\n+SMTP_PASS=hunter2-in-a-diff\n"
    );

    expect(body(api)).toContain("+SMTP_PASS=[redacted]");
    expect(body(api)).not.toContain("hunter2-in-a-diff");
  });
});
