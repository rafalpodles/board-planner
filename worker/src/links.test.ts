import { describe, it, expect } from "vitest";
import { faultsIn, faultyLinks, LinkTree, redirectedLinks } from "./links.js";

function tree(links: Record<string, string>, files: string[] = []): LinkTree {
  return {
    paths: [...Object.keys(links), ...files],
    links: Object.entries(links).map(([path, target]) => ({ path, target })),
  };
}

const faults = (...of: Parameters<typeof tree>) => Object.fromEntries(faultsIn(tree(...of)).map(({ path, fault }) => [path, fault]));

describe("where the links of a tree lead", () => {
  it("follows a target through another link, and not as text", () => {
    expect(faults({ "a/b/top": "../..", "x": "a/b/top/.." })).toEqual({ x: "leaves" });
  });

  it("lets a target through another link be when it stays inside, even where the text would leave", () => {
    expect(faults({ into: "a/b/c", "x": "into/../../../docs" })).toEqual({});
  });

  it.each([
    ["an absolute target", "/etc"],
    ["a target above the root", ".."],
    ["a target that leaves and comes back", "../work/src"],
    [".git", ".git/hooks"],
    [".git in another case", ".GIT/hooks"],
    ["a target passing through .git", ".git/../src"],
  ])("says %s leaves, and so does a link to that link", (_what, target) => {
    expect(faults({ one: target, two: "one/x" })).toEqual({ one: "leaves", two: "leaves" });
  });

  it("finds the link a target names in another case, and one whose name ends in a space", () => {
    expect(faults({ "a/b/Top": "../..", x: "A/B/TOP/.." })).toEqual({ x: "leaves" });
    expect(faults({ "a/b/top ": "../..", x: "a/b/top /.." })).toEqual({ x: "leaves" });
  });

  it("calls a loop unresolvable, and whatever leads into it", () => {
    expect(faults({ a: "b", b: "a", self: "self/x", into: "a/y", fine: "docs" })).toEqual({
      a: "unresolvable",
      b: "unresolvable",
      self: "unresolvable",
      into: "unresolvable",
    });
  });

  it("follows as many links as the system does, and no more", () => {
    const chain = Object.fromEntries(Array.from({ length: 33 }, (_, at) => [`l${at + 1}`, at === 0 ? "end" : `l${at}`]));

    expect(faults(chain)).toEqual({ l33: "unresolvable" });
  });

  it("calls a link unresolvable when the disk gives its name to another entry", () => {
    expect(faults({ Docs: "a/b", docs: "." })).toEqual({ Docs: "unresolvable", docs: "unresolvable" });
    expect(faults({ Docs: "a/b", x: "docs/y" }, ["docs/z.md"])).toEqual({ Docs: "unresolvable", x: "unresolvable" });
  });

  it("keeps apart two links whose names differ by a dotless i", () => {
    expect(faults({ "k\u0131sa": "a", kisa: "b" })).toEqual({});
  });

  it("calls a target longer than any path unresolvable, on its own or once it is followed", () => {
    expect(faults({ x: "./".repeat(600) })).toEqual({ x: "unresolvable" });
    expect(faults({ x: `far/${"b/".repeat(300)}`, far: "a/".repeat(300) })).toEqual({ x: "unresolvable" });
  });

  it("walks twenty thousand links in one chain, and as many side by side, within seconds", () => {
    const chain = Object.fromEntries(Array.from({ length: 20_000 }, (_, at) => [`l${at}`, `l${at + 1}`]));
    const wide = Object.fromEntries(Array.from({ length: 20_000 }, (_, at) => [`d/w${at}`, `${"s/".repeat(400)}x`]));
    const started = performance.now();

    expect(Object.keys(faults({ ...chain, ...wide }))).toHaveLength(20_000 - 32);
    expect(performance.now() - started).toBeLessThan(25_000);
  }, 30_000);
});

describe("the links a change answers for", () => {
  it("names a link it did not touch and sent out, and not one that was out already", () => {
    const base = tree({ old: "/etc", "deep": "a/b", x: "deep/../.." });
    const head = tree({ old: "/etc", x: "deep/../.." }, ["deep/file"]);

    expect(faultyLinks(head, base, new Set())).toEqual([{ path: "x", target: "deep/../..", fault: "leaves" }]);
  });

  it("names a link that looped at the base and leaves now", () => {
    expect(faultyLinks(tree({ x: "y", y: ".." }), tree({ x: "y", y: "x" }), new Set(["y"]))).toHaveLength(2);
  });

  it("says which untouched links now lead elsewhere", () => {
    const base = tree({ into: "middle/x", middle: "a", other: "a" });
    const head = tree({ into: "middle/x", middle: "b", other: "a" });

    expect(redirectedLinks(head, base, new Set(["middle"]))).toEqual([{ path: "into", target: "middle/x" }]);
  });

  it("says so of a link that led nowhere before", () => {
    const into = { path: "into", target: "middle" };

    expect(redirectedLinks(tree({ into: "middle", middle: "a" }), tree({ into: "middle", middle: "into" }), new Set(["middle"]))).toEqual([into]);
    expect(redirectedLinks(tree({ into: "middle", middle: "a" }), tree({ into: "middle", middle: "/etc" }), new Set(["middle"]))).toEqual([into]);
  });
});
