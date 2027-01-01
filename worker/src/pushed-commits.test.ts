import { describe, expect, it, vi } from "vitest";
import { createPushedCommits } from "./pushed-commits.js";

function memory(text = "") {
  return { read: () => text, write: (next: string) => void (text = next) };
}

describe("the record of what this machine pushed", () => {
  it("keeps the earlier commit beside the one being pushed until that one lands", () => {
    const record = createPushedCommits(memory())("acme/api");
    record.pushed("bp-1/worker", "a");
    record.pushing("bp-1/worker", "b");
    expect(record.ours("bp-1/worker")).toEqual(["a", "b"]);

    record.pushed("bp-1/worker", "b");
    expect(record.ours("bp-1/worker")).toEqual(["b"]);
  });

  it("tells repositories and branches apart, and outlives the process", () => {
    const store = memory();
    createPushedCommits(store)("acme/api").pushed("bp-1/worker", "a");

    const after = createPushedCommits(store);
    expect(after("acme/api").ours("bp-1/worker")).toEqual(["a"]);
    expect(after("acme/web").ours("bp-1/worker")).toEqual([]);
    expect(after("acme/api").ours("bp-2/worker")).toEqual([]);
  });

  it.each(["{half a fi", '{"not":"a list"}', '[{"repository":"acme/api","branch":"bp-1/worker","commits":[7]}]'])(
    "claims nothing out of a file it cannot read: %s",
    (text) => {
      expect(createPushedCommits(memory(text))("acme/api").ours("bp-1/worker")).toEqual([]);
    },
  );

  it("says that it could not write, and does not stop the push over it", () => {
    const log = vi.fn();
    const store = { read: () => "", write: () => { throw new Error("disk full"); } };
    createPushedCommits(store, log)("acme/api").pushing("bp-1/worker", "a");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("disk full"));
  });
});
