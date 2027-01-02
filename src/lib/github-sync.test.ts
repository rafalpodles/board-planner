import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

/**
 * BP-443. The sync moved out of its route so a background tick could run the same code, and the
 * one thing that separates the two callers is asserted here: a tick has nobody to name, so it
 * refreshes what the badges show and moves no task between columns.
 */

const { fetchPullRequests, projectFind, taskFindOne, taskUpdateOne, taskFind, logActivity } =
  vi.hoisted(() => ({
    fetchPullRequests: vi.fn(),
    projectFind: vi.fn(),
    taskFindOne: vi.fn(),
    taskUpdateOne: vi.fn(),
    taskFind: vi.fn(),
    logActivity: vi.fn(),
  }));

const servedOrganisations = vi.hoisted(() => ({ list: null as null | { _id: unknown; digestHour?: number; timezone?: string }[] }));
vi.mock("@/lib/organisation-jobs", async () => {
  const { scoped } = await import("@/lib/db-scope");
  const { DEFAULT_ORGANISATION_ID } = await import("@/lib/organisation-field");
  return {
    stillServed: async () => true,
    forEachServedOrganisation: async (_job: string, work: (db: unknown, organisation: unknown) => Promise<void>) => {
      for (const organisation of servedOrganisations.list ?? [{ _id: DEFAULT_ORGANISATION_ID }]) await work(scoped(organisation._id as never), organisation);
    },
  };
});

const plan = vi.hoisted(() => ({ value: "free" as "free" | "pro" }));
const syncGithubDeployments = vi.hoisted(() => vi.fn());
vi.mock("@/lib/organisation", () => ({
  getOrganisation: async () => ({ _id: "o1", entitlements: { plan: plan.value, features: [] } }),
}));
vi.mock("@/lib/github-deployments", () => ({ syncGithubDeployments }));
const raiseBoardVersion = vi.hoisted(() => vi.fn());
vi.mock("@/lib/board-version", () => ({ raiseBoardVersion }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/encryption", () => ({ decryptSecret: (v: string) => `plain:${v}` }));
vi.mock("@/lib/activity", () => ({ logActivity }));
const projectUpdateOne = vi.hoisted(() => vi.fn(async () => ({ modifiedCount: 1 })));
vi.mock("@/models/project", () => ({ Project: { find: projectFind, updateOne: projectUpdateOne } }));
// `find` is the second pass BP-610 added: the tasks this round contradicts without visiting.
// Every test here drives a round whose matches are its whole story, so it answers with nothing.
const taskUpdateMany = vi.hoisted(() => vi.fn());
vi.mock("@/models/task", () => ({
  Task: { findOne: taskFindOne, updateOne: taskUpdateOne, updateMany: taskUpdateMany, find: taskFind },
}));
vi.mock("@/lib/github", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github")>()),
  fetchPullRequests,
}));

const { syncGithubPullRequests, syncGithubPullRequest, rereadPullRequest, githubSyncTick, syncTickMs } = await import("./github-sync");
const { GitHubRefused, GitHubRateLimited } = await import("@/lib/github");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { DEFAULT_ORGANISATION_ID } = await import("@/lib/organisation-field");
const db = scopedToDefaultOrganisation();

/** The history rows of one action. A link change writes rows too now, so "nothing was logged" has
 *  to name which nothing it means (BP-628). */
const rowsOf = (action: string) =>
  logActivity.mock.calls.filter((call: unknown[]) => call[4] === action);

/** Every action a round wrote a row for. Asserting this rather than one action keeps the old
 *  guarantee that nothing ELSE was logged either. */
const actionsLogged = () => logActivity.mock.calls.map((call: unknown[]) => call[4]).sort();

const project = (over: Record<string, unknown> = {}) => ({
  _id: "p1",
  key: "BP",
  formerKeys: [],
  repositoryUrl: "https://github.com/o/r",
  githubToken: "enc",
  columns: null,
  ...over,
});

// The fixture repository, so a stored link's address and a fetched pull request's agree — which
// is what the round compares now that it names what it saw by url (BP-631)
const prUrl = (number: number) => `https://github.com/o/r/pull/${number}`;

type Written = {
  $set: {
    linkedPRs: {
      $concatArrays: [
        { $filter: { cond: { $or?: [unknown, { $not: [{ $in: [unknown, string[]] }] }] } } },
        { $literal: Record<string, unknown>[] },
      ];
    };
  };
};

/** Each link write, read back out of the pipeline the route handed the database. */
const linkArgs = () =>
  taskUpdateOne.mock.calls.map(([filter, update]) => {
    const [stage] = update as Written[];
    const [keep, add] = stage.$set.linkedPRs.$concatArrays;
    return {
      id: (filter as { _id: string })._id,
      written: add.$literal.map((doc) => doc.number),
      // Read straight, with no fallback for a missing `$or`: `replaceProviderLinks` always
      // emits one, so the branch that guarded against its absence could never run and only hid
      // a shape change behind a `null` some assertion would have to interpret (found in review).
      seen: keep.$filter.cond.$or![1].$not[0].$in[1],
    };
  });

const openPR = {
  number: 1,
  title: "Some change",
  state: "open" as const,
  html_url: "https://github.com/o/r/pull/1",
  merged_at: null,
  head: { ref: "bp-5/x", sha: "abc123" },
  updated_at: "2026-08-01T00:00:00Z",
};

const mergedPR = {
  number: 1,
  title: "Some change",
  state: "closed" as const,
  html_url: "https://github.com/o/r/pull/1",
  merged_at: "2026-08-02T00:00:00Z",
  head: { ref: "bp-5/x" },
  updated_at: "2026-08-01T00:00:00Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  plan.value = "free";
  taskUpdateOne.mockResolvedValue({ modifiedCount: 1 });
  taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "in_review" });
  taskFind.mockResolvedValue([]);
  fetchPullRequests.mockResolvedValue([mergedPR]);
  projectFind.mockReturnValue({ lean: () => Promise.resolve([project()]) });
});

afterEach(() => vi.unstubAllGlobals());

describe("who asked, and what that earns", () => {
  it("moves a merged task out of review when a person asked", async () => {
    const result = await syncGithubPullRequests(db, project(), "u1");

    expect(result).toMatchObject({ ok: true, autoTransitioned: 1 });
    expect(logActivity).toHaveBeenCalledWith(
      db,
      "p1",
      "t1",
      "u1",
      "status_changed",
      "status",
      "in_review",
      "ready_to_test"
    );
  });

  it("moves a merged task only while no run holds it and it is not archived", async () => {
    await syncGithubPullRequests(db, project(), "u1");

    const moved = taskUpdateOne.mock.calls.find(([, update]) => update.$set?.status === "ready_to_test");
    expect(moved?.[0]).toMatchObject({ status: "in_review", "execution.runId": { $in: ["", null] }, archivedAt: null });
  });

  /**
   * The reason the background tick exists in this shape. A column change has an author in the
   * task's history, and a tick has no person to put there — so it refreshes the links and leaves
   * the pipeline to somebody who can be asked about it.
   */
  it("moves nothing, and records nothing, when nobody asked", async () => {
    const result = await syncGithubPullRequests(db, project(), null);

    expect(result).toMatchObject({ ok: true, autoTransitioned: 0 });
    expect(actionsLogged()).toEqual(["pr_linked"]);
    // The link row is written all the same, with no actor: the absence that stops a column change
    // being attributed is not a reason to leave the link change untraceable (BP-628, BP-632)
    expect(rowsOf("pr_linked")).toEqual([
      [db, "p1", "t1", null, "pr_linked", "linkedPRs", "", "https://github.com/o/r/pull/1"],
    ]);
    // The status write is the one that must not happen; the link write still must
    expect(taskUpdateOne).toHaveBeenCalledTimes(1);
    expect(taskUpdateOne.mock.calls[0][0]).toMatchObject({ _id: "t1", organisation: DEFAULT_ORGANISATION_ID });
    // The control: the sync ran, so the silence above is the rule rather than an empty fetch
    expect(result).toMatchObject({ prsLinked: 1 });
  });
});

describe("a task that came to hold something newer about the pull request (BP-1253)", () => {
  it("records no link the write was refused, and still moves the merged task", async () => {
    taskUpdateOne.mockImplementation(async (_filter: unknown, update: unknown) => ({ matchedCount: Array.isArray(update) ? 0 : 1, modifiedCount: Array.isArray(update) ? 0 : 1 }));
    const result = await syncGithubPullRequests(db, project(), "u1");

    expect(rowsOf("pr_linked")).toEqual([]);
    expect(actionsLogged()).toEqual(["status_changed"]);
    expect(result).toMatchObject({ tasksWritten: 0, prsLinked: 1, autoTransitioned: 1 });
  });
});

describe("what the sync refuses before it reaches the network", () => {
  it("refuses a project with no token", async () => {
    expect(await syncGithubPullRequests(db, project({ githubToken: "" }), "u1")).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(fetchPullRequests).not.toHaveBeenCalled();
  });

  it("refuses a repository that is not GitHub's", async () => {
    const result = await syncGithubPullRequests(
      db,
      project({ repositoryUrl: "https://gitlab.com/o/r" }),
      "u1"
    );

    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(fetchPullRequests).not.toHaveBeenCalled();
  });
});

