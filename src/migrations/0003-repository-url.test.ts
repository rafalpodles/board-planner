import { describe, it, expect, vi, afterEach } from "vitest";
import { Types } from "mongoose";
import { repositoryUrl } from "./0003-repository-url";

function fakeDb(projects: Record<string, unknown>[]) {
  const updateOne = vi.fn(async () => ({ modifiedCount: 1 }));
  const db = { Project: { find: () => ({ select: () => ({ lean: async () => projects }) }), updateOne } };
  return { db: db as never, updateOne };
}

const written = (updateOne: ReturnType<typeof vi.fn>) =>
  (updateOne.mock.calls as unknown as [{ _id: Types.ObjectId }, { $set: { repositoryUrl: string } }][]).map(([filter, update]) => [
    filter._id,
    update.$set.repositoryUrl,
  ]);

afterEach(() => vi.unstubAllEnvs());

describe("0003-repository-url", () => {
  it("fills the url from the legacy pair, leaves a set one, and counts the rest", async () => {
    const set = { _id: new Types.ObjectId(), repositoryUrl: "https://github.com/a/set", githubRepo: "a/old" };
    const github = { _id: new Types.ObjectId(), repositoryUrl: "  ", githubRepo: "a/b" };
    const gitlab = { _id: new Types.ObjectId(), gitlabRepo: "g/c", gitlabHost: "https://git.example.com" };
    const none = { _id: new Types.ObjectId() };
    const { db, updateOne } = fakeDb([set, github, gitlab, none]);

    expect(await repositoryUrl.up(db)).toEqual({ filled: 2, alreadySet: 1, noRepository: 1, githubKeptOverGitlab: 0 });
    expect(written(updateOne)).toEqual([
      [github._id, "https://github.com/a/b"],
      [gitlab._id, "https://git.example.com/g/c"],
    ]);
  });

  it("resolves a bare githubRepo against the instance's own GitHub", async () => {
    vi.stubEnv("GITHUB_API_BASE_URL", "https://ghe.example.com/api/v3");
    const project = { _id: new Types.ObjectId(), githubRepo: "team/app" };
    const { db, updateOne } = fakeDb([project]);

    await repositoryUrl.up(db);

    expect(written(updateOne)).toEqual([[project._id, "https://ghe.example.com/team/app"]]);
  });

  it("keeps GitHub when both are set, and says so", async () => {
    const both = { _id: new Types.ObjectId(), githubRepo: "a/hub", gitlabRepo: "a/lab" };
    const { db, updateOne } = fakeDb([both]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    expect(await repositoryUrl.up(db)).toMatchObject({ filled: 1, githubKeptOverGitlab: 1 });
    expect(written(updateOne)).toEqual([[both._id, "https://github.com/a/hub"]]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("kept a/hub over a/lab"));
    log.mockRestore();
  });

  it("does not count a GitHub-over-GitLab choice that a concurrent save made moot", async () => {
    const { db, updateOne } = fakeDb([{ _id: new Types.ObjectId(), githubRepo: "a/hub", gitlabRepo: "a/lab" }]);
    updateOne.mockResolvedValueOnce({ modifiedCount: 0 });

    expect(await repositoryUrl.up(db)).toMatchObject({ filled: 0, githubKeptOverGitlab: 0 });
  });

  it("writes only while the project still has no url, so a concurrent edit wins", async () => {
    const project = { _id: new Types.ObjectId(), githubRepo: "a/b" };
    const { db, updateOne } = fakeDb([project]);
    updateOne.mockResolvedValueOnce({ modifiedCount: 0 });

    expect(await repositoryUrl.up(db)).toMatchObject({ filled: 0 });
    expect(updateOne).toHaveBeenCalledWith(
      { _id: project._id, $or: [{ repositoryUrl: null }, { repositoryUrl: /^\s*$/ }] },
      { $set: { repositoryUrl: "https://github.com/a/b" } }
    );
  });
});
