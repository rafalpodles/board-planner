import { describe, expect, it } from "vitest";
import { approvalOf, isCurrent, isLeftBehind, pullRequestKey, sameNumberKeys, type GivenApproval } from "./approval";

const COMMIT = "a".repeat(40);
const LATER = "b".repeat(40);
const given = (url: string, commit = COMMIT): GivenApproval => ({ pullRequest: pullRequestKey(url), url, commit, approvedAt: new Date(0) });
const APP = "https://github.com/acme/app";

describe("pullRequestKey", () => {
  it.each([
    ["https://github.com/Acme/App/pull/7", "github.com/acme/app#7"],
    ["https://github.com/acme/app/pull/7/", "github.com/acme/app#7"],
    ["https://gitlab.com/acme/tools/app/-/merge_requests/7", "gitlab.com/acme/tools/app#7"],
    ["https://git.example.com:8443/acme/app/pull/7", "git.example.com/acme/app#7"],
  ])("reads %s as %s", (url, key) => {
    expect(pullRequestKey(url)).toBe(key);
  });
});

describe("approvalOf", () => {
  const board = { repositoryUrl: APP };

  it("finds the one of this pull request, current or not", () => {
    const approvals = [given(`${APP}/pull/8`), given(`${APP}/pull/7`)];
    expect(approvalOf(board, { url: `${APP}/pull/7`, headSha: COMMIT }, approvals)).toBe(approvals[1]);
    expect(approvalOf(board, { url: `${APP}/pull/7`, headSha: LATER }, approvals)).toBe(approvals[1]);
    expect(approvalOf(board, { url: `${APP}/pull/9`, headSha: COMMIT }, approvals)).toBeNull();
  });

  it("takes one given under the repository's old name only at the same commit, number and host", () => {
    const now = (number: number, headSha: string, url = `https://github.com/acme/new/pull/${number}`) => approvalOf({ repositoryUrl: "https://github.com/acme/new" }, { url, headSha }, [given(`${APP}/pull/7`)]);
    expect(now(7, COMMIT)).not.toBeNull();
    expect(now(7, LATER)).toBeNull();
    expect(now(8, COMMIT)).toBeNull();
    expect(now(7, COMMIT, "https://gitlab.com/acme/new/-/merge_requests/7")).toBeNull();
  });

  it("keeps two repositories of one board apart, though they share a number and a commit", () => {
    const two = { repositories: [{ _id: "1", url: APP }, { _id: "2", url: "https://github.com/acme/fork" }] };
    expect(approvalOf(two as never, { url: "https://github.com/acme/fork/pull/7", headSha: COMMIT }, [given(`${APP}/pull/7`)])).toBeNull();
  });

  it("prefers the one at the latest commit to an older one under the address of today", () => {
    const [old, current] = [given("https://github.com/acme/new/pull/7", LATER), given(`${APP}/pull/7`)];
    expect(approvalOf({ repositoryUrl: "https://github.com/acme/new" }, { url: "https://github.com/acme/new/pull/7", headSha: COMMIT }, [old, current])).toBe(current);
  });
});

it("an approval of a pull request whose latest commit nobody read is not current", () => {
  expect(isCurrent({ commit: "" }, { headSha: "" })).toBe(false);
  expect(isCurrent({ commit: COMMIT }, { headSha: null })).toBe(false);
});

it.each([
  ["main", "main", true],
  ["dev", "main", false],
  [null, "main", true],
  ["main", null, true],
])("an approval given for %s is, going into %s, current: %s", (baseBranch, now, current) => {
  expect(isCurrent({ commit: COMMIT, baseBranch }, { headSha: COMMIT, baseBranch: now })).toBe(current);
});

describe("one left behind by a rename", () => {
  const link = { url: "https://github.com/acme/new/pull/7" };

  it("has the same host and number", () => {
    const keys = ["github.com/acme/app#7", "github.com/acme/app#17", "github.com/acme/app#71", "githubxcom/acme/app#7", "gitlab.com/acme/app#7"];
    expect(keys.filter((key) => sameNumberKeys(link.url).test(key))).toEqual(["github.com/acme/app#7"]);
  });

  it("is under an address the board no longer lists, and not under the one of today", () => {
    expect(isLeftBehind({ repositoryUrl: "https://github.com/acme/new" }, given(`${APP}/pull/7`), link)).toBe(true);
    expect(isLeftBehind({ repositoryUrl: APP }, given(`${APP}/pull/7`), link)).toBe(false);
    expect(isLeftBehind({ repositoryUrl: APP }, given(link.url), link)).toBe(false);
  });
});