describe("the background tick", () => {
  it("asks only about projects that have a token to ask with", async () => {
    await githubSyncTick();

    expect(projectFind.mock.calls[0][0]).toEqual({
      githubToken: { $nin: [null, ""] },
      "githubConnection.rejectedAt": null,
      organisation: DEFAULT_ORGANISATION_ID,
    });
  });

  it("raises the version of a board whose links it changed, once, and of no other (BP-1248)", async () => {
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "in_review", linkedPRs: [] });
    await githubSyncTick();
    expect(raiseBoardVersion.mock.calls).toEqual([[db, "p1"]]);

    fetchPullRequests.mockResolvedValue([]);
    await githubSyncTick();
    expect(raiseBoardVersion).toHaveBeenCalledTimes(1);
  });

  // One unreachable repository must not cost every other board its refresh
  it("keeps going after a project GitHub will not answer about", async () => {
    projectFind.mockReturnValue({
      lean: () => Promise.resolve([project({ _id: "p1", key: "AA" }), project({ _id: "p2", key: "BB" })]),
    });
    fetchPullRequests.mockRejectedValueOnce(new Error("502 from GitHub"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await githubSyncTick();

    expect(fetchPullRequests).toHaveBeenCalledTimes(2);
  });

  it("reads deployments only for an organisation with Insights, and after a project's pull requests failed too", async () => {
    projectFind.mockReturnValue({
      lean: () => Promise.resolve([project({ _id: "p1", key: "AA" }), project({ _id: "p2", key: "BB" })]),
    });
    fetchPullRequests.mockRejectedValueOnce(new Error("502 from GitHub"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    syncGithubDeployments.mockResolvedValue({ ran: true, requests: 1, inserted: 0, finished: 0 });

    plan.value = "free";
    await githubSyncTick();
    expect(syncGithubDeployments).not.toHaveBeenCalled();

    plan.value = "pro";
    await githubSyncTick();
    expect(syncGithubDeployments.mock.calls.map(([, p]) => (p as { key: string }).key)).toEqual(["AA", "BB"]);
    for (const field of ["deploymentSync", "deploymentEnvironment", "repositoryUrl", "githubToken"]) {
      expect(String(projectFind.mock.calls.at(-1)?.[1]).split(" ")).toContain(field);
    }
  });

  it("keeps going after one project's deployments fail", async () => {
    projectFind.mockReturnValue({
      lean: () => Promise.resolve([project({ _id: "p1", key: "AA" }), project({ _id: "p2", key: "BB" })]),
    });
    plan.value = "pro";
    syncGithubDeployments.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce({ ran: true, requests: 1, inserted: 0, finished: 0 });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await githubSyncTick();

    expect(syncGithubDeployments).toHaveBeenCalledTimes(2);
  });
});

describe("a token GitHub rejects (BP-1108)", () => {

  it("marks the project rejected, says so once without a stack, and reads no deployments for it", async () => {
    plan.value = "pro";
    fetchPullRequests.mockRejectedValue(new GitHubRefused(401));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await githubSyncTick();

    expect(projectUpdateOne).toHaveBeenCalledWith(
      { _id: "p1", githubToken: "enc", "githubConnection.rejectedAt": null, organisation: DEFAULT_ORGANISATION_ID },
      { $set: { "githubConnection.rejectedAt": expect.any(Date) } }
    );
    expect(warn.mock.calls).toEqual([["GitHub rejected the token of BP; its sync is paused until a new one is saved"]]);
    expect(error).not.toHaveBeenCalled();
    expect(syncGithubDeployments).not.toHaveBeenCalled();
  });

  it("stays silent when the project was already marked by an earlier sync", async () => {
    fetchPullRequests.mockRejectedValue(new GitHubRefused(401));
    projectUpdateOne.mockResolvedValueOnce({ modifiedCount: 0 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await githubSyncTick();

    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it("does not take a rate limit or another refusal for a dead token", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const refusal of [new GitHubRateLimited("limited", new Date()), new GitHubRefused(403), new GitHubRefused(404)]) {
      projectUpdateOne.mockClear();
      fetchPullRequests.mockRejectedValueOnce(refusal);

      await githubSyncTick();

      expect(projectUpdateOne).not.toHaveBeenCalled();
    }
    expect(error).toHaveBeenCalledTimes(3);
  });

  it("records what a sync that worked linked, which also lifts an earlier rejection", async () => {
    await syncGithubPullRequests(db, project(), "u1");

    expect(projectUpdateOne).toHaveBeenCalledWith(
      { _id: "p1", organisation: DEFAULT_ORGANISATION_ID },
      {
        $set: {
          "githubConnection.rejectedAt": null,
          "githubConnection.lastSyncAt": expect.any(Date),
          "githubConnection.lastSyncLinked": 1,
          "githubConnection.lastSyncTasks": 1,
        },
      }
    );
  });

  it("answers a person's sync with the rejection, not a network failure", async () => {
    fetchPullRequests.mockRejectedValue(new GitHubRefused(401));

    await expect(syncGithubPullRequests(db, project(), "u1")).rejects.toMatchObject({
      message: "GitHub rejected this project's token: it has expired or was revoked",
      firstSeen: true,
    });
  });
});

/**
 * `withChecks` answers `unknown` for an open pull request it did not ask about — past the cap, or
 * because the request failed — and `writeProviderLinks` replaces the whole array. Without carrying
 * the stored answer forward, a board with more than twenty open pull requests starves the same
 * ones on every tick and their badges read "?" for ever; one transient 502 does it to a single
 * badge.
 */
describe("an answer this sync could not get", () => {
  // The stored links below carry a `url`, which the schema requires and these fixtures used to
  // omit: `carryForward` matches on it since a repointed project's task can hold two links
  // wearing the same number (BP-631).
  const linkWritten = (): Record<string, unknown>[] => {
    const [stage] = taskUpdateOne.mock.calls[0][1] as {
      $set: { linkedPRs: { $concatArrays: [unknown, { $literal: Record<string, unknown>[] }] } };
    }[];
    return stage.$set.linkedPRs.$concatArrays[1].$literal;
  };

  /** The checks call fails, so `fetchChecks` answers `unknown`. */
  function githubRefusesChecks() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("/commits/")
          ? new Response("no", { status: 500 })
          : new Response(JSON.stringify({ state: "pending", statuses: [] }), { status: 200 })
      )
    );
  }

  beforeEach(() => {
    fetchPullRequests.mockResolvedValue([openPR]);
    githubRefusesChecks();
  });

  it("keeps what the last sync learned about the same commit", async () => {
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "todo",
      linkedPRs: [{ provider: "github", number: 1, url: prUrl(1), ci: "success", ciLabel: "e2e", headSha: "abc123" }],
    });

    await syncGithubPullRequests(db, project(), "u1");

    expect(linkWritten()[0]).toMatchObject({ ci: "success", ciLabel: "e2e", headSha: "abc123" });
  });

  it.each([
    ["the commit it is about", "abc123", { ci: "failure", ciLabel: "e2e", ciUrl: "https://ci.test/7" }],
    ["no other commit", "older", { ci: "unknown", ciLabel: null, ciUrl: null }],
  ])("keeps the failed check's page with %s", async (_which, headSha, kept) => {
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "todo",
      linkedPRs: [{ provider: "github", number: 1, url: prUrl(1), ci: "failure", ciLabel: "e2e", ciUrl: "https://ci.test/7", headSha }],
    });

    await syncGithubPullRequests(db, project(), "u1");

    expect(linkWritten()[0]).toMatchObject(kept);
  });

  // A different commit makes the old answer an answer about something else
  it("does not carry an answer forward onto a new commit", async () => {
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "todo",
      linkedPRs: [{ provider: "github", number: 1, url: prUrl(1), ci: "success", ciLabel: "e2e", headSha: "older" }],
    });

    await syncGithubPullRequests(db, project(), "u1");

    expect(linkWritten()[0]).toMatchObject({ ci: "unknown", ciLabel: null });
  });

  /**
   * `running` is not a state worth keeping. A pull request past the cap is never asked about again,
   * and GitHub does not touch a pull request's `updated_at` when a check run finishes — checks hang
   * off the commit — so a carried `running` would pulse "e2e running" for ever on a branch whose
   * build ended an hour ago.
   */
  it("does not pin a build that was merely running when we last looked", async () => {
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "todo",
      linkedPRs: [{ provider: "github", number: 1, url: prUrl(1), ci: "running", ciLabel: "e2e", headSha: "abc123" }],
    });

    await syncGithubPullRequests(db, project(), "u1");

    expect(linkWritten()[0]).toMatchObject({ ci: "unknown", ciLabel: null });
  });

  // The observed outcomes are kept, which is the whole point of carrying anything forward
  it("keeps the outcomes that had finished when we last looked", async () => {
    for (const ci of ["success", "failure"]) {
      vi.clearAllMocks();
      taskUpdateOne.mockResolvedValue({ modifiedCount: 1 });
      githubRefusesChecks();
      taskFindOne.mockResolvedValue({
        _id: "t1",
        taskNumber: 5,
        status: "todo",
        linkedPRs: [{ provider: "github", number: 1, url: prUrl(1), ci, ciLabel: "e2e", headSha: "abc123" }],
      });

      await syncGithubPullRequests(db, project(), "u1");

      expect(linkWritten()[0], ci).toMatchObject({ ci });
    }
  });

  /**
   * `none` is not an outcome, it is the absence of one — and carried, it is byte-identical to a
   * pull request that genuinely has no CI. A build that started after the first sync and then
   * failed would read as a plain "open" badge for ever, with nothing on screen to suggest looking
   * again, and `unchanged` would make that stable as well as wrong. The docstring above the set
   * said "finished" while the set said otherwise.
   */
  it("does not carry 'nothing had started yet' forward as if it were news", async () => {
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "todo",
      linkedPRs: [{ provider: "github", number: 1, url: prUrl(1), ci: "none", ciLabel: null, headSha: "abc123" }],
    });

    await syncGithubPullRequests(db, project(), "u1");

    expect(linkWritten()[0]).toMatchObject({ ci: "unknown" });
  });

  /**
   * Since BP-631 a repointed project's task holds both repositories' links, and two of them can
   * wear the same number. Matched on the number, the answer stored for the OTHER repository's #1
   * is what this finds — and `headSha` is the only thing that refused it, so a stored answer with
   * a matching commit would have been carried onto a different pull request (found in review).
   */
  it("does not carry an answer stored for another repository's same number", async () => {
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "todo",
      linkedPRs: [
        {
          provider: "github",
          number: 1,
          url: "https://github.com/o/previous/pull/1",
          ci: "success",
          ciLabel: "e2e",
          headSha: "abc123",
        },
      ],
    });

    await syncGithubPullRequests(db, project(), "u1");

    expect(linkWritten()[0]).toMatchObject({ ci: "unknown", ciLabel: null });
  });

  it("says unknown when there was never an answer to keep", async () => {
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "todo", linkedPRs: [] });

    await syncGithubPullRequests(db, project(), "u1");

    expect(linkWritten()[0]).toMatchObject({ ci: "unknown" });
  });

  // The control: a sync that CAN ask overwrites the stored answer, which is the whole point of it
  it("still replaces a stored answer when GitHub does answer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        new Response(
          JSON.stringify(
            String(url).includes("/check-runs")
              ? { check_runs: [{ name: "unit", status: "completed", conclusion: "failure" }] }
              : { state: "pending", statuses: [] }
          ),
          { status: 200 }
        )
      )
    );
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "todo",
      linkedPRs: [
        { provider: "github", number: 1, url: prUrl(1), ci: "failure", ciLabel: "e2e", ciUrl: "https://ci.test/7", headSha: "abc123" },
      ],
    });

    await syncGithubPullRequests(db, project(), "u1");

    expect(linkWritten()[0]).toMatchObject({ ci: "failure", ciLabel: "unit", ciUrl: null });
  });
});

describe("which task a refresh may move", () => {
  beforeEach(() => {
    fetchPullRequests.mockResolvedValue([mergedPR]);
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "in_review", linkedPRs: [] });
  });

  it("moves the task the person is looking at", async () => {
    expect(await syncGithubPullRequests(db, project(), "u1", 5)).toMatchObject({ autoTransitioned: 1 });
  });

  // The button says "Refresh PR status"; moving somebody else's task under your name is not that
  it("leaves every other task where it is", async () => {
    const result = await syncGithubPullRequests(db, project(), "u1", 999);

    expect(result).toMatchObject({ autoTransitioned: 0, prsLinked: 1 });
    expect(actionsLogged()).toEqual(["pr_linked"]);
  });

  // Project settings' own Sync sends no task number and keeps the behaviour it always had
  it("moves every eligible task when no task is named", async () => {
    expect(await syncGithubPullRequests(db, project(), "u1")).toMatchObject({ autoTransitioned: 1 });
  });
});

/**
 * A board that renamed its columns opts out of the transition, which BP-429 pinned — except the
 * fixture it used sat in a renamed column, so `task.status === "in_review"` refused first and the
 * destination guard was never reached. This is the same task IN review on a board with no
 * `ready_to_test`, which is the only shape that reaches it.
 */
describe("a board with nowhere to move the task to", () => {
  it("transitions nothing when the destination column does not exist", async () => {
    fetchPullRequests.mockResolvedValue([mergedPR]);
    projectFind.mockReturnValue({ lean: () => Promise.resolve([project()]) });
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "in_review", linkedPRs: [] });

    const withoutTheColumn = project({
      columns: [
        { id: "todo", label: "To do", color: "#000", role: "backlog", order: 0 },
        { id: "in_review", label: "In review", color: "#000", role: "review", order: 1 },
        { id: "shipped", label: "Shipped", color: "#000", role: "done", order: 2 },
      ],
    });

    const result = await syncGithubPullRequests(db, withoutTheColumn, "u1");

    expect(result).toMatchObject({ autoTransitioned: 0, prsLinked: 1 });
    expect(actionsLogged()).toEqual(["pr_linked"]);
  });
});

/**
 * CLAUDE.md documents `0` as the operator's off switch. A value that is not a number used to read
 * as NaN and silently never start, which is indistinguishable from a sync that is working.
 */
/**
 * `getTime()` on an Invalid Date is `NaN`, which `JSON.stringify` writes as `null` — the same as an
 * absent date and the same as every other Invalid Date, so two different malformed dates would
 * compare equal for ever.
 */
describe("a date that is not a date", () => {
  /**
   * Against an **absent** date, not a valid one. `getTime()` on an Invalid Date is `NaN`, which
   * `JSON.stringify` writes as `null` — exactly how an absent date is written. Comparing it to a
   * real date differs either way and proves nothing; the first version of this test did that and
   * stayed green against the collapse it was written for.
   */
  it("does not compare equal to an absent one", async () => {
    // The fetched pull request is open, so its mergedAt is genuinely null
    fetchPullRequests.mockResolvedValue([openPR]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        new Response(
          JSON.stringify(
            String(url).includes("/check-runs")
              ? { total_count: 0, check_runs: [] }
              : { state: "pending", statuses: [] }
          ),
          { status: 200 }
        )
      )
    );
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "done",
      linkedPRs: [
        {
          provider: "github",
          number: 1,
          title: "Some change",
          state: "open",
          url: "https://github.com/o/r/pull/1",
          // The only difference from what the sync will produce
          mergedAt: new Date("not a date"),
          updatedAt: new Date("2026-08-01T00:00:00Z"),
          ci: "none",
          ciLabel: null,
          headSha: "abc123",
          ciReadAt: new Date("2026-08-01T00:05:00Z"),
        },
      ],
    });

    expect(await syncGithubPullRequests(db, project(), "u1")).toMatchObject({ tasksWritten: 1 });
  });
});

describe("how often the background sync runs", () => {
  it("defaults when unset", () => {
    expect(syncTickMs(undefined)).toBe(300000);
    expect(syncTickMs("")).toBe(300000);
  });

  it("takes a number of milliseconds", () => {
    expect(syncTickMs("600000")).toBe(600000);
  });

  it("is off at zero, which is the documented switch", () => {
    expect(syncTickMs("0")).toBe(0);
  });

  /**
   * "Off" and "already running" used to be the same `0`, so a second `register()` — which
   * `next dev` does on reload — logged that the sync was switched off while it was running.
   */
  it("tells being off apart from having already started", async () => {
    vi.resetModules();
    vi.stubEnv("GITHUB_SYNC_TICK_MS", "0");
    const off = await import("./github-sync");
    expect(off.startGithubSyncScheduler()).toEqual({ started: false, reason: "off" });

    vi.resetModules();
    vi.stubEnv("GITHUB_SYNC_TICK_MS", "600000");
    const on = await import("./github-sync");
    expect(on.startGithubSyncScheduler()).toEqual({ started: true, tickMs: 600000 });
    expect(on.startGithubSyncScheduler()).toEqual({
      started: false,
      reason: "already running",
    });
    vi.unstubAllEnvs();
  });

  it("falls back loudly rather than silently never starting", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(syncTickMs("5m")).toBe(300000);
    expect(syncTickMs("-1")).toBe(300000);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  // This spends somebody else's rate limit; a fumbled 50 would burn a token's hour in an afternoon
  it("will not go below a minute", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(syncTickMs("50")).toBe(60000);
  });
});

/**
 * `taskSchema` has `timestamps: true`, and Mongoose appends `$set: { updatedAt: now }` to a
 * pipeline update. An unconditional write therefore moved every task with a pull request to "just
 * now" every five minutes — and the dashboard reads `updatedAt` on a done task as the date it was
 * finished, so work closed weeks ago reported as finished this week for as long as its merged pull
 * request stayed in GitHub's recently-closed window.
 */
