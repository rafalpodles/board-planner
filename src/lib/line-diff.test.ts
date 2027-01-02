import { describe, expect, it } from "vitest";
import { aroundChanges, asRanges, lineDiff, lineEndsChanged } from "./line-diff";

const SIGN = { same: " ", added: "+", removed: "-" };
const drawn = (before: string, after: string) => lineDiff(before, after).map(({ kind, text }) => SIGN[kind] + text);

describe("lineDiff", () => {
  it.each([
    ["nothing", "a\nb", "a\nb", [" a", " b"]],
    ["a changed line", "a\nb\nc", "a\nx\nc", [" a", "-b", "+x", " c"]],
    ["a new line", "a\nc", "a\nb\nc", [" a", "+b", " c"]],
    ["a line taken away", "a\nb\nc", "a\nc", [" a", "-b", " c"]],
    ["two changes with a shared line between", "a\nb\nc\nd\ne", "x\nb\nc\ny\ne", ["-a", "+x", " b", " c", "-d", "+y", " e"]],
    ["a new text", "", "a\nb", ["+a", "+b"]],
    ["a text taken away", "a\nb", "", ["-a", "-b"]],
    ["no empty line after the last newline", "a\nb\n", "a\nc\n", [" a", "-b", "+c"]],
    ["no empty line in a new text", "", "a\n", ["+a"]],
    ["a last newline that only one of them has", "a", "a\n", [" a", "+"]],
    ["a repeated line", "a\na", "a\na\na", [" a", " a", "+a"]],
  ])("finds %s", (_what, before, after, lines) => {
    expect(drawn(before, after)).toEqual(lines);
  });

  it("gives back both texts whole, for texts of every kind", () => {
    let seed = 7;
    const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    for (let round = 0; round < 200; round++) {
      const [before, after] = [0, 1].map(() => Array.from({ length: 1 + next(12) }, () => "abc"[next(3)]).join("\n"));
      const lines = lineDiff(before, after);
      const text = (without: string) => lines.filter(({ kind }) => kind !== without).map((line) => line.text).join("\n");
      expect([text("added"), text("removed")]).toEqual([before, after]);
    }
  });

  it("does not compare two long texts that share nothing line by line", () => {
    const long = (mark: string) => Array.from({ length: 30_000 }, (_, at) => `${mark}${at}`).join("\n");
    const lines = lineDiff(`top\n${long("a")}`, `top\n${long("b")}`);
    expect(lines).toHaveLength(60_001);
    expect([lines[0].kind, lines[1].kind, lines.at(-1)?.kind]).toEqual(["same", "removed", "added"]);
  });
});

describe("aroundChanges", () => {
  const numbered = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => String(from + at));

  it("keeps three lines on each side of a change and counts the others", () => {
    const before = numbered(1, 20);
    const parts = aroundChanges(lineDiff(before.join("\n"), before.with(9, "x").join("\n")));
    expect(parts.map((part) => (part.kind === "gap" ? part.lines : SIGN[part.kind] + part.text))).toEqual([
      6, " 7", " 8", " 9", "-10", "+x", " 11", " 12", " 13", 7,
    ]);
  });

  it("joins two changes that lie close", () => {
    const before = numbered(1, 9);
    const parts = aroundChanges(lineDiff(before.join("\n"), before.with(1, "x").with(7, "y").join("\n")));
    expect(parts.some((part) => part.kind === "gap")).toBe(false);
  });
});

describe("line ends", () => {
  it.each([
    ["every end", "a\nb\n", "a\r\nb\r\n", [1, 2]],
    ["one end beside another change", "a\nb\nc\n", "a\r\nx\nc\n", [1]],
    ["a lone carriage return", "a\rb", "a\nb", [1]],
    ["none", "a\r\nb\r\n", "a\r\nc\r\n", []],
    ["none, after a line that is new", "a\r\nb\n", "x\na\r\nb\n", []],
    ["an end after a line that is new", "a\nb\n", "x\na\nb\r\n", [3]],
    ["an end where there was none", "a", "a\n", []],
  ])("tells %s", (_what, before, after, changed) => {
    const lines = lineDiff(before, after);
    expect(lineEndsChanged(before, after, lines)).toEqual(changed);
    expect(lines.some(({ text }) => text.includes("\r"))).toBe(false);
  });

  it("are named in ranges, and ten at most", () => {
    expect([[3], [1, 2, 3, 7, 9, 10]].map(asRanges)).toEqual(["3", "1-3, 7, 9-10"]);
    expect(asRanges(Array.from({ length: 11 }, (_, i) => 2 * i))).toBe("0, 2, 4, 6, 8, 10, 12, 14, 16, 18, and more");
  });

  it("are no changed lines", () => {
    expect(lineDiff("a\nb\n", "a\r\nb\r\n").every(({ kind }) => kind === "same")).toBe(true);
  });
});
