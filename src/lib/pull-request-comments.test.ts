import { beforeEach, describe, expect, it, vi } from "vitest";

const safeFetch = vi.fn();
const countInWindow = vi.fn();
const decryptSecret = vi.fn();
vi.mock("@/lib/safe-fetch", async (importOriginal) => ({ ...(await importOriginal<object>()), safeFetch }));
vi.mock("@/lib/rate-limit", () => ({ countInWindow }));
vi.mock("@/lib/encryption", () => ({ decryptSecret }));

const { COMMENT_READS, readPullRequestComments } = await import("./pull-request-comments");
const { MAX_PICKED_COMMENT_CHARS } = await import("./send-back-words");

const { MAX_RESPONSE_BYTES } = await import("./safe-fetch");

const PR = "https://github.com/acme/app/pull/12";
const db = { organisation: "org" } as never;
const project = { _id: "p1", githubToken: "sealed" } as never;
const read = (over: unknown = project) => readPullRequestComments(db, over as never, PR, "u1");

let ids = 0;
const written = (body: string, over = {}) => ({ id: `C${++ids}`, body, createdAt: "2027-01-01T10:00:00Z", url: `${PR}#issuecomment-${ids}`, isMinimized: false, author: { login: "ann", __typename: "User" }, ...over });
const thread = (comments: object[], over = {}) => ({ isResolved: false, isOutdated: false, path: "src/a.ts", line: 12, originalLine: 9, diffSide: "RIGHT", comments: { pageInfo: {}, nodes: comments }, ...over });
const nodes = (list: unknown[], pageInfo = {}) => ({ pageInfo, nodes: list });
const answer = (body: unknown, status = 200, headers = {}) => safeFetch.mockResolvedValue(new Response(JSON.stringify(body), { status, headers }));
const pullRequest = (over = {}) => answer({ data: { repository: { pullRequest: { reviewThreads: nodes([]), reviews: nodes([]), comments: nodes([]), ...over } } } });
const comments = async () => {
  const answered = await read();
  if (!answered.ok) throw new Error(answered.why);
  return answered.comments;
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  countInWindow.mockResolvedValue({ count: 1 });
  decryptSecret.mockReturnValue("token-of-the-board");
});

describe("the comments on a pull request", () => {
  it("are asked of GitHub once, with the board's token and this pull request's numbers", async () => {
    pullRequest();
    expect(await read()).toEqual({ ok: true, comments: [], incomplete: false });

    expect(safeFetch).toHaveBeenCalledOnce();
    const [url, init] = safeFetch.mock.calls[0];
    expect(url).toBe("https://api.github.com/graphql");
    expect(init).toMatchObject({ method: "POST", headers: { Authorization: "Bearer token-of-the-board" } });
    expect(JSON.parse(init.body).variables).toEqual({ owner: "acme", name: "app", number: 12 });
  });

  it("say who wrote them, where, and what GitHub says of them", async () => {
    pullRequest({
      reviewThreads: nodes([thread([written("Round it")], { isResolved: true, isOutdated: true, line: null })]),
      reviews: nodes([written("Looks wrong", { author: { login: "renovate", __typename: "Bot" } })]),
      comments: nodes([written("Hello", { author: null })]),
    });
    expect(await comments()).toEqual([
      expect.objectContaining({ author: "ann", bot: false, place: "src/a.ts:9", resolved: true, outdated: true, text: "Round it", tooLong: false }),
      expect.objectContaining({ author: "renovate", bot: true, place: "", resolved: false, outdated: false, text: "Looks wrong" }),
      expect.objectContaining({ author: "ghost", bot: false, text: "Hello" }),
    ]);
  });

  it("say where a line is only in the code as it was, and take a comment on a whole file", async () => {
    pullRequest({ reviewThreads: nodes([thread([written("a")], { diffSide: "LEFT" }), thread([written("b")], { line: null, originalLine: null })]) });
    expect((await comments()).map(({ place }) => place)).toEqual(["src/a.ts:12 (before the change)", "src/a.ts"]);
  });

  it("are without those nobody sent yet, those GitHub hides and those with no words", async () => {
    pullRequest({
      reviewThreads: nodes([thread([written("a draft", { state: "PENDING" }), written("hidden", { isMinimized: true }), written("kept", { state: "SUBMITTED" })])]),
      reviews: nodes([written("a draft review", { state: "PENDING" }), written(""), written("\u200b \n"), null]),
    });
    expect((await comments()).map(({ text }) => text)).toEqual(["kept"]);
  });

  it("come with the newest conversation first, and each in the order it was written", async () => {
    const at = (day: number) => ({ createdAt: `2027-01-0${day}T10:00:00Z` });
    pullRequest({
      reviewThreads: nodes([thread([written("old", at(1)), written("its reply", at(4))]), thread([written("middle", at(2))])]),
      comments: nodes([written("new", at(3))]),
    });
    expect((await comments()).map(({ text }) => text)).toEqual(["old", "its reply", "new", "middle"]);
  });

  it("are shown without what cannot be seen, and named by what is shown", async () => {
    pullRequest({ comments: nodes([written("Fix\u{e0064} it", { author: { login: "a\u202enn", __typename: "User" } })]) });
    const [hidden] = await comments();
    expect(hidden).toMatchObject({ author: "ann", text: "Fix it" });

    pullRequest({ comments: nodes([written("Fix it"), written("Fix it now"), written("Fix it", { author: { login: "bob" } })]) });
    const [same, edited, other] = await comments();
    expect(same.version).toBe(hidden.version);
    expect(new Set([same.version, edited.version, other.version]).size).toBe(3);
  });

  it.each([
    ["resolved", { isResolved: true }],
    ["outdated", { isOutdated: true }],
    ["on another line", { line: 13 }],
  ])("are no longer the same once one is %s", async (_, over) => {
    const same = written("Round it");
    pullRequest({ reviewThreads: nodes([thread([same]), thread([same]), thread([same], over)]) });
    const [before, again, after] = await comments();
    expect(again.version).toBe(before.version);
    expect(after.version).not.toBe(before.version);
  });

  it("cannot be picked over the limit, and are named by the whole text", async () => {
    const long = "a".repeat(MAX_PICKED_COMMENT_CHARS);
    pullRequest({ comments: nodes([written(long), written(`${long}b`), written(`${long}c`)]) });
    const [fits, one, other] = await comments();
    expect(fits.tooLong).toBe(false);
    expect(one).toMatchObject({ tooLong: true, text: long });
    expect(one.version).not.toBe(other.version);
  });

  it("link only to the pull request itself", async () => {
    pullRequest({ comments: nodes([written("a", { url: "javascript:alert(1)" }), written("b", { url: `${PR}0#x` }), written("c", { url: `${PR}#issuecomment-1` })]) });
    expect((await comments()).map(({ url }) => url)).toEqual(["", "", `${PR}#issuecomment-1`]);
  });

  it.each([
    ["older ones", { comments: nodes([written("a")], { hasPreviousPage: true }) }],
    ["more replies", { reviewThreads: nodes([{ ...thread([]), comments: nodes([written("a")], { hasNextPage: true }) }]) }],
    ["more reviews with words than are shown", { reviews: nodes(Array.from({ length: 31 }, () => written("a"))) }],
    ["a kind it could not read", { comments: nodes([written("a")]), reviews: null }],
  ])("say that there are %s", async (_, over) => {
    pullRequest(over);
    expect(await read()).toMatchObject({ ok: true, incomplete: true });
  });

  it("say where GitHub failed to answer for some, which is not the same as there being more", async () => {
    pullRequest({ comments: nodes([written("a")], { hasPreviousPage: true }) });
    expect(await read()).not.toHaveProperty("partial");
    pullRequest({ comments: nodes([written("a")]), reviews: null });
    expect(await read()).toMatchObject({ partial: true });
    answer({ data: { repository: { pullRequest: { reviewThreads: nodes([null]), reviews: nodes([]), comments: nodes([written("a")]) } } }, errors: [{ type: "INTERNAL" }] });
    expect(await read()).toMatchObject({ ok: true, incomplete: true, partial: true });
  });
});

