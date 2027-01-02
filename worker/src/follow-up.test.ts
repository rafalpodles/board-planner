import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiClient, CiAnswer, FailedOnCommit } from "./api.js";
import { anyToFollow, createFollowedPullRequests, FOLLOW_INTERVAL_MS, FOLLOW_LIMIT_MS, type Followed, followPullRequests } from "./follow-up.js";
import type { Causes, GithubCi, PullRequestCi } from "./github-ci.js";
import type { OutboxOp } from "./outbox.js";

const PR = "https://github.com/acme/api/pull/12";
const HEAD = "a".repeat(40);
const DELIVERED = Date.parse("2027-01-02T10:00:00Z");
const entry: Followed = { projectId: "p1", taskId: "t1", taskKey: "BP-1", runId: "r1", prUrl: PR, head: HEAD, queuedAt: new Date(DELIVERED).toISOString() };
const check = (name: string, over: Partial<FailedOnCommit> = {}): FailedOnCommit => ({ name, url: `https://github.com/acme/api/actions/runs/7/job/${name.length}`, job: name.length, blocks: true, cancelled: false, onBase: false, ...over });
const TEST = check("test");
const LINK = "[`test`](https://github.com/acme/api/actions/runs/7/job/4)";

let text: string;
let now: number;
let said: OutboxOp[];
let pending: number;
let github: { look: PullRequestCi | "no access" | null; causes: Causes | null; rerun: string };
let board: { answer: CiAnswer; start: CiAnswer };
const asks = vi.fn<ApiClient["ci"]>();
const rerun = vi.fn<GithubCi["rerun"]>();
const log = vi.fn();
const followed = () => createFollowedPullRequests({ read: () => text, write: (next) => void (text = next) }, log);

const red = (over: Partial<Extract<CiAnswer, { state: "red" }>> = {}): CiAnswer => ({ state: "red", base: "main", failed: [TEST], round: 1, of: 2, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  text = "";
  now = DELIVERED + FOLLOW_INTERVAL_MS;
  said = [];
  pending = 0;
  github = { look: { state: "open", head: HEAD, finished: true, runs: [7] }, causes: { real: [TEST], cut: [], runs: [], onBase: [] }, rerun: "" };
  board = { answer: red(), start: { state: "started", round: 1, of: 2 } };
  asks.mockImplementation(async (_, start) => (start ? board.start : board.answer));
  rerun.mockImplementation(async () => github.rerun);
  followed().add(entry);
});

async function pass(): Promise<string[]> {
  const before = said.length;
  await followPullRequests({
    followed: followed(),
    api: { ci: asks },
    ci: { look: async () => github.look, causes: async () => github.causes, rerun, log: async () => null },
    cwd: "/state",
    outbox: { add: (op) => void said.push(op), pending: () => pending },
    now: () => now,
    log,
  });
  now += FOLLOW_INTERVAL_MS;
  return said.slice(before).map((op) => (op.kind === "comment" ? op.body : op.kind));
}
const watching = () => followed().list().map(({ taskId }) => taskId);