describe("a pull request that names several tasks (BP-635)", () => {
  const family = { ...openPR, head: { ref: "bp-5/family", sha: "abc123" }, title: "fix: a family (BP-5, BP-6, BP-7)" };
  const task = (taskNumber: number, over: Record<string, unknown> = {}) => ({
    _id: `t${taskNumber}`,
    taskNumber,
    status: "todo",
    linkedPRs: [],
    ...over,
  });
  const link = {
    provider: "github",
    number: 1,
    title: family.title,
    state: "open",
    url: prUrl(1),
    mergedAt: null,
    updatedAt: new Date(family.updated_at),
    ci: "none",
    ciLabel: null,
    headSha: "abc123",
    headBranch: "bp-5/family",
    ciReadAt: new Date("2026-08-01T00:05:00Z"),
  };

  beforeEach(() => {
    fetchPullRequests.mockResolvedValue([family]);
    taskFindOne.mockImplementation(async ({ taskNumber }: { taskNumber: number }) => task(taskNumber));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ state: "pending", statuses: [] }), { status: 200 }))
    );
  });

  it("links it to each of them and counts it once", async () => {
    const result = await syncGithubPullRequests(db, project(), "u1");

    expect(linkArgs().map((write) => write.id).sort()).toEqual(["t5", "t6", "t7"]);
    expect(linkArgs().every((write) => write.written.length === 1 && write.written[0] === 1)).toBe(true);
    expect(result).toMatchObject({ prsFound: 1, prsLinked: 1, tasksLinked: 3, tasksWritten: 3 });
  });

  it("links the tasks that exist when a key names one that does not", async () => {
    taskFindOne.mockImplementation(async ({ taskNumber }: { taskNumber: number }) =>
      taskNumber === 6 ? null : task(taskNumber)
    );

    const result = await syncGithubPullRequests(db, project(), "u1");

    expect(linkArgs().map((write) => write.id).sort()).toEqual(["t5", "t7"]);
    expect(result).toMatchObject({ prsLinked: 1, tasksLinked: 2 });
  });

  it("unlinks only the task whose key left the title", async () => {
    fetchPullRequests.mockResolvedValue([{ ...family, title: "fix: a family (BP-5)" }]);
    taskFindOne.mockImplementation(async ({ taskNumber }: { taskNumber: number }) =>
      task(taskNumber, { linkedPRs: [{ ...link, title: "fix: a family (BP-5)" }] })
    );
    taskFind.mockResolvedValue([task(6, { linkedPRs: [link] }), task(5, { linkedPRs: [link] })]);

    const result = await syncGithubPullRequests(db, project(), "u1");

    expect(linkArgs()).toHaveLength(1);
    expect(linkArgs()[0]).toMatchObject({ id: "t6", written: [] });
    expect(result).toMatchObject({ prsUnlinked: 1, tasksUnlinked: 1 });
  });

  it("moves every task it names out of review once merged", async () => {
    fetchPullRequests.mockResolvedValue([{ ...family, state: "closed", merged_at: "2026-08-02T00:00:00Z" }]);
    taskFindOne.mockImplementation(async ({ taskNumber }: { taskNumber: number }) =>
      task(taskNumber, { status: taskNumber === 7 ? "done" : "in_review" })
    );

    const result = await syncGithubPullRequests(db, project(), "u1");

    expect(result).toMatchObject({ autoTransitioned: 2 });
  });
});

describe("a sync that learned nothing", () => {
  const storedFrom = (over: Record<string, unknown> = {}) => ({
    provider: "github",
    number: 1,
    title: "Some change",
    state: "merged",
    url: "https://github.com/o/r/pull/1",
    mergedAt: new Date("2026-08-02T00:00:00Z"),
    updatedAt: new Date("2026-08-01T00:00:00Z"),
    ci: "none",
    ciLabel: null,
    headSha: null,
    ...over,
  });

  beforeEach(() => {
    fetchPullRequests.mockResolvedValue([mergedPR]);
  });

  it("writes nothing, so the task's own updatedAt does not move", async () => {
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "done",
      linkedPRs: [storedFrom()],
    });

    const result = await syncGithubPullRequests(db, project(), "u1");

    expect(result).toMatchObject({ tasksWritten: 0 });
    expect(taskUpdateOne).not.toHaveBeenCalled();
    // Still counted as found: the sync did its job, it simply had nothing new to store
    expect(result).toMatchObject({ prsLinked: 1 });
  });

  // The control, and the half that must not be broken by the one above
  it("writes when anything about the pull request has changed", async () => {
    for (const change of [
      { number: 7 },
      { title: "Renamed on GitHub" },
      // On its own, not alongside `state`: the loop only ever moved the two together before
      { mergedAt: new Date("2020-01-01T00:00:00Z") },
      { state: "open", mergedAt: null },
      { ci: "failure" },
      { ciLabel: "e2e" },
      { ciUrl: "https://ci.test/7" },
      { headSha: "abc123" },
      { ciPassed: true },
      { ciReadAt: new Date("2026-08-02T00:05:00Z") },
      { baseBranch: "release" },
      { draft: true },
      { headRepository: "fork/r" },
      { url: "https://github.com/o/r/pull/2" },
      { updatedAt: new Date("2020-01-01T00:00:00Z") },
    ] as Record<string, unknown>[]) {
      vi.clearAllMocks();
      taskUpdateOne.mockResolvedValue({ modifiedCount: 1 });
      taskFindOne.mockResolvedValue({
        _id: "t1",
        taskNumber: 5,
        status: "done",
        linkedPRs: [storedFrom(change)],
      });

      const result = await syncGithubPullRequests(db, project(), "u1");

      expect(result, JSON.stringify(change)).toMatchObject({ tasksWritten: 1 });
    }
  });

  it("writes when a pull request appears or disappears", async () => {
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "done", linkedPRs: [] });

    expect(await syncGithubPullRequests(db, project(), "u1")).toMatchObject({ tasksWritten: 1 });
  });

  /**
   * `fetchPullRequests` concatenates the open page and the recently-closed page, which are ordered
   * differently, so a task with two linked pull requests genuinely does see them arrive in either
   * order between ticks. Without the sort on both sides that reads as a change, writes, and brings
   * back the `updatedAt` corruption this function exists to prevent — on exactly the tasks with the
   * most pull-request activity.
   *
   * Every other test here has one link, where `.sort()` is the identity and this is unfalsifiable.
   */
  it("is not fooled by the same two pull requests arriving the other way round", async () => {
    fetchPullRequests.mockResolvedValue([
      { ...mergedPR, number: 1 },
      { ...mergedPR, number: 2, html_url: "https://github.com/o/r/pull/2" },
    ]);
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "done",
      // Stored in the opposite order to the one the fetch returns
      linkedPRs: [
        storedFrom({ number: 2, url: "https://github.com/o/r/pull/2" }),
        storedFrom({ number: 1 }),
      ],
    });

    expect(await syncGithubPullRequests(db, project(), "u1")).toMatchObject({ tasksWritten: 0 });
  });

  // A GitLab link beside it is not this sync's business and must not make it look changed
  it("ignores the other provider's links when deciding", async () => {
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "done",
      linkedPRs: [storedFrom(), { provider: "gitlab", number: 9, title: "MR", state: "open", url: "u" }],
    });

    expect(await syncGithubPullRequests(db, project(), "u1")).toMatchObject({ tasksWritten: 0 });
  });
});

/**
 * BP-617 and BP-610, which are one rule seen from two sides: a fetch is a window, so a link the
 * round did not see is unknown and a link it saw and gave to somebody else is gone.
 *
 * The pipeline's *meaning* — which link survives the write — is asserted against a real database
 * in `e2e/pr-link-replacement.spec.ts`. What is pinned here is the decision this module takes: who
 * is written, who is visited, and what the operator is told.
 */
describe("what a round of the window may say about a link", () => {
  beforeEach(() => {
    fetchPullRequests.mockResolvedValue([openPR]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ state: "pending", statuses: [] }), { status: 200 }))
    );
  });

  it("hands the write every pull request the round saw, not only the ones it matched", async () => {
    // A second pull request in the fetch that belongs to no task at all: it is still a fact about
    // the round, and it is what makes a removal a fact rather than a guess.
    fetchPullRequests.mockResolvedValue([openPR, { ...openPR, number: 77, head: { ref: "chore/none", sha: "z" } }]);
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "todo", linkedPRs: [] });
    taskFind.mockResolvedValue([]);

    await syncGithubPullRequests(db, project(), "u1");

    expect(linkArgs()[0].seen?.slice().sort() ?? null).toEqual([prUrl(1), prUrl(77)].sort());
  });

  it("writes the branch of an open pull request once, and of a settled one not at all", async () => {
    const stored = { provider: "github", number: 1, title: "Some change", url: prUrl(1), updatedAt: new Date("2026-08-01T00:00:00Z"), ci: "none", ciLabel: null };
    const open = { ...stored, state: "open", mergedAt: null, headSha: "abc123", ciReadAt: new Date("2026-08-01T00:05:00Z") };
    const merged = { ...stored, state: "merged", mergedAt: new Date("2026-08-02T00:00:00Z"), headSha: null };
    for (const [pull, was, tasksWritten] of [[openPR, open, 1], [openPR, { ...open, headBranch: "bp-5/x" }, 0], [mergedPR, merged, 0]] as const) {
      fetchPullRequests.mockResolvedValue([pull]);
      taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "done", linkedPRs: [was] });
      expect(await syncGithubPullRequests(db, project(), "u1"), JSON.stringify(was)).toMatchObject({ tasksWritten });
    }
  });

  it("does not write a task whose only change would be keeping a link out of the window", async () => {
    // Task 5 holds 1 (this round's match, unchanged) and 9 (merged last quarter, out of window)
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "done",
      linkedPRs: [
        {
          provider: "github",
          number: 1,
          title: "Some change",
          state: "open",
          url: "https://github.com/o/r/pull/1",
          mergedAt: null,
          updatedAt: new Date("2026-08-01T00:00:00Z"),
          ci: "none",
          ciLabel: null,
          headBranch: "bp-5/x",
          headSha: "abc123",
          ciReadAt: new Date("2026-08-01T00:05:00Z"),
        },
        {
          provider: "github",
          number: 9,
          title: "Older",
          state: "merged",
          url: "https://github.com/o/r/pull/9",
          mergedAt: new Date("2026-05-01T00:00:00Z"),
          updatedAt: new Date("2026-05-01T00:00:00Z"),
          ci: "none",
          ciLabel: null,
          headSha: null,
        },
      ],
    });
    taskFind.mockResolvedValue([]);

    const result = await syncGithubPullRequests(db, project(), "u1");

    // The out-of-window link is not in this round's docs, so a comparison against the docs alone
    // would call this changed and write every five minutes — moving `updatedAt` on a done task,
    // which is the corruption `unchanged` exists to prevent.
    expect(result).toMatchObject({ tasksWritten: 0, prsUnlinked: 0 });
    expect(taskUpdateOne).not.toHaveBeenCalled();
  });

  it("visits a task this round contradicts but never matched, and counts what it removed", async () => {
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "todo", linkedPRs: [] });
    // Pull request 1 used to be task 8's, and this round gave it to task 5
    taskFind.mockResolvedValue([
      {
        _id: "t8",
        taskNumber: 8,
        linkedPRs: [
          { provider: "github", number: 1, title: "Some change", state: "open", url: prUrl(1) },
          { provider: "github", number: 9, title: "Older", state: "merged", url: prUrl(9) },
        ],
      },
    ]);

    const result = await syncGithubPullRequests(db, project(), "u1");

    const pruned = linkArgs().find((call) => call.id === "t8");
    expect(pruned?.written).toEqual([]);
    expect(result).toMatchObject({ prsUnlinked: 1 });
  });

  it("leaves a task alone when the round contradicts nothing it holds", async () => {
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "todo", linkedPRs: [] });
    taskFind.mockResolvedValue([
      { _id: "t8", taskNumber: 8, linkedPRs: [{ provider: "github", number: 9, title: "Older", state: "merged", url: prUrl(9) }] },
    ]);

    const result = await syncGithubPullRequests(db, project(), "u1");

    expect(linkArgs().find((call) => call.id === "t8")).toBeUndefined();
    expect(result).toMatchObject({ prsUnlinked: 0 });
  });

  it("does not prune the task the round did match, from the second pass as well as the first", async () => {
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "todo", linkedPRs: [] });
    // The query is a database query, so a task in this round's grouping can come back from it too
    taskFind.mockResolvedValue([
      { _id: "t1", taskNumber: 5, linkedPRs: [{ provider: "github", number: 1, title: "x", state: "open", url: prUrl(1) }] },
    ]);

    await syncGithubPullRequests(db, project(), "u1");

    expect(linkArgs().filter((call) => call.id === "t1")).toHaveLength(1);
  });
});

/**
 * BP-631. A round's field of view is one repository's, and a number is only unique inside one —
 * so a project whose `repositoryUrl` has been repointed used to have the *old* repository's links
 * pruned by the new one's numbers, which is a real pull request deleted over a collision nothing
 * observed.
 */
