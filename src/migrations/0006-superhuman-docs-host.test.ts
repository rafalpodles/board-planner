import { describe, it, expect, vi } from "vitest";
import { superhumanDocsHost } from "./0006-superhuman-docs-host";

describe("0006-superhuman-docs-host", () => {
  it("moves only boards that stored the former default and never connected", async () => {
    const updateMany = vi.fn(async () => ({ modifiedCount: 3 }));
    const db = { Project: { updateMany, countDocuments: async () => 1 } } as never;

    expect(await superhumanDocsHost.up(db)).toEqual({ moved: 3, connectedKept: 1 });
    const empty = { $in: ["", null] };
    expect(updateMany).toHaveBeenCalledWith(
      { codaHost: "https://coda.io", codaToken: empty, codaDocId: empty, codaTableId: empty },
      { $set: { codaHost: "https://docs.superhuman.com" } }
    );
  });
});
