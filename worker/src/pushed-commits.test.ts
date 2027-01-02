import { describe, expect, it, vi } from "vitest";
import { builtOn, createPushedCommits } from "./pushed-commits.js";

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

  it("remembers what was published on a branch and beside it, and not what was only tried", () => {
    const store = memory();
    const record = createPushedCommits(store)("acme/api");
    record.pushed("bp-1/worker", on("a"));
    record.pushed("bp-1/worker", on("b"));
    record.pushing("bp-1/worker", on("tried"));
    record.making("bp-1/worker", on("made"));
    record.pushed("bp-1/worker-2", on("aside"));
    record.pushed("bp-12/worker", on("another task"));

    expect(createPushedCommits(store)("acme/api").published("bp-1/worker").sort()).toEqual(["a", "aside", "b"]);
    expect(createPushedCommits(store)("acme/web").published("bp-1/worker")).toEqual([]);
  });

  it("remembers where a branch was seen, and a push for longer than that this machine made the commit", () => {
    const record = createPushedCommits(memory())("acme/api");
    record.making("bp-1/worker", on("a"));
    record.pushed("bp-1/worker", on("a"));
    for (let n = 0; n < 101; n++) {
      record.seen("bp-1/worker", `theirs-${n}`);
      record.seen("bp-1/worker", `theirs-${n}`);
      record.making("bp-1/worker", on(`b${n}`));
      record.pushed("bp-1/worker", on(`b${n}`));
    }

    expect(record.made("bp-1/worker")).not.toContainEqual(on("a"));
    expect(record.published("bp-1/worker")).toHaveLength(203);
    expect(record.published("bp-1/worker")).toContain("a");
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

describe("the record of what this machine made, pushed or not (BP-1293)", () => {
  const branch = "bp-1/worker";

  it("holds the commits that were never pushed beside the pushed ones, and neither list disturbs the other", () => {
    const record = createPushedCommits(memory())("acme/api");
    record.making(branch, on("made"));
    record.pushed(branch, on("landed"));
    record.making(branch, on("newer"));

    expect(record.made(branch)).toEqual([on("made"), on("newer"), on("landed")]);
    expect(record.ours(branch)).toEqual([on("landed")]);
  });

  it("keeps the last hundred, and a commit made again only once", () => {
    const record = createPushedCommits(memory())("acme/api");
    for (let n = 1; n <= 102; n++) record.making(branch, on(`made-${n}`));
    record.making(branch, on("made-5", "other"));

    const made = record.made(branch);
    expect(made).toHaveLength(100);
    expect(made.filter((each) => each.commit === "made-5")).toEqual([on("made-5", "other")]);
  });

  it("marks what a run made after a send-back, for good, and nothing of any other run", () => {
    const store = memory();
    const [ordinary, told] = [false, true].map((afterSendBack) => createPushedCommits(store)("acme/api", afterSendBack));
    ordinary.making(branch, on("first"));
    told.making(branch, on("second"));
    told.pushing(branch, on("third"));
    ordinary.pushed(branch, on("second"));
    ordinary.making(branch, on("second"));

    const marks = ordinary.made(branch).map(({ commit, afterSendBack = false }) => [commit, afterSendBack]);
    expect(marks).toEqual([["first", false], ["second", true], ["second", true]]);
  });

  it("reads what a worker from before it wrote", () => {
    const text = JSON.stringify([{ repository: "acme/api", branch, commits: [on("landed")] }]);
    expect(createPushedCommits(memory(text))("acme/api").made(branch)).toEqual([on("landed")]);
  });

  it("takes a start that is its own back to what that was built on, and any other start for somebody's", () => {
    const record = createPushedCommits(memory())("acme/api");
    record.making(branch, on("own", "root"));
    record.making(branch, on("no-base", ""));

    expect(builtOn(record, branch, "own")).toBe("root");
    expect(builtOn(record, branch, "theirs")).toBe("theirs");
    expect(builtOn(record, branch, "no-base")).toBe("no-base");
  });
});