describe("a project whose repository has moved", () => {
  beforeEach(() => {
    fetchPullRequests.mockResolvedValue([openPR]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ state: "pending", statuses: [] }), { status: 200 }))
    );
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "todo", linkedPRs: [] });
  });

  it("asks the database for the addresses it saw, not the numbers", async () => {
    taskFind.mockResolvedValue([]);

    await syncGithubPullRequests(db, project(), "u1");

    expect(taskFind.mock.calls[0][0]).toEqual({
      project: "p1",
      linkedPRs: {
        $elemMatch: { url: { $in: [prUrl(1)] }, provider: { $in: ["github", null] } },
      },
      organisation: DEFAULT_ORGANISATION_ID,
    });
  });

  it("leaves the previous repository's pull request number alone", async () => {
    // The query is scoped by url now, so this task would not come back from it at all — it is
    // answered here anyway, because a rule that only holds while the query narrows correctly is
    // one bad projection away from deleting the link again.
    taskFind.mockResolvedValue([
      {
        _id: "t8",
        taskNumber: 8,
        linkedPRs: [
          {
            provider: "github",
            number: 1,
            title: "Opened before the move",
            state: "open",
            url: "https://github.com/o/previous/pull/1",
          },
        ],
      },
    ]);

    const result = await syncGithubPullRequests(db, project(), "u1");

    expect(taskUpdateOne.mock.calls.find(([filter]) => filter._id === "t8")).toBeUndefined();
    expect(result).toMatchObject({ prsUnlinked: 0 });
    // The control: the round did reach its own task and wrote its link, so the silence above is
    // the rule rather than a sync that did nothing
    expect(result).toMatchObject({ prsLinked: 1, tasksWritten: 1 });
  });

  /**
   * The other side of the same coin, and the reason the round claims the project's own spelling as
   * well as GitHub's. A renamed repository answers through a redirect under its NEW name while the
   * project still names the old one, so the links already stored are addressed the old way — and
   * without this they would survive every later round beside their own replacement.
   */
  it("still prunes the old name's links after a rename", async () => {
    const renamed = project({ repositoryUrl: "https://github.com/o/before-the-rename" });
    taskFind.mockResolvedValue([
      {
        _id: "t8",
        taskNumber: 8,
        linkedPRs: [
          {
            provider: "github",
            number: 1,
            title: "Stored under the old name",
            state: "open",
            url: "https://github.com/o/before-the-rename/pull/1",
          },
        ],
      },
    ]);

    const result = await syncGithubPullRequests(db, renamed, "u1");

    expect(taskUpdateOne.mock.calls.find(([filter]) => filter._id === "t8")).toBeDefined();
    expect(result).toMatchObject({ prsUnlinked: 1 });
  });
});

/**
 * BP-628 and BP-632. `updatedAt` stopped moving on a link change (BP-627), no webhook fires from
 * either sync route, and the toast reaches nobody on a scheduler tick — so a link arriving on a
 * task, or leaving it, left no trace anywhere a person could look.
 */
describe("what a link change leaves behind", () => {
  beforeEach(() => {
    fetchPullRequests.mockResolvedValue([openPR]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ state: "pending", statuses: [] }), { status: 200 }))
    );
  });

  it("writes a row on the task the round took a link off, with no actor on a tick", async () => {
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "todo", linkedPRs: [] });
    taskFind.mockResolvedValue([
      {
        _id: "t8",
        taskNumber: 8,
        linkedPRs: [
          { provider: "github", number: 1, title: "Was task 8's", state: "open", url: prUrl(1) },
        ],
      },
    ]);
    vi.spyOn(console, "info").mockImplementation(() => {});

    await githubSyncTick();

    expect(rowsOf("pr_unlinked")).toEqual([
      [db, "p1", "t8", null, "pr_unlinked", "linkedPRs", prUrl(1), ""],
    ]);
  });

  // A round that only refreshed a badge changed no link, and a history of "the sync looked again"
  // is a history nobody can read
  it("writes nothing for a link the round re-matched to the same task", async () => {
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "todo",
      linkedPRs: [
        {
          provider: "github",
          number: 1,
          title: "Some change",
          state: "open",
          url: prUrl(1),
          mergedAt: null,
          updatedAt: new Date("2026-08-01T00:00:00Z"),
          ci: "none",
          ciLabel: null,
          // A different head commit, so the task IS written — what must stay silent is the row,
          // not the write
          headSha: "older",
        },
      ],
    });
    taskFind.mockResolvedValue([]);

    const result = await syncGithubPullRequests(db, project(), "u1");

    expect(result).toMatchObject({ tasksWritten: 1 });
    expect(rowsOf("pr_linked")).toEqual([]);
    expect(rowsOf("pr_unlinked")).toEqual([]);
  });

  it("says on the log what a scheduled round unlinked", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "todo", linkedPRs: [] });
    taskFind.mockResolvedValue([
      {
        _id: "t8",
        taskNumber: 8,
        linkedPRs: [
          { provider: "github", number: 1, title: "Was task 8's", state: "open", url: prUrl(1) },
        ],
      },
    ]);

    await githubSyncTick();

    // The count of tasks is the ones it took a link OFF, not every task the round rewrote —
    // most writes remove nothing, and a line that said otherwise would be a claim the numbers
    // beside it contradict
    expect(info).toHaveBeenCalledWith(
      "GitHub sync unlinked 1 pull request(s) from 1 task(s) on BP"
    );
  });

  it("says nothing at all when a round unlinked nothing", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    taskFindOne.mockResolvedValue({ _id: "t1", taskNumber: 5, status: "todo", linkedPRs: [] });
    taskFind.mockResolvedValue([]);

    await githubSyncTick();

    expect(info).not.toHaveBeenCalled();
  });
});

/**
 * The half of the rename BP-631 does not cover, pinned so that it is a decision rather than an
 * accident: once the project's own url has been changed to the new name too, a rename is
 * byte-identical to a repoint — same fetch, same setting — and the rule keeps both links.
 *
 * Which way to be wrong is the whole question. This way costs a visible duplicate badge that
 * redirects to the same pull request; the other way is the silent deletion of a link to a pull
 * request that still exists, which is the defect BP-631 was filed for.
 */
describe("a rename the project's own url has caught up with", () => {
  beforeEach(() => {
    fetchPullRequests.mockResolvedValue([openPR]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ state: "pending", statuses: [] }), { status: 200 }))
    );
    taskFind.mockResolvedValue([]);
  });

  it("keeps the old name's link beside the new one, and says nothing went", async () => {
    taskFindOne.mockResolvedValue({
      _id: "t1",
      taskNumber: 5,
      status: "todo",
      linkedPRs: [
        {
          provider: "github",
          number: 1,
          title: "Written before the rename",
          state: "open",
          url: "https://github.com/o/before-the-rename/pull/1",
        },
      ],
    });

    const result = await syncGithubPullRequests(db, project(), "u1");

    // The write keeps what it did not see. Both halves, because "written" alone would pass on a
    // round that had also contradicted the old link: the round's field of view does not contain
    // the address the old link wears, which is what leaves the filter no reason to drop it.
    expect(linkArgs()[0].written).toEqual([1]);
    expect(linkArgs()[0].seen).not.toContain("https://github.com/o/before-the-rename/pull/1");
    expect(result).toMatchObject({ prsUnlinked: 0 });
    expect(rowsOf("pr_unlinked")).toEqual([]);
    // And the row that IS written, because by address this is a link the task did not have
    expect(rowsOf("pr_linked")).toHaveLength(1);
  });
});

// BP-1068. A project that lists several repositories is synced in a round per repository
describe("a project that lists several repositories", () => {
  const several = (...urls: string[]) =>
    project({ repositoryUrl: urls[0], repositories: urls.map((url, i) => ({ _id: `r${i}`, url, name: "" })) });
  const fromRepo = (number: number, repo: string, branch = "bp-5/x") => ({
    ...openPR,
    number,
    html_url: `https://github.com/o/${repo}/pull/${number}`,
    head: { ref: branch, sha: `sha${number}` },
  });

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ state: "pending", statuses: [] }), { status: 200 })));
    taskFindOne.mockResolvedValue({ _id: "t5", taskNumber: 5, status: "todo", linkedPRs: [] });
  });

  it("asks each repository for its pull requests, and adds the answers up", async () => {
    fetchPullRequests.mockImplementation(async (_owner: string, repo: string) => [fromRepo(repo === "api" ? 3 : 9, repo)]);

    const result = await syncGithubPullRequests(db, several("https://github.com/o/web", "https://github.com/o/api"), "u1");

    expect(fetchPullRequests.mock.calls.map(([owner, repo]) => `${owner}/${repo}`)).toEqual(["o/web", "o/api"]);
    expect(result).toMatchObject({ ok: true, prsFound: 2, prsLinked: 2 });
    expect(result).not.toHaveProperty("failed");
  });

  it("names what each round saw by address, so the other repository's links are left alone", async () => {
    fetchPullRequests.mockImplementation(async (_owner: string, repo: string) => [fromRepo(repo === "api" ? 3 : 9, repo)]);

    await syncGithubPullRequests(db, several("https://github.com/o/web", "https://github.com/o/api"), "u1");

    expect(linkArgs().map((write) => write.seen)).toEqual([["https://github.com/o/web/pull/9"], ["https://github.com/o/api/pull/3"]]);
  });

  it("skips a repository that is not GitHub's, which a GitLab sync reads", async () => {
    fetchPullRequests.mockResolvedValue([fromRepo(1, "web")]);

    await syncGithubPullRequests(db, several("https://github.com/o/web", "https://gitlab.com/g/docs"), "u1");

    expect(fetchPullRequests).toHaveBeenCalledTimes(1);
    expect(fetchPullRequests.mock.calls[0][1]).toBe("web");
  });

  it("syncs the repositories it can read and names the one it could not", async () => {
    fetchPullRequests.mockImplementation(async (_owner: string, repo: string) => {
      if (repo === "api") throw new Error("GitHub answered 404");
      return [fromRepo(9, repo)];
    });

    const result = await syncGithubPullRequests(db, several("https://github.com/o/web", "https://github.com/o/api"), "u1");

    expect(result).toMatchObject({ ok: true, prsLinked: 1, failed: [{ repository: "https://github.com/o/api", error: "GitHub answered 404" }] });
  });

  it("fails as a single repository does when none of them can be read", async () => {
    fetchPullRequests.mockRejectedValue(new Error("GitHub answered 401"));

    await expect(
      syncGithubPullRequests(db, several("https://github.com/o/web", "https://github.com/o/api"), "u1")
    ).rejects.toThrow("GitHub answered 401");
  });

  it("counts a task once however many of the repositories link it", async () => {
    fetchPullRequests.mockImplementation(async (_owner: string, repo: string) => [fromRepo(repo === "api" ? 3 : 9, repo)]);

    const result = await syncGithubPullRequests(db, several("https://github.com/o/web", "https://github.com/o/api"), "u1");

    expect(result).toMatchObject({ prsLinked: 2, tasksLinked: 1 });
    expect(result).not.toHaveProperty("taskNumbers");
  });

  it("reads one round for a repository however many entries spell it", async () => {
    fetchPullRequests.mockResolvedValue([fromRepo(1, "web")]);

    await syncGithubPullRequests(db, several("https://github.com/o/web", "git@github.com:o/web.git", "https://github.com/o/api"), "u1");

    expect(fetchPullRequests.mock.calls.map(([, repo]) => repo)).toEqual(["web", "api"]);
  });

  it("stops asking once GitHub's rate limit is reached, and says which repositories it did not read", async () => {
    const { GitHubRateLimited } = await import("@/lib/github");
    fetchPullRequests.mockRejectedValue(new GitHubRateLimited("limited", new Date()));

    const run = syncGithubPullRequests(db, several("https://github.com/o/web", "https://github.com/o/api", "https://github.com/o/docs"), "u1");

    await expect(run).rejects.toThrow("limited");
    expect(fetchPullRequests).toHaveBeenCalledTimes(1);
  });

  it("answers with what it read when the limit is reached after some of the repositories", async () => {
    const { GitHubRateLimited } = await import("@/lib/github");
    fetchPullRequests.mockImplementation(async (_owner: string, repo: string) => {
      if (repo === "api") throw new GitHubRateLimited("limited", new Date());
      return [fromRepo(9, repo)];
    });

    const result = await syncGithubPullRequests(
      db,
      several("https://github.com/o/web", "https://github.com/o/api", "https://github.com/o/docs"),
      "u1"
    );

    expect(fetchPullRequests).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      prsLinked: 1,
      failed: [
        { repository: "https://github.com/o/api", error: "limited" },
        { repository: "https://github.com/o/docs", error: expect.stringContaining("rate limit") },
      ],
    });
  });

  it("says in the log which repository the tick could not read, which nothing else would", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchPullRequests.mockImplementation(async (_owner: string, repo: string) => {
      if (repo === "api") throw new Error("GitHub answered 404");
      return [fromRepo(9, repo)];
    });
    projectFind.mockReturnValue({
      lean: () => Promise.resolve([several("https://github.com/o/web", "https://github.com/o/api")]),
    });

    await githubSyncTick();

    expect(error).toHaveBeenCalledWith("GitHub sync could not read https://github.com/o/api of BP: GitHub answered 404");
    error.mockRestore();
  });

  it("writes nothing the second time when a task holds a link from each repository and nothing changed", async () => {
    fetchPullRequests.mockImplementation(async (_owner: string, repo: string) => [fromRepo(repo === "api" ? 3 : 9, repo)]);
    const both = several("https://github.com/o/web", "https://github.com/o/api");
    await syncGithubPullRequests(db, both, "u1");
    const written = taskUpdateOne.mock.calls.flatMap(([, update]) => {
      const [stage] = update as { $set: { linkedPRs: { $concatArrays: [unknown, { $literal: Record<string, unknown>[] }] } } }[];
      return stage.$set.linkedPRs.$concatArrays[1].$literal;
    });
    expect(written).toHaveLength(2);

    taskUpdateOne.mockClear();
    logActivity.mockClear();
    taskFindOne.mockResolvedValue({ _id: "t5", taskNumber: 5, status: "todo", linkedPRs: written });
    const result = await syncGithubPullRequests(db, both, "u1");

    expect(taskUpdateOne).not.toHaveBeenCalled();
    expect(logActivity).not.toHaveBeenCalled();
    expect(result).toMatchObject({ prsLinked: 2, tasksWritten: 0 });
  });

  it("is the one round it always was for a project that lists one", async () => {
    fetchPullRequests.mockResolvedValue([fromRepo(1, "r")]);

    await syncGithubPullRequests(db, project({ repositories: [{ _id: "r0", url: "https://github.com/o/r", name: "" }] }), "u1");

    expect(fetchPullRequests).toHaveBeenCalledTimes(1);
  });

  it("is run for every repository by the background tick, which moves no task", async () => {
    fetchPullRequests.mockImplementation(async (_owner: string, repo: string) => [{ ...fromRepo(9, repo), state: "closed", merged_at: "2026-08-02T00:00:00Z" }]);
    projectFind.mockReturnValue({
      lean: () => Promise.resolve([several("https://github.com/o/web", "https://github.com/o/api")]),
    });

    await githubSyncTick();

    expect(fetchPullRequests.mock.calls.map(([, repo]) => repo)).toEqual(["web", "api"]);
    expect(rowsOf("status_changed")).toHaveLength(0);
  });
});

