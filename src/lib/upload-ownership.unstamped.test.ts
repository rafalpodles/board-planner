import { describe, it, expect, vi, afterEach } from "vitest";
import mongoose from "mongoose";
import { organisationUploads } from "./upload-ownership";

const ORGANISATION = new mongoose.Types.ObjectId();
const FILE = new mongoose.Types.ObjectId();

function connect() {
  const files = {
    find: vi.fn(() => ({ toArray: async () => [] })),
    updateOne: vi.fn(async () => ({ modifiedCount: 1 })),
  };
  Object.defineProperty(mongoose.connection, "db", { get: () => ({ collection: () => files }), configurable: true });
  return files;
}

afterEach(() => {
  Object.defineProperty(mongoose.connection, "db", { get: () => undefined, configurable: true });
});

describe("the uploads a migration stamps", () => {
  it("are this organisation's files with no board recorded", async () => {
    const files = connect();
    await organisationUploads({ organisation: ORGANISATION } as never)!.unstamped();
    expect(files.find).toHaveBeenCalledWith({ "metadata.organisation": ORGANISATION, "metadata.project": { $in: [null, ""] } });
  });

  it("get a board only while they have none, and only in this organisation", async () => {
    const files = connect();
    expect(await organisationUploads({ organisation: ORGANISATION } as never)!.stamp(FILE, "board")).toBe(true);
    expect(files.updateOne).toHaveBeenCalledWith(
      { _id: FILE, "metadata.organisation": ORGANISATION, "metadata.project": { $in: [null, ""] } },
      { $set: { "metadata.project": "board" } }
    );

    files.updateOne.mockResolvedValueOnce({ modifiedCount: 0 });
    expect(await organisationUploads({ organisation: ORGANISATION } as never)!.stamp(FILE, "board")).toBe(false);
  });
});
