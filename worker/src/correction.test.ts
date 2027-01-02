import { describe, expect, it, vi } from "vitest";
import { prepareCorrection } from "./correction.js";
import { createDelivery, PullRequestNow, repositoryOfPullRequest } from "./delivery.js";
import { CommandResult } from "./exec.js";

const URL = "https://github.com/acme/api/pull/7";
const HEAD = "a".repeat(40);
const said = (over: object = {}) => JSON.stringify({ state: "OPEN", headRefOid: HEAD, headRefName: "bp-1/worker", baseRefName: "main", isCrossRepository: false, autoMergeRequest: null, ...over });
const AUTO = { enabledAt: "2027-01-01T00:00:00Z" };

/** `gh` in the order it is asked; the last answer repeats. */
function gh(...answers: (string | Partial<CommandResult>)[]) {
  const run = vi.fn(async (_command: string, _args: string[]): Promise<CommandResult> => {
    const next = answers.length > 1 ? answers.shift()! : answers[0];
    return { code: 0, stderr: "", timedOut: false, ...(typeof next === "string" ? { stdout: next } : { stdout: "", ...next }) };
  });
  return { run, delivery: createDelivery({ run }, "/usr/bin/git", "/opt/homebrew/bin/gh", "main") };
}

describe("a pull request as GitHub has it", () => {
  it("is asked for by its address and its own repository", async () => {
    const { run, delivery } = gh(said({ autoMergeRequest: AUTO }));

    expect(await delivery.pullRequest("/repo", URL)).toEqual({ state: "open", head: HEAD, branch: "bp-1/worker", base: "main", fromFork: false, autoMerge: true } satisfies PullRequestNow);
    expect(run.mock.calls[0][1]).toEqual(["pr", "view", URL, "--json", "state,headRefOid,headRefName,baseRefName,isCrossRepository,autoMergeRequest", "--repo", "acme/api"]);
  });

  it.each([
    ["gh failed", { code: 1, stdout: said() }],
    ["no JSON", "not json"],
    ["an unknown state", said({ state: "DRAFTED" })],
    ["a head that is no commit", said({ headRefOid: "--force" })],
    ["a branch that is no branch name", said({ headRefName: "--upload-pack=x" })],
    ["a branch with a refspec in it", said({ headRefName: "a:refs/heads/main" })],
    ["nothing about a fork", said({ isCrossRepository: undefined })],
    ["nothing about auto-merge", said({ autoMergeRequest: undefined })],
  ])("is not known where %s", async (_, answer) => {
    expect(await gh(answer).delivery.pullRequest("/repo", URL)).toBeNull();
  });

  it("has auto-merge turned off only once GitHub shows it as off", async () => {
    const off = gh("", said());
    await expect(off.delivery.turnOffAutoMerge("/repo", URL)).resolves.toBeUndefined();
    expect(off.run.mock.calls[0][1]).toEqual(["pr", "merge", URL, "--disable-auto", "--repo", "acme/api"]);

    await expect(gh("", said({ autoMergeRequest: AUTO })).delivery.turnOffAutoMerge("/repo", URL)).rejects.toThrow("still shows auto-merge as on");
    await expect(gh("", { code: 1 }).delivery.turnOffAutoMerge("/repo", URL)).rejects.toThrow();
  });
});

describe("what a run that corrects a pull request starts from", () => {
  const prepare = (answers: Parameters<typeof gh>, over: { prUrl?: string; remote?: string } = {}) => {
    const { run, delivery } = gh(...answers);
    return prepareCorrection({ prUrl: URL, cwd: "/repo", remote: "git@github.com:Acme/API.git", baseBranch: "main", delivery, ...over }).then((prepared) => ({ prepared, asked: run.mock.calls.length }));
  };

  it("is its newest commit, on its own branch", async () => {
    expect((await prepare([said()])).prepared).toEqual({ kind: "ready", correction: { prUrl: URL, branch: "bp-1/worker", head: HEAD }, autoMergeTurnedOff: false });
  });

  it("is read again after auto-merge was turned off, since it may have merged by then", async () => {
    const { prepared } = await prepare([said({ autoMergeRequest: AUTO }), "", said({ state: "MERGED" }), said({ state: "MERGED" })]);
    expect(prepared).toMatchObject({ kind: "gone", gone: { url: URL, state: "merged" } });
  });

  it("is nothing in another repository than the project's, which GitHub is not asked about", async () => {
    const { prepared, asked } = await prepare([said()], { remote: "https://github.com/acme/web.git" });
    expect(prepared).toMatchObject({ kind: "refused", why: expect.stringContaining("not in the repository this project's work goes to") });
    expect(asked).toBe(0);
  });

  it("names the repository of an address, and none for what is no pull request", () => {
    expect(repositoryOfPullRequest(URL)).toBe("acme/api");
    expect(repositoryOfPullRequest("https://ghe.acme.com/a/b/pull/1")).toBe("ghe.acme.com/a/b");
    expect(repositoryOfPullRequest("https://github.com/acme/api/issues/7")).toBeNull();
  });
});