describe("following CI of a delivered pull request", () => {
  it("has the board start a round for what failed, and says which it is with a link to the job", async () => {
    expect(await pass()).toEqual([`Correction 1 of 2: CI failed on ${LINK}.`]);
    expect(asks.mock.calls).toEqual([
      [{ taskId: "t1", runId: "r1", pullRequest: PR, head: HEAD }],
      [{ taskId: "t1", runId: "r1", pullRequest: PR, head: HEAD }, ["job:4"]],
    ]);
    expect(said[0]).toMatchObject({ projectId: "p1", taskId: "t1" });
    expect(watching()).toEqual([]);
  });

  it("asks at most every two minutes, and not in the first two", async () => {
    now = DELIVERED + FOLLOW_INTERVAL_MS - 1;
    expect(anyToFollow(followed(), now)).toBe(false);
    await pass();
    expect(asks).not.toHaveBeenCalled();
    github.look = { state: "open", head: HEAD, finished: false, runs: [] };
    now = DELIVERED + FOLLOW_INTERVAL_MS;
    expect(anyToFollow(followed(), now)).toBe(true);
    await pass();
    expect(anyToFollow(followed(), now - 1)).toBe(false);
  });

  it("starts nothing while anything there still runs, and asks the board nothing", async () => {
    github.look = { state: "open", head: HEAD, finished: false, runs: [] };
    expect(await pass()).toEqual([]);
    expect(asks).not.toHaveBeenCalled();
    expect(watching()).toEqual(["t1"]);
  });

  it("waits while the board still misses what the run reported", async () => {
    pending = 1;
    expect(await pass()).toEqual([]);
    expect(asks).not.toHaveBeenCalled();
    expect(watching()).toEqual(["t1"]);
  });

  it.each<[string, () => void]>([
    ["GitHub does not answer", () => (github.look = null)],
    ["GitHub does not say what is behind it", () => (github.causes = null)],
    ["the board says to wait", () => (board.answer = { state: "wait" })],
    ["the board has changed its mind by the start", () => (board.start = { state: "wait" })],
    ["the board is down", () => asks.mockRejectedValue(new Error("502"))],
  ])("goes on watching where %s", async (_, happens) => {
    happens();
    expect(await pass()).toEqual([]);
    expect(watching()).toEqual(["t1"]);
  });

  it.each<[string, () => void]>([
    ["it was merged", () => (github.look = { state: "merged", head: HEAD, finished: false, runs: [] })],
    ["it was closed", () => (github.look = { state: "closed", head: HEAD, finished: false, runs: [] })],
    ["CI is green", () => (board.answer = { state: "green" })],
    ["another run has the task, which pushed there itself", () => {
      github.look = { state: "open", head: "b".repeat(40), finished: false, runs: [] };
      board.answer = { state: "over", why: "superseded" };
    }],
    ["the agent was switched off", () => (board.answer = { state: "over", why: "switched-off" })],
    ["another machine started the round", () => (board.start = { state: "over", why: "told" })],
  ])("stops without a word where %s", async (_, happens) => {
    happens();
    expect(await pass()).toEqual([]);
    expect(watching()).toEqual([]);
  });

  it("stops for good where a person pushed, and says so once", async () => {
    github.look = { state: "open", head: "b".repeat(40), finished: true, runs: [7] };
    board.answer = { state: "over", why: "another-head" };
    expect(await pass()).toEqual([`${PR} has commits this worker did not push, so its CI is not followed any more.`]);
    expect(watching()).toEqual([]);
    expect(await pass()).toEqual([]);
  });

  it("says once that the board's token cannot read the results", async () => {
    board.answer = { state: "over", why: "no-access" };
    expect(await pass()).toEqual(["CI isn't followed: the board's GitHub token can't read its results."]);
    expect(watching()).toEqual([]);
  });

  it("says once that its own account cannot", async () => {
    github.look = "no access";
    expect(await pass()).toEqual(["CI isn't followed: this worker's GitHub account can't read its results."]);
    expect(watching()).toEqual([]);
  });

  it("starts nothing for a newer commit, whatever the board answers", async () => {
    github.look = { state: "open", head: "b".repeat(40), finished: true, runs: [7] };
    expect(await pass()).toEqual([]);
    expect(asks).toHaveBeenCalledTimes(1);
  });

  it("leaves a third round to a person", async () => {
    board.answer = red({ round: 3 });
    expect(await pass()).toEqual([`CI is still red after 2 corrections: ${LINK}.`]);
    expect(asks).toHaveBeenCalledTimes(1);
    expect(watching()).toEqual([]);
  });

  it("does not send back what fails on the base branch too", async () => {
    board.answer = red({ failed: [check("test", { onBase: true }), check("docs", { blocks: false })] });
    github.causes = { real: [], cut: [], runs: [], onBase: [TEST] };
    expect(await pass()).toEqual([`CI fails on ${LINK}, and on \`main\` as well, so it was not sent back to the agent.`]);
    expect(watching()).toEqual([]);
  });

  it("runs what was cancelled again, once, and then leaves it to a person", async () => {
    github.causes = { real: [], cut: [TEST], runs: [{ id: 7, once: true }], onBase: [] };
    expect(await pass()).toEqual([]);
    expect(rerun.mock.calls).toEqual([["/state", PR, 7]]);
    expect(watching()).toEqual(["t1"]);

    expect(await pass()).toEqual([`CI did not finish on ${LINK}. It is yours to run again.`]);
    expect(rerun).toHaveBeenCalledTimes(1);
    expect(asks.mock.calls.every(([, start]) => !start)).toBe(true);
    expect(watching()).toEqual([]);
  });

  it("has noted the second run before it asks for it", async () => {
    github.causes = { real: [], cut: [TEST], runs: [{ id: 7, once: true }], onBase: [] };
    rerun.mockImplementation(async () => {
      expect(followed().list()[0].rerun).toBe(true);
      return "";
    });
    await pass();
    expect(rerun).toHaveBeenCalled();
  });

  it.each<[string, () => void, string]>([
    ["GitHub refuses it", () => (github.rerun = "Must have `admin` rights"), `CI did not finish on ${LINK}, and GitHub did not let this worker run it again: \`Must have admin rights\``],
    ["it has run twice already", () => (github.causes!.runs = [{ id: 7, once: false }]), `CI did not finish on ${LINK}. It is yours to run again.`],
    ["nothing there can be run again", () => (github.causes!.runs = []), `CI did not finish on ${LINK}. It is yours to run again.`],
  ])("leaves what was cancelled to a person where %s", async (_, happens, comment) => {
    github.causes = { real: [], cut: [TEST], runs: [{ id: 7, once: true }], onBase: [] };
    happens();
    expect(await pass()).toEqual([comment]);
    expect(rerun.mock.calls.length).toBeLessThanOrEqual(1);
    expect(asks.mock.calls.every(([, start]) => !start)).toBe(true);
    expect(watching()).toEqual([]);
  });

  it("sends what really failed and not what was cancelled beside it", async () => {
    github.causes = { real: [TEST], cut: [check("slow")], runs: [{ id: 7, once: true }], onBase: [] };
    await pass();
    expect(asks.mock.calls[1][1]).toEqual(["job:4"]);
    expect(rerun).not.toHaveBeenCalled();
  });

  it("names five at most, as text a name cannot get out of, and links only to an address it can write", async () => {
    const real = [check("a`b\n[x](y)", { url: "https://github.com/a) [z](https://evil.example" }), check("coverage", { url: null, job: null }), ...["c1", "c22", "c333", "c4444"].map((name) => check(name))];
    github.causes = { real, cut: [], runs: [], onBase: [] };
    const [comment] = await pass();
    expect(comment).toContain("CI failed on `a b [x](y)`, `coverage`, [`c1`](");
    expect(comment).toMatch(/ and 1 more\.$/);
    expect(asks.mock.calls[1][1]).toContain("check:coverage");
  });

  it("gives up after thirty days, and takes no half-written entry from its file", async () => {
    github.look = null;
    now = DELIVERED + FOLLOW_LIMIT_MS + 1;
    await pass();
    expect(watching()).toEqual([]);
    followed().add({ ...entry, queuedAt: "soon" });
    await pass();
    expect(watching()).toEqual([]);
    text = JSON.stringify([{ ...entry, head: 7 }, { taskId: "t2" }, null, entry]);
    expect(watching()).toEqual(["t1"]);
  });
});
