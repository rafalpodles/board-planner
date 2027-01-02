import { afterEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import type { ScopedDb } from "./db-scope";
import { raiseBoardVersion } from "./board-version";

const ONE = new Types.ObjectId();
const TWO = new Types.ObjectId();
const dbWith = (updateMany: unknown) => ({ Project: { updateMany } }) as unknown as ScopedDb;

afterEach(() => void vi.restoreAllMocks());

describe("raiseBoardVersion (BP-1248)", () => {
  it("adds one to every board in one write that is not an edit of the project", async () => {
    const updateMany = vi.fn(async () => ({}));
    await raiseBoardVersion(dbWith(updateMany), [ONE, String(TWO)]);
    expect(updateMany.mock.calls).toEqual([
      [{ _id: { $in: [String(ONE), String(TWO)] } }, { $inc: { boardVersion: 1 } }, { timestamps: false }],
    ]);
  });

  it("takes a project that was already read in place of its id", async () => {
    const updateMany = vi.fn(async (_filter: object) => ({}));
    await raiseBoardVersion(dbWith(updateMany), { _id: ONE, key: "BP" } as never);
    expect(updateMany.mock.calls[0][0]).toEqual({ _id: { $in: [String(ONE)] } });
  });

  it("asks nothing of the database for no board", async () => {
    const updateMany = vi.fn();
    await raiseBoardVersion(dbWith(updateMany), []);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("says so and goes on when the write fails, or the board cannot be named", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await raiseBoardVersion(dbWith(async () => Promise.reject(new Error("no server"))), ONE);
    await raiseBoardVersion(dbWith(vi.fn()), undefined as never);
    expect(log).toHaveBeenCalledTimes(2);
  });
});
