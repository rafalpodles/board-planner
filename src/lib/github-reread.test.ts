import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Types } from "mongoose";

const { syncGithubPullRequest, rereadPullRequest, countInWindow, recordTokenRejected, stillServed } = vi.hoisted(() => ({
  syncGithubPullRequest: vi.fn(),
  rereadPullRequest: vi.fn(),
  countInWindow: vi.fn(),
  recordTokenRejected: vi.fn(),
  stillServed: vi.fn(),
}));
vi.mock("@/lib/github-sync", () => ({ syncGithubPullRequest, rereadPullRequest }));
vi.mock("@/lib/rate-limit", () => ({ countInWindow }));
vi.mock("@/lib/repository-connection", () => ({ recordTokenRejected }));
vi.mock("@/lib/organisation-jobs", () => ({ stillServed }));

const { askForReread, concernsBoard, rereadWhenQuiet, JOIN_WINDOW_MS, REREAD_LEASE_MS, REREADS_PER_HOUR } = await import("./github-reread");
const { GitHubRateLimited, GitHubRefused } = await import("./github");

const BOARD = new Types.ObjectId("0000000000000000000000c3");
const ID = String(BOARD);
const REPOSITORY = "https://github.com/owner/board";
const SHA = "a".repeat(40);

type Row = { asked: number; pulls: number[]; mentioned: number[]; leaseId: string; leaseUntil: Date | null } & Record<string, unknown>;
let rows: Row[];
let project: Record<string, unknown> | null;
let links: Record<string, unknown>[];
const projectUpdateOne = vi.fn();

const lean = <T>(value: T) => ({ lean: async () => structuredClone(value) });
const rowOf = (filter: Record<string, unknown>) => rows.find((r) => r.repository === filter.repository && r.sha === filter.sha);

// What MongoDB does with the three writes the joining is made of, each of them atomic
const GithubReread = {
  updateOne: vi.fn(async (filter: Record<string, unknown>, update: { $push?: Record<string, { $each: number[]; $slice: number }>; $set: object }) => {
    let row = rowOf(filter);
    if (!update.$push) {
      const matched = !!row && row.leaseId === filter.leaseId && row.asked === filter.asked;
      if (matched) Object.assign(row!, update.$set);
      return { matchedCount: matched ? 1 : 0 };
    }
    if (!row) rows.push((row = { ...filter, asked: 0, pulls: [], mentioned: [], leaseId: "", leaseUntil: null }));
    row.asked += 1;
    for (const field of ["pulls", "mentioned"] as const) row[field] = [...row[field], ...update.$push[field].$each].slice(update.$push[field].$slice);
    Object.assign(row, update.$set);
    return { matchedCount: 1 };
  }),
  findOneAndUpdate: vi.fn((filter: Record<string, unknown>, update: { $set: object; $inc?: { asked: number } }) => {
    const row = rowOf(filter);
    const claimable = row && row.asked > 0 && (!row.leaseUntil || row.leaseUntil < new Date());
    if (!row || (filter.asked ? !claimable : row.leaseId !== filter.leaseId)) return lean(null);
    Object.assign(row, update.$set);
    row.asked += update.$inc?.asked ?? 0;
    return lean(row);
  }),
};
const db = {
  organisation: new Types.ObjectId(),
  GithubReread,
  Project: { findById: () => ({ lean: async () => project }), updateOne: projectUpdateOne },
  Task: { find: () => lean([{ linkedPRs: links }]) },
} as never;

const link = (number: number, over: Record<string, unknown> = {}) => ({ provider: "github", number, url: `https://github.com/Owner/Board/pull/${number}`, state: "open", headSha: SHA, ...over });
const round = (over: Record<string, unknown> = {}) => ({ ok: true, prsLinked: 1, prsUnlinked: 0, prsOvertaken: 0, ciUnread: false, ...over });
const about = (over: Record<string, unknown> = {}) => ({ repository: REPOSITORY, sha: SHA, pulls: [], mentioned: [], ...over });
const deliver = async (over: Record<string, unknown> = {}) => {
  const subject = about(over);
  await askForReread(db, ID, subject);
  return rereadWhenQuiet(db, ID, subject);
};
const result = () =>
  (projectUpdateOne.mock.calls.filter(([, update]) => "githubWebhook.lastDelivery.result" in update.$set) as [Record<string, string>, { $set: Record<string, string> }][]).map(
    ([filter, { $set }]) => [filter["githubWebhook.lastDelivery.sha"], $set["githubWebhook.lastDelivery.result"]]
  );

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  rows = [];
  project = { _id: BOARD, key: "BP", repositoryUrl: "https://github.com/Owner/Board", githubToken: "sealed" };
  links = [link(1)];
  stillServed.mockResolvedValue(true);
  countInWindow.mockResolvedValue({ count: 1 });
  rereadPullRequest.mockResolvedValue({ ci: "success" });
  syncGithubPullRequest.mockResolvedValue(round());
});
afterEach(() => vi.useRealTimers());

