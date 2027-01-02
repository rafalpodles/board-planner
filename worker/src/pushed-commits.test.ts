import { describe, expect, it, vi } from "vitest";
import { createPushedCommits } from "./pushed-commits.js";

const on = (commit: string, base = "base") => ({ commit, base });

function memory(text = "") {
  return { read: () => text, write: (next: string) => void (text = next) };
}

describe("the record of what this machine pushed", () => {
  it("keeps the earlier commit beside the one being pushed until that one lands", () => {
    const record = createPushedCommits(memory())("acme/api");
    record.pushed("bp-1/worker", on("a"));
    record.pushing("bp-1/worker", on("b"));
    expect(record.ours("bp-1/worker")).toEqual([on("a"), on("b")]);

    record.pushed("bp-1/worker", on("b"));
    expect(record.ours("bp-1/worker")).toEqual([on("b")]);
  });

  it("keeps the commit that landed through any number of pushes that did not", () => {
    const record = createPushedCommits(memory())("acme/api");
    record.pushed("bp-1/worker", on("landed"));
    for (let n = 1; n <= 25; n++) record.pushing("bp-1/worker", on(`tried-${n}`));

    const ours = record.ours("bp-1/worker");
    expect(ours).toHaveLength(10);
    expect(ours[0]).toEqual(on("landed"));
    expect(ours.at(-1)).toEqual(on("tried-25"));
  });

  it("forgets the branches pushed longest ago past two thousand", () => {
    const old = Array.from({ length: 2000 }, (_, n) => ({ repository: "acme/api", branch: `bp-${n}/worker`, commits: [on(`c${n}`)] }));
    const store = memory(JSON.stringify(old));
    createPushedCommits(store)("acme/api").pushed("bp-9999/worker", on("new"));

    expect(JSON.parse(store.read())).toHaveLength(2000);
    const record = createPushedCommits(store)("acme/api");
    expect(record.ours("bp-0/worker")).toEqual([]);
    expect(record.ours("bp-1/worker")).toEqual([on("c1")]);
    expect(record.ours("bp-9999/worker")).toEqual([on("new")]);
  });

  it("tells repositories and branches apart, and outlives the process", () => {
    const store = memory();
    createPushedCommits(store)("acme/api").pushed("bp-1/worker", on("a"));

    const after = createPushedCommits(store);
    expect(after("acme/api").ours("bp-1/worker")).toEqual([on("a")]);
    expect(after("acme/web").ours("bp-1/worker")).toEqual([]);
    expect(after("acme/api").ours("bp-2/worker")).toEqual([]);
  });

  it.each(["{half a fi", '{"not":"a list"}', '[{"repository":"acme/api","branch":"bp-1/worker","commits":[7,"a"]}]'])(
    "claims nothing out of a file it cannot read: %s",
    (text) => {
      expect(createPushedCommits(memory(text))("acme/api").ours("bp-1/worker")).toEqual([]);
    },
  );

  it("gives a commit recorded with no base an empty one", () => {
    const text = '[{"repository":"acme/api","branch":"bp-1/worker","commits":[{"commit":"a"}]}]';
    expect(createPushedCommits(memory(text))("acme/api").ours("bp-1/worker")).toEqual([on("a", "")]);
  });

  it("says that it could not write, and does not stop the push over it", () => {
    const log = vi.fn();
    const store = { read: () => "", write: () => { throw new Error("disk full"); } };
    createPushedCommits(store, log)("acme/api").pushing("bp-1/worker", on("a"));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("disk full"));
  });
});