/**
 * BP-1289. Merging used to erase what CI had said, since a finished pull request is never asked
 * about. These run several rounds against a board that keeps what each one wrote, because "once" is a
 * claim about the second round and the third.
 */
describe("what CI said, after the merge (BP-1289)", () => {
  type Link = Record<string, unknown> & { url: string };
  type Row = { _id: string; taskNumber: number; status: string; linkedPRs: Link[] };
  const HEAD = "abc123";
  let rows: Row[];
  let github: Record<string, unknown>;
  let asked: string[];
  let rules: Record<string, unknown>;
  let access: string[] | undefined;
  let during: () => void;

  const row = (taskNumber: number, linkedPRs: Link[] = []): Row => ({ _id: `t${taskNumber}`, taskNumber, status: "todo", linkedPRs });
  const open = { ...openPR, base: { ref: "main" }, draft: true, head: { ref: "bp-5/x", sha: HEAD, repo: { full_name: "o/r" } } };
  const mergedAgo = (ms: number) => ({ ...open, draft: false, state: "closed" as const, merged_at: new Date(Date.now() - ms).toISOString() });
  const merged = mergedAgo(60_000);
  const runs = (...conclusions: (string | null)[]) => ({
    check_runs: conclusions.map((conclusion, i) => ({ name: `job-${i}`, status: conclusion ? "completed" : "in_progress", conclusion })),
  });

  const requires = (context: string) => ({ type: "required_status_checks", parameters: { required_status_checks: [{ context }] } });

  const round = async (...pulls: unknown[]) => {
    asked = [];
    fetchPullRequests.mockResolvedValue(pulls);
    return sync();
  };
  const sync = async (over: Record<string, unknown> = {}) => {
    const result = await syncGithubPullRequests(db, project({ githubConnection: { missingAccess: access }, ...over }), null);
    access = savedAccess() ?? access;
    return result;
  };
  const savedAccess = () =>
    (projectUpdateOne.mock.calls as unknown as [unknown, { $set: Record<string, string[] | undefined> }][]).at(-1)![1].$set["githubConnection.missingAccess"];
  const stored = (taskNumber = 5) => rows.find((r) => r.taskNumber === taskNumber)!.linkedPRs[0];

  beforeEach(() => {
    rows = [row(5)];
    github = {};
    rules = {};
    access = undefined;
    during = () => {};
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        during();
        if (String(url).includes("/branches/")) {
          const branch = String(url).includes("/rules/") && /branches\/([^?]+)/.exec(String(url))![1];
          const answer = branch ? (rules[branch] ?? []) : { protected: false };
          return typeof answer === "number" ? new Response("no", { status: answer }) : new Response(JSON.stringify(answer));
        }
        const sha = /commits\/([^/]+)\//.exec(String(url))![1];
        if (String(url).includes("/check-runs")) asked.push(sha);
        if (typeof github[sha] === "number") return new Response("no", { status: github[sha] as number });
        const body = String(url).includes("/status?") ? { state: "pending", statuses: [] } : (github[sha] ?? runs());
        return new Response(JSON.stringify(body), { status: 200 });
      })
    );
    taskFindOne.mockImplementation(async ({ taskNumber }: { taskNumber: number }) => rows.find((r) => r.taskNumber === taskNumber) ?? null);
    taskFind.mockImplementation(async (filter: { $or?: [{ taskNumber: { $in: number[] } }, { "linkedPRs.url": { $in: string[] } }]; linkedPRs?: { $elemMatch: { url: { $in: string[] } } } }) =>
      rows.filter((r) =>
        filter.$or
          ? filter.$or[0].taskNumber.$in.includes(r.taskNumber) || r.linkedPRs.some((l) => filter.$or![1]["linkedPRs.url"].$in.includes(l.url))
          : r.linkedPRs.some((l) => filter.linkedPRs!.$elemMatch.url.$in.includes(l.url))
      )
    );
    taskUpdateOne.mockImplementation(async ({ _id }: { _id: string }, update: Written[]) => {
      const [keep, add] = update[0].$set.linkedPRs.$concatArrays;
      const seen = keep.$filter.cond.$or![1].$not[0].$in[1];
      const target = rows.find((r) => r._id === _id)!;
      target.linkedPRs = [...target.linkedPRs.filter((l) => !seen.includes(l.url)), ...(add.$literal as Link[])];
      return { modifiedCount: 1 };
    });
    taskUpdateMany.mockImplementation(async (filter: { "linkedPRs.url"?: { $in: string[] } }, { $set }: { $set: Record<string, unknown> }) => {
      const links = rows.flatMap((r) => r.linkedPRs).filter((l) => filter["linkedPRs.url"]?.$in.includes(l.url) && l.ciNotReported);
      for (const link of links) link.ciReadAt = $set["linkedPRs.$[link].ciReadAt"];
      return { modifiedCount: links.length };
    });
  });

  describe("a pass read before the merge (BP-1340)", () => {
    const pass = (number: number, sha: string, ciReadAt: Date) =>
      ({ provider: "github", number, title: "Some change", state: "merged", url: prUrl(number), ci: "success", ciLabel: null, ciPassed: true, headSha: sha, baseBranch: "main", ciReadAt }) as Link;
    beforeEach(async () => {
      github[HEAD] = runs("success");
      await round(open);
    });

    it.each([
      ["still green", runs("success"), { ci: "success", ciPassed: true }],
      ["red by then", runs("failure"), { ci: "failure", ciPassed: false }],
    ])("is read once more when the merge is stored, found %s, and then no more", async (_name, answer, expected) => {
      expect(stored()).toMatchObject({ state: "open", ci: "success", ciPassed: true, draft: true, baseBranch: "main", headRepository: "o/r" });

      github[HEAD] = answer;
      await round(merged);
      expect(asked).toEqual([HEAD]);
      expect(stored()).toMatchObject({ state: "merged", ciLabel: "job-0", ciDoubted: false, draft: false, ...expected });

      vi.mocked(fetch).mockClear();
      for (let i = 0; i < 2; i++) expect(await round(merged)).toMatchObject({ tasksWritten: 0 });
      expect(fetch).not.toHaveBeenCalled();
      expect(stored()).toMatchObject(expected);
    });

    it.each([
      ["GitHub does not answer", 500],
      ["the token may not read it", 403],
      ["the limit is spent", 429],
    ])("is in doubt while %s, until it does", async (_name, answer) => {
      github[HEAD] = answer;
      await round(merged);
      expect(stored()).toMatchObject({ state: "merged", ci: "success", ciDoubted: true });

      expect(await round(merged)).toMatchObject({ tasksWritten: 0 });
      expect(asked).toEqual([HEAD]);

      github[HEAD] = runs("success");
      await round(merged);
      expect(stored()).toMatchObject({ ci: "success", ciPassed: true, ciDoubted: false });
      await round(merged);
      expect(asked).toEqual([]);
    });

    it("is in doubt while GitHub does not say what the base branch requires", async () => {
      rules.main = 502;
      await round(merged);
      expect(stored()).toMatchObject({ state: "merged", ci: "success", ciDoubted: true });
    });

    it("is in doubt when the cap left no room for it, and read in the next round", async () => {
      const busy = Array.from({ length: 20 }, (_, i) => ({
        ...open, number: 100 + i, html_url: prUrl(100 + i), head: { ref: "bp-5/y", sha: `busy${i}` }, updated_at: "2026-09-01T00:00:00Z",
      }));
      await round(merged, ...busy);
      expect(asked).not.toContain(HEAD);
      expect(rows[0].linkedPRs.find((l) => l.url === prUrl(1))).toMatchObject({ state: "merged", ci: "success", ciDoubted: true });

      await round(merged);
      expect(asked).toEqual([HEAD]);
      expect(stored()).toMatchObject({ ciDoubted: false });
    });

    it("that is still green is stored as read since the merge, though the clock here is behind GitHub's", async () => {
      const ahead = mergedAgo(-60_000);
      await round(ahead);
      expect(asked).toEqual([HEAD]);
      for (let i = 0; i < 2; i++) {
        expect(await round(ahead)).toMatchObject({ tasksWritten: 0 });
        expect(asked).toEqual([]);
      }
    });

    it("gives way to open ones when many are read again, and each costs one read although it is still green, with those left out in doubt", async () => {
      const many = Array.from({ length: 25 }, (_, i) => i + 10);
      const pulls = many.map((number) => ({ ...merged, number, html_url: prUrl(number), updated_at: "2026-09-01T00:00:00Z", head: { ref: `bp-${number}/x`, sha: `sha${number}` } }));
      for (const number of many) {
        rows.push(row(number));
        github[`sha${number}`] = runs("success");
      }
      for (let i = 0; i < 2; i++) await round(...pulls);
      for (const { linkedPRs } of rows.slice(1)) linkedPRs[0].ciReadAt = new Date(Date.now() - 120_000);
      const counts: number[] = [];
      for (let i = 0; i < 4; i++) {
        vi.mocked(fetch).mockClear();
        await round(open, ...pulls);
        expect(asked).toContain(HEAD);
        counts.push(asked.length);
      }
      expect(counts).toEqual([20, 2, 2, 2]);
      const left = rows.slice(1).map(({ linkedPRs: [link] }) => link).filter(({ ciDoubted }) => ciDoubted);
      expect(left).toHaveLength(3);
      for (let i = 0; i < 4; i++) await round(open, ...pulls);
      expect(asked).toEqual([HEAD]);
    });

    it("is in doubt when the merge is stored over a week late, which no round asks about", async () => {
      await round(mergedAgo(8 * 24 * 60 * 60 * 1000));
      expect(asked).toEqual([]);
      expect(stored()).toMatchObject({ state: "merged", ciDoubted: true });
    });

    it("costs no request when it was a failure, which lets no task in", async () => {
      github[HEAD] = runs("failure");
      await round(open);
      await round(merged);
      expect(asked).toEqual([]);
      expect(stored()).toMatchObject({ state: "merged", ci: "failure", ciDoubted: false });
    });

    it("is read once where an older version stored it with the merge this week, and left alone before that", async () => {
      const old = { ...mergedAgo(8 * 24 * 60 * 60 * 1000), number: 2, html_url: prUrl(2), head: { ref: "bp-6/x", sha: "old" } };
      rows = [row(5, [pass(1, HEAD, new Date(Date.now() - 120_000))]), row(6, [pass(2, "old", new Date("2026-08-01"))])];
      github[HEAD] = runs("failure");
      await round(merged, old);
      expect(asked).toEqual([HEAD]);
      expect(stored(5)).toMatchObject({ ci: "failure", ciPassed: false });
      expect(stored(6)).toMatchObject({ ci: "success", ciPassed: true, ciDoubted: false });
      await round(merged, old);
      expect(asked).toEqual([]);
    });
  });

  describe("when a delivery from GitHub was answered while the round was asking (BP-1256)", () => {
    const later = () => new Date(Date.now() + 1_000);

    it("keeps what the delivery stored about an open one's checks", async () => {
      github[HEAD] = runs(null);
      await round(open);
      during = () => Object.assign(rows[0].linkedPRs[0], { ci: "success", ciLabel: "job-0", ciPassed: true, ciReadAt: later() });
      await round(open);
      expect(stored()).toMatchObject({ ci: "success", ciPassed: true });

      during = () => {};
      rows[0].linkedPRs[0].ciReadAt = new Date(Date.now() - 60_000);
      await round(open);
      expect(stored()).toMatchObject({ ci: "running", ciPassed: false });
    });

    it("keeps a build that started again over the green the round had read", async () => {
      github[HEAD] = runs("success");
      await round(open);
      during = () => Object.assign(rows[0].linkedPRs[0], { ci: "running", ciPassed: false, ciReadAt: later() });
      await round(open);
      expect(stored()).toMatchObject({ ci: "running", ciPassed: false });
    });

    it("keeps the round's own answer about a newer commit", async () => {
      github[HEAD] = runs(null);
      await round(open);
      during = () => Object.assign(rows[0].linkedPRs[0], { ci: "success", ciPassed: true, ciReadAt: later(), headSha: "older" });
      await round(open);
      expect(stored()).toMatchObject({ ci: "running", headSha: HEAD });
    });

    it("does not open again one that merged after the list was read", async () => {
      await round(open);
      during = () => Object.assign(rows[0].linkedPRs[0], { state: "merged", updatedAt: new Date(Date.parse(open.updated_at) + 1_000) });
      await round(open);
      expect(stored()).toMatchObject({ state: "merged" });

      during = () => {};
      await round({ ...merged, updated_at: new Date(Date.parse(open.updated_at) + 1_000).toISOString() });
      expect(stored()).toMatchObject({ state: "merged", mergedAt: expect.any(Date) });
    });

    it("knows it by the address the board still gives the repository, too", async () => {
      const renamed = { repositoryUrl: "https://github.com/o/old" };
      const url = "https://github.com/o/old/pull/1";
      rows = [row(5, [{ url, provider: "github", number: 1, title: "t", state: "open", ci: "running", headSha: HEAD }])];
      during = () => Object.assign(rows[0].linkedPRs[0], { state: "merged", updatedAt: new Date(Date.parse(open.updated_at) + 1_000) });
      fetchPullRequests.mockResolvedValue([open]);
      await sync(renamed);
      expect(rows[0].linkedPRs).toMatchObject([{ url, state: "merged" }]);
    });
  });

  describe("a round about one pull request (BP-1256)", () => {
    let paths: string[];
    let token = 0;
    const board = () => project({ githubToken: `delivery-${token}` });
    const aboutRules = () => paths.filter((path) => path.includes("/branches/"));
    beforeEach(() => void token++);
    const answering = (pull: Record<string, unknown>) => {
      paths = [];
      const checks = vi.mocked(fetch).getMockImplementation()!;
      vi.stubGlobal("fetch", vi.fn(async (url: string) => {
        paths.push(new URL(String(url)).pathname);
        return /\/(commits|branches)\//.test(String(url)) ? checks(url) : new Response(JSON.stringify(pull), { status: 200 });
      }));
    };

    it("links a new one to its task with what CI says, without the listing and without moving the task", async () => {
      github[HEAD] = runs("success");
      answering(open);

      const result = await syncGithubPullRequest(db, board(), "https://github.com/o/r", 1);

      expect(result).toMatchObject({ ok: true, prsLinked: 1, tasksWritten: 1 });
      expect(fetchPullRequests).not.toHaveBeenCalled();
      expect(paths[0]).toBe("/repos/o/r/pulls/1");
      expect(stored()).toMatchObject({ number: 1, state: "open", ci: "success", headSha: HEAD });
      expect(rows[0].status).toBe("todo");
      expect(projectUpdateOne).not.toHaveBeenCalled();
    });

    it("moves no task when it merges", async () => {
      rows[0].status = "in_review";
      answering(merged);
      const result = await syncGithubPullRequest(db, board(), "https://github.com/o/r", 1);

      expect(result).toMatchObject({ autoTransitioned: 0 });
      expect(stored()).toMatchObject({ state: "merged" });
      expect(rows[0].status).toBe("in_review");
      expect(rowsOf("status_changed")).toHaveLength(0);
    });

    it("takes it off a task its new title no longer names, and leaves the others' links alone", async () => {
      rows = [row(5), row(6, [{ url: prUrl(2), provider: "github", number: 2, state: "open" }])];
      answering({ ...open, head: { ...open.head, ref: "x" }, title: "BP-5 fix" });
      await syncGithubPullRequest(db, board(), "https://github.com/o/r", 1);
      expect(rows[0].linkedPRs).toHaveLength(1);

      answering({ ...open, head: { ...open.head, ref: "x" }, title: "BP-6 fix" });
      await syncGithubPullRequest(db, board(), "https://github.com/o/r", 1);
      expect(rows[0].linkedPRs).toEqual([]);
      expect(rows[1].linkedPRs.map((l) => l.number)).toEqual([2, 1]);
    });

    it("says whether CI was read, and whether it found something newer on the board", async () => {
      const ask = () => syncGithubPullRequest(db, board(), "https://github.com/o/r", 1);
      answering(open);
      github[HEAD] = 502;
      expect(await ask()).toMatchObject({ prsLinked: 1, ciUnread: true, prsOvertaken: 0 });
      github[HEAD] = runs("success");
      expect(await ask()).toMatchObject({ ciUnread: false });

      rows[0].linkedPRs[0].updatedAt = new Date(Date.parse(open.updated_at) + 1_000);
      expect(await ask()).toMatchObject({ prsLinked: 0, prsOvertaken: 1 });
    });

    it("judges it by what its base branch requires, never by the one check the event was about", async () => {
      rules.main = [requires("gate")];
      answering(open);
      github[HEAD] = runs("success");
      const ask = () => syncGithubPullRequest(db, board(), "https://github.com/o/r", 1);

      expect(await ask()).toMatchObject({ ciUnread: false });
      expect(stored()).toMatchObject({ ci: "running", ciLabel: "gate", ciNotReported: true, ciPassed: false });

      github[HEAD] = { check_runs: [{ name: "macOS", status: "completed", conclusion: "cancelled" }, { name: "gate", status: "completed", conclusion: "success" }] };
      await ask();
      expect(stored()).toMatchObject({ ci: "success", ciLabel: "gate", ciNotReported: false, ciPassed: true });
    });

    it("asks what the branch requires once for a build's events, and a reread takes the same answer", async () => {
      rules.main = [requires("gate")];
      answering(open);
      for (const conclusion of [null, "success", "success"]) {
        github[HEAD] = runs(conclusion);
        await syncGithubPullRequest(db, board(), "https://github.com/o/r", 1);
      }
      taskUpdateMany.mockResolvedValue({ modifiedCount: 1 });
      const again = await rereadPullRequest(db, board(), stored() as never, { acceptRecent: true });

      expect(again).toMatchObject({ ci: "running", ciLabel: "gate" });
      expect(aboutRules()).toEqual(["/repos/o/r/rules/branches/main", "/repos/o/r/branches/main"]);
      expect(paths.filter((path) => path.endsWith("/check-runs"))).toHaveLength(4);
    });

    it("keeps what the branch requires under a hash of the token, never under the token", async () => {
      rules.main = [requires("gate")];
      answering(open);
      github[HEAD] = runs("success");
      const kept = vi.spyOn(Map.prototype, "set");
      await syncGithubPullRequest(db, board(), "https://github.com/o/r", 1);
      const keys = kept.mock.calls.map(([key]) => String(key)).filter((key) => key.includes("/repos/o/r "));
      kept.mockRestore();

      expect(keys).toEqual([expect.stringMatching(/\/repos\/o\/r [0-9a-f]{64} main$/)]);
    });

    it("never judges a merged one by a list read before, since no later round puts it right", async () => {
      rules.main = [requires("job-0"), requires("stuck")];
      const pull = { ...open };
      answering(pull);
      github[HEAD] = runs("success");
      const event = () => syncGithubPullRequest(db, board(), "https://github.com/o/r", 1);
      await event();
      expect(stored()).toMatchObject({ ci: "running", ciLabel: "stuck", ciNotReported: true });

      rules.main = [requires("job-0")];
      Object.assign(pull, merged);
      await event();
      expect(stored()).toMatchObject({ state: "merged", ci: "success", ciLabel: "job-0", ciPassed: true, ciNotReported: false });
      expect(aboutRules()).toHaveLength(4);
    });

    it("asks what is required for a merged one a delivery reads again, too", async () => {
      rules.main = [requires("job-0"), requires("stuck")];
      const pull = { ...open };
      answering(pull);
      github[HEAD] = runs("success");
      await syncGithubPullRequest(db, board(), "https://github.com/o/r", 1);
      taskUpdateMany.mockResolvedValue({ modifiedCount: 1 });
      const again = () => rereadPullRequest(db, board(), stored() as never, { acceptRecent: true });

      rules.main = [requires("job-0")];
      expect(await again()).toMatchObject({ state: "open", ci: "running", ciLabel: "stuck" });
      Object.assign(pull, merged);
      expect(await again()).toMatchObject({ state: "merged", ci: "success", ciLabel: "job-0", ciPassed: true });
      expect(aboutRules()).toHaveLength(4);
    });

    it("leaves a decision and the sync asking GitHub themselves, and takes what they learned", async () => {
      answering(open);
      github[HEAD] = runs("success");
      const event = () => syncGithubPullRequest(db, board(), "https://github.com/o/r", 1);
      await event();
      expect(stored()).toMatchObject({ ci: "success" });

      rules.main = [requires("gate")];
      await event();
      expect(stored()).toMatchObject({ ci: "success" });
      taskUpdateMany.mockResolvedValue({ modifiedCount: 1 });
      expect(await rereadPullRequest(db, board(), stored() as never)).toMatchObject({ ci: "running", ciLabel: "gate" });
      await event();
      expect(stored()).toMatchObject({ ci: "running", ciLabel: "gate" });

      rules.main = [];
      fetchPullRequests.mockResolvedValue([open]);
      await sync({ githubToken: board().githubToken });
      await event();
      expect(stored()).toMatchObject({ ci: "success" });
      expect(aboutRules()).toHaveLength(6);
    });

    it("keeps what was stored while GitHub does not say what is required, and asks again at the next event", async () => {
      rules.main = [requires("job-0")];
      answering(open);
      github[HEAD] = runs("failure");
      const event = () => syncGithubPullRequest(db, board(), "https://github.com/o/r", 1);
      await event();
      token++;
      rules.main = 502;
      github[HEAD] = runs("success");

      expect(await event()).toMatchObject({ ciUnread: true });
      expect(stored()).toMatchObject({ ci: "failure", ciPassed: false });
      rules.main = [requires("job-0")];
      expect(await event()).toMatchObject({ ciUnread: false });
      expect(stored()).toMatchObject({ ci: "success", ciPassed: true });
    });

    it("keeps both to itself in the answer a person's sync gives", async () => {
      const answer = await round(open);
      expect(answer).not.toHaveProperty("ciUnread");
      expect(answer).not.toHaveProperty("prsOvertaken");
    });
  });

  it("does not take a green for the commit that merged when it was read on an older one", async () => {
    github[HEAD] = runs("success");
    await round(open);
    github.newer = runs("failure");

    await round({ ...merged, head: { ...merged.head, sha: "newer" } });

    expect(asked).toEqual(["newer"]);
    expect(stored()).toMatchObject({ ci: "failure", ciPassed: false, headSha: "newer" });
  });

  it.each([
    ["with nothing reported", runs(), { ci: "none" }],
    ["as a pass", runs("success"), { ci: "success", ciPassed: true }],
  ])("asks once after a merge CI had not finished for, found %s, and then stops", async (_name, answer, expected) => {
    github[HEAD] = runs(null);
    await round(open);
    github[HEAD] = answer;

    await round(merged);
    expect(asked).toEqual([HEAD]);
    expect(stored()).toMatchObject({ state: "merged", ciPassed: false, ...expected, ciReadAt: expect.any(Date) });

    for (let i = 0; i < 2; i++) {
      expect(await round(merged)).toMatchObject({ tasksWritten: 0 });
      expect(asked).toEqual([]);
    }
    expect(stored()).toMatchObject(expected);
  });

  it("asks about a build that is going after the merge in every round until it ends, and writes only then (BP-1340)", async () => {
    github[HEAD] = runs("success");
    await round(open);
    github[HEAD] = runs("success", null);
    await round(merged);
    for (let i = 0; i < 2; i++) {
      expect(await round(merged)).toMatchObject({ tasksWritten: 0 });
      expect(asked).toEqual([HEAD]);
    }
    expect(stored()).toMatchObject({ state: "merged", ci: "running", ciPassed: false });

    github[HEAD] = 500;
    expect(await round(merged)).toMatchObject({ tasksWritten: 0 });
    expect(stored()).toMatchObject({ ci: "running" });

    github[HEAD] = runs("success", "failure");
    await round(merged);
    expect(stored()).toMatchObject({ ci: "failure", ciPassed: false });
    await round(merged);
    expect(asked).toEqual([]);
  });

  it("asks again about a build that was going at the merge when GitHub did not answer then (BP-1340)", async () => {
    github[HEAD] = runs(null);
    await round(open);
    github[HEAD] = 502;
    await round(merged);
    expect(stored()).toMatchObject({ state: "merged", ci: "unknown", ciReadAt: null });
    expect(await round(merged)).toMatchObject({ tasksWritten: 0 });
    expect(asked).toEqual([HEAD]);

    github[HEAD] = runs("success");
    await round(merged);
    expect(stored()).toMatchObject({ ci: "success", ciPassed: true, ciReadAt: expect.any(Date) });
    await round(merged);
    expect(asked).toEqual([]);
  });

  it("reads a burst of new merges before open ones not touched since, and the open ones in the next round (BP-1340)", async () => {
    const pulls = Array.from({ length: 25 }, (_, i) => i + 10).map((number) => {
      rows.push(row(number));
      github[`sha${number}`] = runs("success");
      return { ...merged, number, html_url: prUrl(number), updated_at: "2026-09-01T00:00:00Z", head: { ref: `bp-${number}/x`, sha: `sha${number}` } };
    });
    await round(open, ...pulls);
    expect(asked).toHaveLength(20);
    expect(asked).not.toContain(HEAD);
    await round(open, ...pulls);
    expect(asked).toHaveLength(6);
    expect(asked).toContain(HEAD);
  });

  it("lets open ones go before merges GitHub did not answer about, and keeps the turn of one the cap left out (BP-1340)", async () => {
    const busy = Array.from({ length: 20 }, (_, i) => ({ ...open, number: 100 + i, html_url: prUrl(100 + i), head: { ref: "bp-5/y", sha: `busy${i}` } }));
    const touched = { ...merged, updated_at: "2026-09-01T00:00:00Z" };
    github[HEAD] = 502;
    await round(touched);
    expect(stored()).toMatchObject({ ci: "unknown" });
    await round(touched, ...busy);
    expect(asked).not.toContain(HEAD);

    rules.main = [requires("gate")];
    github[HEAD] = runs();
    await round(touched);
    expect(rows[0].linkedPRs.find((l) => l.url === prUrl(1))).toMatchObject({ ciNotReported: true });
    taskUpdateMany.mockClear();
    await round(touched, ...busy);
    expect(asked).not.toContain(HEAD);
    expect(taskUpdateMany).not.toHaveBeenCalled();
  });

  it("asks about each build that is going, not only the latest (BP-1340)", async () => {
    rows.push(row(6));
    const older = { ...mergedAgo(3_600_000), number: 2, html_url: prUrl(2), head: { ref: "bp-6/x", sha: "older" } };
    github = { [HEAD]: runs(null), older: runs(null) };
    await round(older, merged);
    await round(older, merged);
    expect(asked.sort()).toEqual([HEAD, "older"]);
  });

  it("stops asking about a build that never ends once the merge is a week old (BP-1340)", async () => {
    github[HEAD] = runs(null);
    await round(merged);
    await round(mergedAgo(8 * 24 * 60 * 60 * 1000));
    expect(asked).toEqual([]);
  });

  it("takes one merge in a round where a required check has not reported, in turns, and a person's sync takes each (BP-1340)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      rules.main = [requires("gate")];
      rows.push(row(6));
      const older = { ...mergedAgo(3_600_000), number: 2, html_url: prUrl(2), head: { ref: "bp-6/x", sha: "older" } };
      const next = async () => {
        vi.setSystemTime(Date.now() + 300_000);
        const { tasksWritten } = (await round(older, merged)) as { tasksWritten: number };
        return { asked: [...asked], tasksWritten };
      };
      expect((await next()).asked.sort()).toEqual([HEAD, "older"]);
      expect(stored()).toMatchObject({ ci: "running", ciNotReported: true });
      for (const sha of [HEAD, "older", HEAD, "older"]) expect(await next()).toEqual({ asked: [sha], tasksWritten: 0 });

      github[HEAD] = 502;
      for (const sha of [HEAD, "older"]) expect((await next()).asked).toEqual([sha]);

      asked = [];
      await syncGithubPullRequests(db, project(), "u1");
      expect(asked.sort()).toEqual([HEAD, "older"]);

      github.older = { check_runs: [{ name: "gate", status: "completed", conclusion: "success" }] };
      for (let i = 0; i < 2; i++) await next();
      expect(stored(6)).toMatchObject({ ci: "success", ciPassed: true, ciNotReported: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks once about one that was opened and merged between two rounds", async () => {
    github[HEAD] = runs("success");

    await round(merged);
    expect(stored()).toMatchObject({ ci: "success", ciPassed: true });
    await round(merged);

    expect(asked).toEqual([]);
  });

  it("stores a set of skipped checks as what the badge says, and as no pass", async () => {
    github[HEAD] = runs("skipped", "skipped");
    await round(open);
    await round(merged);

    expect(stored()).toMatchObject({ ci: "success", ciPassed: false });
  });

  it("asks about what merged this week after the deploy, and leaves older rows as they are", async () => {
    const before = (url: string, sha: string) =>
      ({ provider: "github", number: 1, title: "Some change", state: "merged", url, ci: "none", ciLabel: null, headSha: sha }) as Link;
    const old = { ...mergedAgo(8 * 24 * 60 * 60 * 1000), number: 2, html_url: prUrl(2), head: { ref: "bp-6/x", sha: "old" } };
    rows = [row(5, [before(prUrl(1), HEAD)]), row(6, [before(prUrl(2), "old")])];
    github[HEAD] = runs("success");

    await round(merged, old);

    expect(asked).toEqual([HEAD]);
    expect(stored(5)).toMatchObject({ ci: "success", ciPassed: true });
    expect(stored(6)).toMatchObject({ ci: "none", ciPassed: false, ciReadAt: null });
  });

  it("keeps a failure stored before the upgrade while GitHub does not answer, and asks until it does", async () => {
    rows = [row(5, [{ provider: "github", number: 1, title: "t", state: "open", url: prUrl(1), ci: "failure", ciLabel: "e2e", headSha: HEAD }])];
    github[HEAD] = 500;

    await round(merged);
    await round(merged);
    expect(asked).toEqual([HEAD]);
    expect(stored()).toMatchObject({ ci: "failure", ciLabel: "e2e", ciReadAt: null });

    github[HEAD] = runs("failure");
    await round(merged);
    await round(merged);
    expect(asked).toEqual([]);
    expect(stored()).toMatchObject({ ci: "failure", ciReadAt: expect.any(Date) });
  });

  it("does not say a pass stored before the upgrade was read now when GitHub does not answer", async () => {
    rows = [row(5, [{ provider: "github", number: 1, title: "t", state: "open", url: prUrl(1), ci: "success", ciLabel: "e2e", headSha: HEAD }])];
    github[HEAD] = 500;

    await round(open);
    expect(stored()).toMatchObject({ state: "open", ci: "success", ciPassed: false, ciReadAt: null });
    expect(await round(open)).toMatchObject({ tasksWritten: 0 });

    for (let i = 0; i < 2; i++) {
      await round(merged);
      expect(asked).toEqual([HEAD]);
    }
    expect(stored()).toMatchObject({ state: "merged", ciPassed: false, ciReadAt: null });

    rows = [row(5, [{ provider: "github", number: 1, title: "t", state: "open", url: prUrl(1), ci: "success", ciLabel: "e2e", headSha: HEAD }])];
    await round(open);
    github[HEAD] = runs("success");
    await round(open);
    expect(stored()).toMatchObject({ ci: "success", ciPassed: true, ciReadAt: expect.any(Date) });
  });

  it("does not ask about one no task holds, which would be asked about on every tick", async () => {
    rows = [];

    await round(merged);

    expect(asked).toEqual([]);
  });

  it("gives a task linked after the merge the answer another task already holds", async () => {
    github[HEAD] = runs("success");
    await round(open);
    await round(merged);
    rows.push(row(6));

    await round({ ...merged, title: "fix: both (BP-5, BP-6)" });
    expect(asked).toEqual([]);
    expect(stored(6)).toMatchObject({ ci: "success", ciPassed: true });

    rows.push(row(7));
    await round({ ...merged, head: { ...merged.head, ref: "bp-7/x" } });
    expect(asked).toEqual([]);
    expect(stored(7)).toMatchObject({ ci: "success", ciPassed: true });
  });

  it("waits for a later round when the cap left no room, rather than keeping a running build for ever", async () => {
    github[HEAD] = runs(null);
    await round(open);
    const busy = Array.from({ length: 20 }, (_, i) => ({
      ...open,
      number: 100 + i,
      html_url: prUrl(100 + i),
      head: { ref: "bp-5/y", sha: `busy${i}` },
      updated_at: "2026-09-01T00:00:00Z",
    }));
    github[HEAD] = runs("success");

    await round(merged, ...busy);
    expect(asked).not.toContain(HEAD);
    expect(rows[0].linkedPRs.find((l) => l.url === prUrl(1))).toMatchObject({ ci: "none", ciReadAt: null });

    await round(merged);
    expect(asked).toEqual([HEAD]);
  });

  it.each([
    ["had already been read green", { ci: "success", ciPassed: true, ciReadAt: new Date("2026-08-01") }],
    ["was being asked about for the first time", { ci: "none", ciPassed: false, ciReadAt: null }],
  ])("keeps what a reread stored while the round was running, for one that %s", async (_name, before) => {
    const link = { provider: "github", number: 1, title: "t", state: "merged", url: prUrl(1), headSha: HEAD, ciLabel: null, ...before };
    rows = [row(5, [link])];
    github[HEAD] = runs("success");
    during = () => {
      const readAt = new Date(Date.now() + 1000);
      rows[0].linkedPRs = [{ ...link, ci: "failure", ciLabel: "late", ciPassed: false, ciReadAt: readAt }];
    };
    const other = { ...open, number: 2, html_url: prUrl(2), head: { ref: "bp-5/y", sha: "other" } };

    await round(merged, other);

    expect(rows[0].linkedPRs.find((l) => l.url === prUrl(1))).toMatchObject({ ci: "failure", ciLabel: "late", ciPassed: false });
  });

  describe("when the base branch decides which checks count (BP-1311)", () => {
    const requires = (...contexts: string[]) => [
      { type: "required_status_checks", parameters: { required_status_checks: contexts.map((context) => ({ context })) } },
    ];
    const onto = (pull: typeof open | typeof merged, ref: string) => ({ ...pull, base: { ref } });

    it("does not take a green read on another base for the branch it merged into", async () => {
      github[HEAD] = runs("success");
      rules.main = requires("gate");
      await round(onto(open, "stack"));
      expect(stored()).toMatchObject({ ci: "success", ciPassed: true, baseBranch: "stack" });

      await round(merged);

      expect(asked).toEqual([HEAD]);
      expect(stored()).toMatchObject({ state: "merged", ci: "running", ciLabel: "gate", ciNotReported: true, ciPassed: false, baseBranch: "main" });
    });

    it.each([["green", "success"], ["red", "failure"]])("does not carry a %s from the old base when the new one cannot be read", async (_look, conclusion) => {
      github[HEAD] = runs(conclusion);
      await round(onto(open, "stack"));
      rules.main = 502;
      await round(open);
      expect(stored()).toMatchObject({ ci: "unknown", ciPassed: false, ciReadAt: null, baseBranch: "main" });

      github[HEAD] = runs(conclusion);
      await round(onto(open, "stack"));
      github[HEAD] = 500;
      rules = {};
      await round(open);
      expect(stored()).toMatchObject({ ci: "unknown", ciPassed: false, ciReadAt: null });
    });

    it.each([
      ["green", runs("success"), { ci: "success", ciPassed: true }],
      ["red", runs("failure"), { ci: "failure", ciLabel: "job-0" }],
      ["running", runs(null), { ci: "running", ciLabel: "job-0", ciNotReported: false }],
      ["not reported", runs(), { ci: "running", ciLabel: "job-0", ciNotReported: true }],
    ])("keeps a stored %s, and when it was read, while GitHub does not say what is required", async (_look, answer, expected) => {
      rules.main = requires("job-0");
      github[HEAD] = answer;
      await round(open);
      const readAt = stored().ciReadAt;
      expect(stored()).toMatchObject(expected);

      rules.main = 502;
      github[HEAD] = runs("skipped", "success");
      expect(await round(open)).toMatchObject({ tasksWritten: 0 });
      expect(stored()).toMatchObject({ ...expected, ciReadAt: readAt });
    });

    it("stores that a required check has started, although nothing else about it changed", async () => {
      rules.main = requires("job-0");
      github[HEAD] = runs();
      await round(open);
      expect(stored()).toMatchObject({ ci: "running", ciLabel: "job-0", ciNotReported: true });

      github[HEAD] = runs(null);
      expect(await round(open)).toMatchObject({ tasksWritten: 1 });
      expect(stored()).toMatchObject({ ci: "running", ciLabel: "job-0", ciNotReported: false });
    });

    it("still owes a merged one its look when GitHub did not say what is required", async () => {
      rules.main = requires("job-0");
      github[HEAD] = runs(null);
      await round(open);
      github[HEAD] = runs("success");
      rules.main = 502;

      for (let i = 0; i < 2; i++) {
        await round(merged);
        expect(asked).toEqual([HEAD]);
        expect(stored()).toMatchObject({ state: "merged", ci: "running", ciPassed: false, ciReadAt: null });
      }

      rules.main = requires("job-0");
      await round(merged);
      expect(stored()).toMatchObject({ ci: "success", ciPassed: true, ciReadAt: expect.any(Date) });
      await round(merged);
      expect(asked).toEqual([]);
    });

    it("owes it to one never read before, too, and to one GitHub was out of requests for", async () => {
      rules.main = 502;
      github[HEAD] = runs("success");
      await round(merged);
      expect(stored()).toMatchObject({ ci: "unknown", ciReadAt: null });

      rules = {};
      github[HEAD] = 429;
      vi.mocked(fetch).mockImplementationOnce(async () => new Response("[]"));
      vi.mocked(fetch).mockImplementationOnce(async () => new Response(JSON.stringify({ protected: false })));
      vi.mocked(fetch).mockImplementationOnce(async () => new Response("You have exceeded a secondary rate limit", { status: 403 }));
      vi.mocked(fetch).mockImplementationOnce(async () => new Response("You have exceeded a secondary rate limit", { status: 403 }));
      await round(merged);
      expect(stored()).toMatchObject({ ci: "unknown", ciReadAt: null });
      expect(savedAccess()).not.toEqual(["checks", "statuses"]);

      github[HEAD] = runs("success");
      await round(merged);
      expect(stored()).toMatchObject({ ci: "success", ciPassed: true });
    });

    it("records what the token may not read although the required checks were not read", async () => {
      rules.main = 502;
      github[HEAD] = 403;
      await round(open);
      expect(savedAccess()).toEqual(["checks", "statuses"]);
    });
  });

  describe("when the repository was renamed on GitHub and the board still names it the old way", () => {
    const renamed = (pull: Record<string, unknown>) => ({ ...pull, html_url: `https://github.com/o/renamed/pull/${pull.number}` });

    it("keeps the final answer under the new address, and does not ask again", async () => {
      github[HEAD] = runs("success");
      await round(open);
      await round(merged);

      await round(renamed(merged));
      expect(asked).toEqual([]);
      expect(rows[0].linkedPRs).toHaveLength(1);
      expect(stored()).toMatchObject({ url: "https://github.com/o/renamed/pull/1", ci: "success", ciPassed: true });

      await round(renamed(merged));
      expect(asked).toEqual([]);
      expect(stored()).toMatchObject({ ci: "success", ciPassed: true });
    });

    it("gives it to a task linked only now", async () => {
      github[HEAD] = runs("success");
      await round(open);
      await round(merged);
      rows.push(row(6));

      await round(renamed({ ...merged, head: { ...merged.head, ref: "bp-6/x" } }));

      expect(asked).toEqual([]);
      expect(stored(6)).toMatchObject({ ci: "success", ciPassed: true });
    });

    it("does not give it to another commit that wears the number", async () => {
      github[HEAD] = runs("success");
      await round(open);
      await round(merged);
      github.another = runs("failure");

      await round(renamed({ ...merged, head: { ...merged.head, sha: "another" } }));

      expect(asked).toEqual(["another"]);
      expect(stored()).toMatchObject({ ci: "failure", ciPassed: false });
    });
  });

  describe("when the token is refused CI results", () => {
    const older = { ...mergedAgo(3_600_000), number: 2, html_url: prUrl(2), head: { ref: "bp-6/x", sha: "older" } };

    it("asks about the latest merge until access is given, then about the rest, then no more", async () => {
      rows.push(row(6));
      github = { [HEAD]: 403, older: 403 };
      await round(older, merged);
      expect(asked.sort()).toEqual([HEAD, "older"]);
      expect(stored(5)).toMatchObject({ ci: "unknown", ciReadAt: null });

      for (let i = 0; i < 2; i++) {
        expect(await round(older, merged)).toMatchObject({ tasksWritten: 0 });
        expect(asked).toEqual([HEAD]);
      }
      expect(stored(6)).toMatchObject({ ci: "unknown", ciReadAt: null });

      github = { [HEAD]: runs("success"), older: runs("failure") };
      await round(older, merged);
      await round(older, merged);
      expect(asked).toEqual(["older"]);
      expect(stored(5)).toMatchObject({ ci: "success", ciPassed: true });
      expect(stored(6)).toMatchObject({ ci: "failure" });

      await round(older, merged);
      expect(asked).toEqual([]);
    });

    it("stops asking once the merge is a week old", async () => {
      github[HEAD] = 403;
      await round(merged);

      await round(mergedAgo(8 * 24 * 60 * 60 * 1000));

      expect(asked).toEqual([]);
    });

    it("counts a refusal as the one look when the token could read another commit", async () => {
      github[HEAD] = 403;
      github.other = runs("success");
      const other = { ...open, number: 2, html_url: prUrl(2), head: { ref: "bp-5/y", sha: "other" } };
      await round(merged, other);

      await round(merged);

      expect(asked).toEqual([]);
    });
  });

  describe("on a board of several repositories", () => {
    const repositories = ["https://github.com/o/r", "https://github.com/o/docs"].map((url, i) => ({ _id: `r${i}`, url }));
    const docs = { ...open, html_url: "https://github.com/o/docs/pull/1", head: { ref: "bp-5/z", sha: "docs" } };
    const both = () => {
      fetchPullRequests.mockImplementation((async (_owner: string, repo: string) => (repo === "docs" ? [docs] : [open])) as never);
      return sync({ repositories });
    };

    it("keeps the notice about one while only the other answers", async () => {
      github = { [HEAD]: runs("success"), docs: 403 };
      await both();
      expect(savedAccess()).toEqual(["checks", "statuses"]);

      github.docs = 500;
      await both();
      expect(savedAccess()).toBeUndefined();

      github.docs = runs("success");
      await both();
      expect(savedAccess()).toEqual([]);
    });

    it("adds to what is known about one that did not answer", async () => {
      access = ["statuses"];
      github = { [HEAD]: 403, docs: 500 };
      vi.mocked(fetch).mockImplementation((async (url: string) => {
        if (url.includes("docs")) return new Response("no", { status: 500 });
        return url.includes("/status?")
          ? new Response(JSON.stringify({ state: "pending", statuses: [] }))
          : new Response("no", { status: 403 });
      }) as never);

      await both();

      expect(savedAccess()!.sort()).toEqual(["checks", "statuses"]);
    });
  });

  describe("what the token may not read", () => {
    it("is recorded from a refusal, and cleared once a commit could be read", async () => {
      github[HEAD] = 403;
      await round(open);
      expect(savedAccess()).toEqual(["checks", "statuses"]);

      github[HEAD] = runs("success");
      await round(open);
      expect(savedAccess()).toEqual([]);
    });

    it("is not read from one odd refusal when another commit could be read", async () => {
      github[HEAD] = 403;
      github.other = runs("success");
      await round(open, { ...open, number: 2, html_url: prUrl(2), head: { ref: "bp-5/y", sha: "other" } });
      expect(savedAccess()).toEqual([]);
    });

    it("is left alone by a round that learned nothing about it", async () => {
      github[HEAD] = 500;
      await round(open);
      expect(savedAccess()).toBeUndefined();

      await round();
      expect(savedAccess()).toBeUndefined();
    });
  });
});