describe("deliveries for one commit are joined (BP-1256)", () => {
  it("asks GitHub once for a burst, whichever processes took it", async () => {
    const burst = [];
    for (let i = 0; i < 40; i++) {
      burst.push(deliver());
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.runAllTimersAsync();
    await Promise.all(burst);

    expect(rereadPullRequest).toHaveBeenCalledTimes(1);
    expect(rows[0]).toMatchObject({ asked: 0, leaseUntil: null });
    expect(result()).toEqual([[SHA, "stored"]]);
  });

  it("asks within the window of the first delivery, however long the burst lasts", async () => {
    void deliver();
    for (let at = 0; at < JOIN_WINDOW_MS; at += 500) {
      void deliver();
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(rereadPullRequest).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
  });

  it("asks once more when the burst ends while GitHub is being asked, and no more after that", async () => {
    rereadPullRequest.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve({ ci: "running" }), 10_000)));
    const first = deliver();
    await vi.advanceTimersByTimeAsync(JOIN_WINDOW_MS + 100);
    expect(rereadPullRequest).toHaveBeenCalledTimes(1);

    const late = [deliver(), deliver()];
    await vi.advanceTimersByTimeAsync(JOIN_WINDOW_MS + 100);
    expect(rereadPullRequest).toHaveBeenCalledTimes(1);

    await vi.runAllTimersAsync();
    await Promise.all([first, ...late]);
    expect(rereadPullRequest).toHaveBeenCalledTimes(2);
    expect(result()).toEqual([[SHA, "stored"], [SHA, "stored"]]);
    expect(rows[0].asked).toBe(0);
  });

  it("takes a commit over from a process that died, once its lease has run out", async () => {
    await askForReread(db, ID, about());
    Object.assign(rows[0], { leaseId: "dead", leaseUntil: new Date(Date.now() + REREAD_LEASE_MS) });
    void deliver();
    await vi.advanceTimersByTimeAsync(JOIN_WINDOW_MS);
    expect(rereadPullRequest).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(REREAD_LEASE_MS);
    await Promise.all([deliver(), vi.runAllTimersAsync()]);
    expect(rereadPullRequest).toHaveBeenCalledTimes(1);
    expect(rows[0].asked).toBe(0);
  });

  it("reads two commits apart", async () => {
    links = [link(1), link(2, { headSha: "b".repeat(40) })];
    await Promise.all([deliver(), deliver({ sha: "b".repeat(40) }), vi.runAllTimersAsync()]);
    expect(rereadPullRequest.mock.calls.map(([, , l]) => l.number)).toEqual([1, 2]);
  });

  it("asks again when the first insert raced another one", async () => {
    GithubReread.updateOne.mockRejectedValueOnce(Object.assign(new Error("dup"), { code: 11000 }));
    await askForReread(db, ID, about());
    expect(rows[0].asked).toBe(1);
  });
});

