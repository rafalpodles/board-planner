import { describe, it, expect, vi } from "vitest";
import { Types } from "mongoose";
import { projectRepositories } from "./0001-project-repositories";

function fakeDb(projects: Record<string, unknown>[]) {
  const updateOne = vi.fn(async () => ({ modifiedCount: 1 }));
  const db = { Project: { find: () => ({ select: () => ({ lean: async () => projects }) }), updateOne } };
  return { db: db as never, updateOne };
}

const listed = { _id: new Types.ObjectId(), repositoryUrl: "https://github.com/a/b", repositories: [{ url: "https://github.com/a/b" }] };
const bare = { _id: new Types.ObjectId(), repositoryUrl: "https://github.com/a/c", repositories: [] };
const legacy = { _id: new Types.ObjectId(), githubRepo: "a/d" };
const none = { _id: new Types.ObjectId() };
const huge = { _id: new Types.ObjectId(), repositoryUrl: `https://github.com/${"x".repeat(2048)}` };

describe("0001-project-repositories", () => {
  it("lists the repository a project names today, and counts the rest", async () => {
    const { db, updateOne } = fakeDb([listed, bare, legacy, none, huge]);

    expect(await projectRepositories.up(db)).toEqual({ filled: 2, alreadyListed: 1, noRepository: 1, tooLong: 1 });

    const written = (updateOne.mock.calls as unknown as [Record<string, unknown>, { $set: { repositories: { url: string }[] } }][]).map(
      ([filter, update]) => [filter._id, update.$set.repositories.map((entry) => entry.url)]
    );
    expect(written).toEqual([
      [bare._id, ["https://github.com/a/c"]],
      [legacy._id, ["https://github.com/a/d"]],
    ]);
  });

  it("writes only to a project that still has no list, so a concurrent edit is not overwritten", async () => {
    const { db, updateOne } = fakeDb([bare]);

    await projectRepositories.up(db);

    expect(updateOne).toHaveBeenCalledWith(
      { _id: bare._id, $or: [{ repositories: null }, { repositories: { $size: 0 } }] },
      { $set: { repositories: [expect.objectContaining({ url: "https://github.com/a/c", name: "" })] } }
    );
  });

  it("counts a project another writer listed first as not filled", async () => {
    const { db, updateOne } = fakeDb([bare]);
    updateOne.mockResolvedValueOnce({ modifiedCount: 0 });

    expect(await projectRepositories.up(db)).toMatchObject({ filled: 0 });
  });
});