describe("reading one pull request again (BP-1289)", () => {
  const link = (over: Record<string, unknown> = {}) =>
    ({ provider: "github", number: 1, state: "merged", url: prUrl(1), ci: "success", ciLabel: "e2e", ciPassed: true, ciReadAt: new Date("2026-08-02"), headSha: "abc123", ...over }) as never;
  let pull: Record<string, unknown>;
  let answers: (url: string) => Response;
  let asked: string[];

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const checks = (conclusion: string) => (url: string) =>
    url.includes("/status?") ? json({ state: "pending", statuses: [] }) : json({ check_runs: [{ name: "late", status: "completed", conclusion }] });
  const written = () => (taskUpdateMany.mock.calls[0] as [unknown, { $set: Record<string, unknown> }])[1].$set;

  beforeEach(() => {
    taskUpdateMany.mockResolvedValue({ modifiedCount: 1 });
    pull = { ...mergedPR, head: { ref: "bp-5/x", sha: "abc123", repo: { full_name: "fork/r" } }, base: { ref: "main" } };
    answers = checks("failure");
    asked = [];
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        asked.push(new URL(String(url)).pathname);
        return String(url).includes("/commits/") ? answers(String(url)) : json(pull);
      })
    );
  });

  it("finds a merged one that turned red since, and stores it on every task that holds it", async () => {
    const fresh = await rereadPullRequest(db, project(), link());

    expect(fresh).toMatchObject({
      state: "merged", ci: "failure", ciLabel: "late", ciPassed: false, baseBranch: "main", headRepository: "fork/r", ciReadAt: expect.any(Date),
    });
    expect(asked[0]).toBe("/repos/o/r/pulls/1");
    expect(taskUpdateMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ project: "p1", linkedPRs: { $elemMatch: { url: prUrl(1), provider: { $in: ["github", null] } } } }),
      expect.anything(),
      { arrayFilters: [{ "link.url": prUrl(1), "link.provider": { $in: ["github", null] }, "link.updatedAt": { $not: { $gt: new Date(mergedPR.updated_at) } } }], timestamps: false }
    );
    expect(written()).toMatchObject({ "linkedPRs.$[link].ci": "failure", "linkedPRs.$[link].ciPassed": false });
  });

  it("answers unknown when the checks cannot be read, and leaves the stored outcome", async () => {
    answers = () => json({}, 500);

    expect(await rereadPullRequest(db, project(), link())).toMatchObject({ ci: "unknown", ciPassed: false });
    expect(written()).toMatchObject({ "linkedPRs.$[link].ci": "success", "linkedPRs.$[link].ciPassed": true });
  });

  it("does not turn a renamed repository into a fork, nor a fork into the repository", async () => {
    const renamed = { ...pull, html_url: "https://github.com/o/renamed/pull/1" };
    const headOf = (full_name: string) => ({ ref: "bp-5/x", sha: "abc123", repo: { full_name } });

    pull = { ...renamed, head: headOf("o/renamed") };
    expect(await rereadPullRequest(db, project(), link())).toMatchObject({ url: "https://github.com/o/renamed/pull/1", headRepository: "o/renamed" });
    expect(written()).toMatchObject({ "linkedPRs.$[link].url": prUrl(1), "linkedPRs.$[link].headRepository": "o/r" });

    for (const head of ["fork/renamed", "fork/r"]) {
      taskUpdateMany.mockClear();
      pull = { ...renamed, head: headOf(head) };
      await rereadPullRequest(db, project(), link());
      expect(written()).toMatchObject({ "linkedPRs.$[link].headRepository": head });
    }
  });

  it("keeps the failed check's page with a stored outcome, and replaces it with a read one's", async () => {
    const failed = { ci: "failure", ciLabel: "e2e", ciPassed: false, ciUrl: "https://ci.test/7" };
    await rereadPullRequest(db, project(), link(failed));
    expect(written()).toMatchObject({ "linkedPRs.$[link].ciLabel": "late", "linkedPRs.$[link].ciUrl": null });

    taskUpdateMany.mockClear();
    answers = () => json({}, 500);
    await rereadPullRequest(db, project(), link(failed));
    expect(written()).toMatchObject({ "linkedPRs.$[link].ciLabel": "e2e", "linkedPRs.$[link].ciUrl": "https://ci.test/7" });
  });

  it("does not leave it when the branch has moved to another commit", async () => {
    answers = () => json({}, 500);

    await rereadPullRequest(db, project(), link({ headSha: "older" }));

    expect(written()).toMatchObject({ "linkedPRs.$[link].ci": "unknown", "linkedPRs.$[link].headSha": "abc123" });
  });

  const byRepository = (names: Record<string, string>) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("/commits/")) return answers(String(url));
        const asked = Object.keys(names).find((name) => String(url).includes(`/repos/${name}/`));
        return asked ? json({ ...pull, html_url: `${names[asked]}/pull/1` }) : json({}, 404);
      })
    );

  it("does not read a pull request of a repository the board no longer names", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const moved = project({ repositoryUrl: "https://github.com/o/moved" });
    const answering: Record<string, string>[] = [
      { "o/r": "https://github.com/o/r", "o/moved": "https://github.com/o/moved" },
      { "o/r": "https://github.com/o/r" },
      { "o/moved": "https://github.com/o/moved" },
    ];
    for (const names of answering) {
      byRepository(names);
      expect(await rereadPullRequest(db, moved, link())).toBeNull();
    }
    expect(taskUpdateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["the board still has the old name", "https://github.com/o/old", "https://github.com/o/r"],
    ["the link still has it", "https://github.com/o/newer", "https://github.com/o/newer"],
    ["both have names it had before", "https://github.com/o/old", "https://github.com/o/newest"],
  ])("reads one of a repository renamed on GitHub when %s, and keeps the link's address", async (_which, repositoryUrl, now) => {
    byRepository({ "o/r": now, [repositoryUrl.slice("https://github.com/".length)]: now });
    expect(await rereadPullRequest(db, project({ repositoryUrl }), link())).toMatchObject({ number: 1, state: "merged" });
    expect(written()).toMatchObject({ "linkedPRs.$[link].url": prUrl(1) });
  });

  it("is not taken in by another host with the same owner and name", async () => {
    byRepository({ "o/r": "https://github.com/o/r" });
    const spoofed = link({ url: "https://github.example.com/o/r/pull/1" });
    expect(await rereadPullRequest(db, project(), spoofed)).toBeNull();
  });

  it("says what the token may not read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    answers = () => json({}, 403);
    expect(await rereadPullRequest(db, project(), link())).toMatchObject({ ci: "unknown", missingAccess: ["checks", "statuses"] });
    expect(written()).not.toHaveProperty("linkedPRs.$[link].missingAccess");
  });

  it("asks only the repository the link names when the board lists several", async () => {
    const listed = ["https://github.com/o/docs", "https://github.com/o/r"].map((url, i) => ({ _id: `r${i}`, url }));

    await rereadPullRequest(db, project({ repositories: listed }), link());

    expect(asked.every((path) => path.startsWith("/repos/o/r/"))).toBe(true);
  });

  it("judges it by the checks its base branch requires", async () => {
    answers = (url) =>
      url.includes("/status?")
        ? json({ state: "pending", statuses: [] })
        : json({ check_runs: [{ name: "macOS", status: "completed", conclusion: "cancelled" }, { name: "gate", status: "completed", conclusion: "success" }] });
    const plain = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).includes("/rules/branches/main")) {
        return json([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "gate" }] } }]);
      }
      return String(url).endsWith("/branches/main") ? json({ protected: false }) : plain(url, init);
    });

    expect(await rereadPullRequest(db, project(), link())).toMatchObject({ ci: "success", ciLabel: "gate", ciPassed: true });
  });

  it("answers unknown when GitHub does not say what is required, and leaves the stored outcome", async () => {
    answers = checks("success");
    const plain = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => (String(url).includes("/rules/") ? json({}, 502) : plain(url, init)));

    const fresh = await rereadPullRequest(db, project(), link({ ci: "failure", ciPassed: false }));

    expect(fresh).toMatchObject({ ci: "unknown", ciPassed: false, ciReadAt: null });
    expect(fresh).not.toHaveProperty("requirementsUnread");
    expect(written()).toMatchObject({ "linkedPRs.$[link].ci": "failure", "linkedPRs.$[link].ciReadAt": new Date("2026-08-02") });
    expect(Object.keys(written())).not.toContain("linkedPRs.$[link].requirementsUnread");

    taskUpdateMany.mockClear();
    pull = { ...pull, state: "open", merged_at: null };
    await rereadPullRequest(db, project(), link({ state: "open", ci: "running", ciPassed: false }));
    expect(written()).toMatchObject({ "linkedPRs.$[link].ci": "running", "linkedPRs.$[link].ciReadAt": new Date("2026-08-02") });
  });

  it("has nothing to read for a merge request or a board with no token", async () => {
    expect(await rereadPullRequest(db, project(), link({ provider: "gitlab" }))).toBeNull();
    expect(await rereadPullRequest(db, project({ githubToken: "" }), link())).toBeNull();
    expect(asked).toEqual([]);
  });

  it("throws what GitHub refused with", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => json({}, 404)));

    await expect(rereadPullRequest(db, project(), link())).rejects.toBeInstanceOf(GitHubRefused);
  });
});