describe("what a reread asks GitHub (BP-1256)", () => {
  const settle = async (over: Record<string, unknown> = {}) => {
    const done = deliver(over);
    await vi.runAllTimersAsync();
    await done;
    return result().at(-1)![1];
  };

  it("reads a pull request by its number even when no task holds it yet, and not twice", async () => {
    expect(await settle({ pulls: [1] })).toBe("stored");
    expect(syncGithubPullRequest).toHaveBeenCalledExactlyOnceWith(db, project, "https://github.com/Owner/Board", 1);
    expect(rereadPullRequest).not.toHaveBeenCalled();
  });

  it("asks nothing about a commit no task holds", async () => {
    links = [link(1, { headSha: "b".repeat(40) }), link(2, { provider: "gitlab" })];
    expect(await settle()).toBe("no_task");
    expect(rereadPullRequest).not.toHaveBeenCalled();
    expect(countInWindow).not.toHaveBeenCalled();
  });

  it("finds the pull request a check names when its new commit is not stored yet", async () => {
    links = [link(1, { headSha: "b".repeat(40) })];
    expect(await settle({ mentioned: [1] })).toBe("stored");
    expect(rereadPullRequest).toHaveBeenCalledTimes(1);
    expect(rereadPullRequest).toHaveBeenCalledWith(db, project, links[0], { acceptRecent: true });
  });

  it("leaves one closed without merging alone", async () => {
    links = [link(1, { state: "closed" })];
    expect(await settle()).toBe("no_task");
  });

  it("asks the repository the delivery names, on a board of several", async () => {
    project = { ...project, repositories: [{ _id: "r1", url: "https://github.com/owner/docs" }, { _id: "r2", url: "https://github.com/owner/board" }] };
    links = [link(1), link(1, { url: "https://github.com/owner/docs/pull/1" })];
    await settle({ pulls: [3] });
    expect(syncGithubPullRequest).toHaveBeenCalledExactlyOnceWith(db, project, "https://github.com/owner/board", 3);
    expect(rereadPullRequest.mock.calls.map(([, , l]) => l.url)).toEqual(["https://github.com/Owner/Board/pull/1"]);
  });

  it("lets GitHub confirm a renamed repository through the pull request a task holds", async () => {
    project = { ...project, repositoryUrl: "https://github.com/owner/old-name" };
    expect(await settle({ pulls: [1] })).toBe("stored");
    expect(syncGithubPullRequest).not.toHaveBeenCalled();
    expect(rereadPullRequest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no_token", { githubToken: "" }],
    ["token_rejected", { githubConnection: { rejectedAt: new Date() } }],
    ["paused", { githubConnection: { pausedUntil: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000) } }],
  ])("asks nothing and says %s", async (said, over) => {
    project = { ...project, ...over };
    expect(await settle({ pulls: [1] })).toBe(said);
    expect(syncGithubPullRequest).not.toHaveBeenCalled();
    expect(rereadPullRequest).not.toHaveBeenCalled();
  });

  it("asks nothing for an organisation suspended meanwhile", async () => {
    stillServed.mockResolvedValue(false);
    expect(await settle()).toBe("failed");
    expect(rereadPullRequest).not.toHaveBeenCalled();
  });

  it("stops at the hourly cap of a board", async () => {
    countInWindow.mockResolvedValueOnce({ count: REREADS_PER_HOUR }).mockResolvedValueOnce({ count: REREADS_PER_HOUR + 1 });
    links = [link(1), link(2)];
    expect(await settle()).toBe("capped");
    expect(rereadPullRequest).toHaveBeenCalledTimes(1);
    expect(countInWindow.mock.calls[0][0]).toContain(ID);
  });

  it("remembers until when GitHub asked to be left alone", async () => {
    const until = new Date("2030-01-01");
    links = [link(1), link(2)];
    rereadPullRequest.mockRejectedValueOnce(new GitHubRateLimited("slow down", until));
    expect(await settle()).toBe("paused");
    expect(rereadPullRequest).toHaveBeenCalledTimes(1);
    expect(projectUpdateOne).toHaveBeenCalledWith({ _id: BOARD, githubToken: "sealed" }, { $set: { "githubConnection.pausedUntil": until } }, { timestamps: false });
  });

  it("marks a token GitHub no longer takes", async () => {
    rereadPullRequest.mockRejectedValueOnce(new GitHubRefused(401));
    expect(await settle()).toBe("token_rejected");
    expect(recordTokenRejected).toHaveBeenCalledExactlyOnceWith(db, BOARD, "github", "sealed");
  });

  it("says when CI was not among what GitHub answered", async () => {
    rereadPullRequest.mockResolvedValueOnce({ ci: "unknown" });
    expect(await settle()).toBe("ci_unread");
    syncGithubPullRequest.mockResolvedValueOnce(round({ ciUnread: true }));
    expect(await settle({ pulls: [1] })).toBe("ci_unread");
  });

  it("looks at CI of a merged one although the round has read its pull request, and believes that look", async () => {
    links = [link(1, { state: "merged" })];
    syncGithubPullRequest.mockResolvedValue(round({ ciUnread: true }));
    expect(await settle({ pulls: [1] })).toBe("stored");
    expect(rereadPullRequest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["stored", { prsLinked: 0, prsUnlinked: 1 }],
    ["stored", { prsLinked: 0, prsOvertaken: 1 }],
    ["no_task", { prsLinked: 0 }],
  ])("says %s for a round that answered %o", async (said, over) => {
    links = [];
    syncGithubPullRequest.mockResolvedValueOnce(round(over));
    expect(await settle({ pulls: [1] })).toBe(said);
  });

  it("says why when GitHub refused, and still reads the rest", async () => {
    links = [link(1), link(2)];
    rereadPullRequest.mockRejectedValueOnce(new GitHubRefused(404));
    expect(await settle()).toBe("failed");
    expect(rereadPullRequest).toHaveBeenCalledTimes(2);
    expect(projectUpdateOne.mock.calls.at(-1)![1].$set["githubWebhook.lastDelivery.detail"]).toContain("404");
  });

  it("says why when the round could not begin", async () => {
    links = [];
    syncGithubPullRequest.mockResolvedValueOnce({ ok: false, status: 400, error: "No repository" });
    expect(await settle({ pulls: [1] })).toBe("failed");
    expect(projectUpdateOne.mock.calls.at(-1)![1].$set["githubWebhook.lastDelivery.detail"]).toBe("No repository");
  });

  it("keeps no number once it is answered, and a bounded few before that", async () => {
    for (let n = 1; n <= 80; n++) await askForReread(db, ID, about({ pulls: [n], mentioned: [n] }));
    expect([rows[0].pulls.length, rows[0].mentioned.length]).toEqual([50, 50]);

    links = [];
    expect(await settle({ pulls: [80] })).toBe("stored");
    expect(syncGithubPullRequest.mock.calls.map(([, , , n]) => n)).toEqual([80, 79, 78, 77, 76, 75, 74, 73, 72, 71]);
    expect(rows[0]).toMatchObject({ asked: 0, pulls: [], mentioned: [] });
  });

  const held = { pulls: [1], mentioned: [2] };
  it.each([
    ["failed", () => syncGithubPullRequest.mockRejectedValueOnce(new GitHubRefused(502))],
    ["paused", () => syncGithubPullRequest.mockRejectedValueOnce(new GitHubRateLimited("slow down", new Date()))],
    ["capped", () => countInWindow.mockResolvedValueOnce({ count: REREADS_PER_HOUR + 1 })],
    ["token_rejected", () => syncGithubPullRequest.mockRejectedValueOnce(new GitHubRefused(401))],
    ["no_token", () => (project = { ...project, githubToken: "" })],
  ])("keeps the numbers of a delivery that was %s, for the next one", async (said, go) => {
    links = [];
    go();
    expect(await settle(held)).toBe(said);
    expect(rows[0]).toMatchObject({ asked: 0, ...held });

    project = { ...project, githubToken: "sealed" };
    syncGithubPullRequest.mockClear();
    expect(await settle()).toBe("stored");
    expect(syncGithubPullRequest).toHaveBeenCalledExactlyOnceWith(db, project, "https://github.com/Owner/Board", 1);
    expect(rows[0]).toMatchObject({ pulls: [], mentioned: [] });
  });

  it("keeps the number of one that came while GitHub was being asked", async () => {
    links = [];
    syncGithubPullRequest.mockImplementationOnce(async () => {
      await askForReread(db, ID, about({ pulls: [2] }));
      return round();
    });
    await settle({ pulls: [1] });
    expect(syncGithubPullRequest.mock.calls.map(([, , , n]) => n)).toEqual([1, 2, 1]);
  });

  it("gives the commit back after a failure, so the next delivery is answered", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    rereadPullRequest.mockRejectedValueOnce(new Error("socket hang up"));
    expect(await settle()).toBe("failed");
    expect(rows[0]).toMatchObject({ asked: 0, leaseUntil: null });
    expect(await settle()).toBe("stored");
  });
});

describe("whether a delivery concerns the board (BP-1256)", () => {
  it("is so for a repository it lists, however it is spelled", async () => {
    links = [];
    expect(await concernsBoard(db, ID, about())).toBe(true);
    project = { _id: BOARD, githubRepo: "owner/board" };
    expect(await concernsBoard(db, ID, about())).toBe(true);
  });

  it("is not so for another repository, even one that holds the same commit", async () => {
    const fork = about({ repository: "https://github.com/someone/board", pulls: [1] });
    expect(await concernsBoard(db, ID, fork)).toBe(false);
  });

  it("is so for a repository a task holds the pull request under", async () => {
    project = { ...project, repositoryUrl: "https://github.com/owner/old-name" };
    expect(await concernsBoard(db, ID, about())).toBe(true);
    links = [];
    expect(await concernsBoard(db, ID, about())).toBe(false);
  });

  it("is not so for a board that is gone", async () => {
    project = null;
    expect(await concernsBoard(db, ID, about())).toBe(false);
  });
});
