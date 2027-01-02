import { describe, expect, it, vi } from "vitest";
import { noteMovedBase } from "./base-moved.js";
import type { Delivery } from "./delivery.js";
import type { BaseAccess } from "./workspace.js";

const PR = "https://github.com/acme/api/pull/3";

function rig(onBase: string[] | Error, ours = ["a.ts", "b.ts"]) {
  const noteBaseMoved = vi.fn<Delivery["noteBaseMoved"]>(async () => {});
  const changedOnBase = vi.fn(async () => {
    if (onBase instanceof Error) throw onBase;
    return { head: "new", files: onBase };
  });
  const failed = vi.fn(async () => {});
  const changedFiles = vi.fn(async () => ours);
  const run = { base: { changedOnBase } as unknown as BaseAccess, baseBranch: "main", baseSha: "old", changedFiles, delivery: { noteBaseMoved } as unknown as Delivery, worktreePath: "/wt", prUrl: PR, failed };
  return { run, noteBaseMoved, failed };
}

describe("what the pull request is told of a base that moved", () => {
  it("is the files both changed, and no other", async () => {
    const { run, noteBaseMoved } = rig(["b.ts", "c.ts"]);
    await noteMovedBase(run);
    expect(noteBaseMoved).toHaveBeenCalledWith("/wt", PR, { branch: "main", from: "old", to: "new", files: ["b.ts"] });
  });

  it("is that there is none, so what an earlier run wrote there goes", async () => {
    const { run, noteBaseMoved } = rig([]);
    await noteMovedBase(run);
    expect(noteBaseMoved).toHaveBeenCalledWith("/wt", PR, expect.objectContaining({ files: [] }));
  });

  it("does not fail the run when base or the description cannot be reached, and says so", async () => {
    const offline = rig(new Error("offline"));
    await noteMovedBase(offline.run);
    expect(offline.failed).toHaveBeenCalledWith(expect.stringContaining("offline"));

    const refused = rig(["a.ts"]);
    refused.noteBaseMoved.mockRejectedValue(new Error("gh pr edit failed"));
    await noteMovedBase(refused.run);
    expect(refused.failed).toHaveBeenCalledWith(expect.stringContaining("gh pr edit failed"));
  });
});