describe("comments that could not be read", () => {
  it.each([
    ["access", "no access, which GitHub says with a 200", () => answer({ data: { repository: { pullRequest: null } }, errors: [{ type: "FORBIDDEN" }] })],
    ["access", "no access to any of them", () => answer({ data: { repository: { pullRequest: { comments: nodes([null]) } } }, errors: [{ type: "FORBIDDEN" }] })],
    ["access", "a repository the token cannot see", () => answer({ data: { repository: null }, errors: [{ type: "NOT_FOUND" }] })],
    ["access", "a 403", () => answer({ message: "Resource not accessible" }, 403)],
    ["token", "a token GitHub does not know", () => answer({ message: "Bad credentials" }, 401)],
    ["limit", "a limit told with a 200", () => answer({ errors: [{ type: "RATE_LIMITED" }] })],
    ["limit", "a limit told with a 403", () => answer({ message: "API rate limit exceeded for user" }, 403)],
    ["answer", "a failure of GitHub's own", () => answer({ errors: [{ message: "Something went wrong" }] })],
    ["answer", "a 502", () => answer({}, 502)],
    ["answer", "no connection", () => safeFetch.mockRejectedValue(new TypeError("fetch failed"))],
    ["size", "an answer over the limit", () => safeFetch.mockResolvedValue(new Response("ż".repeat(MAX_RESPONSE_BYTES)))],
    ["answer", "an answer that breaks off", () => safeFetch.mockResolvedValue(new Response('{"data":'))],
    ["answer", "a token that does not open", () => decryptSecret.mockImplementation(() => { throw new Error("bad key"); })],
  ])("say %s for %s", async (why, _, arrange) => {
    arrange();
    expect(await read()).toEqual({ ok: false, why });
  });

  it("are not asked for without a token, nor by somebody who asked too often", async () => {
    expect(await read({ _id: "p1" })).toEqual({ ok: false, why: "none" });
    countInWindow.mockResolvedValue({ count: COMMENT_READS + 1 });
    expect(await read()).toEqual({ ok: false, why: "often" });
    expect(countInWindow).toHaveBeenCalledExactlyOnceWith("pr-comments:p1:u1", 600_000);
    expect(safeFetch).not.toHaveBeenCalled();
  });
});
