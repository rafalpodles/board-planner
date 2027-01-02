import { describe, expect, it } from "vitest";
import { fingerprintOfFailure, MAX_PRINTED_CHARS, printedBy } from "./printed.js";

const TOKEN = "ghp_0123456789abcdefghijABCDEFGHIJ012345";

describe("what a check printed", () => {
  it("is each stream's own end", () => {
    const printed = printedBy({ stdout: "FAIL a\n", stderr: `${"w".repeat(MAX_PRINTED_CHARS)}the end` });

    expect(printed.stdout).toEqual({ text: "FAIL a", cut: false });
    expect(printed.stderr.cut).toBe(true);
    expect(printed.stderr.text).toHaveLength(MAX_PRINTED_CHARS);
    expect(printed.stderr.text.endsWith("the end")).toBe(true);
  });

  it("has no token, whole or in halves, wherever the cut falls", () => {
    for (const after of [MAX_PRINTED_CHARS - 20, MAX_PRINTED_CHARS - 1, 5]) {
      const { stdout } = printedBy({ stdout: `start ${TOKEN}${" ".padEnd(after, "x")}`, stderr: "" });
      expect(stdout.text).not.toMatch(/0123456789|ABCDEFGHIJ|012345/);
    }
  });

  it("has none that a control character splits", () => {
    const { stdout } = printedBy({ stdout: `${TOKEN.slice(0, 12)}\u001b[0m${TOKEN.slice(12)}`, stderr: "" });
    expect(stdout.text).toBe("[redacted]");
  });
});

describe("the fingerprint of a failure", () => {
  it.each([
    ["a duration", "done in 12ms", "done in 3.5 s"],
    ["a clock", "at 10:11:12.5", "at 9:01:02"],
    ["a date", "2026-12-31T23:59:59Z failed", "2027-01-01T00:00:01+01:00 failed"],
    ["a process id", "pid 411 died", "pid 9 died"],
    ["node's own warnings", "(node:411) Warning", "(node:5) Warning"],
    ["an address", "at 0x7ffeaa", "at 0x10"],
    ["colours", "\u001b[31mFAIL\u001b[39m a", "FAIL a"],
    ["the order of lines", "a\nb", "b\na"],
  ])("does not see %s", (_what, one, other) => {
    expect(fingerprintOfFailure(one)).toBe(fingerprintOfFailure(other));
  });

  it.each(["."," .","a.a.","1.1.","1","at (a","[ERROR] a ","x::","❯ a "].map((piece) => [piece]))("is soon read from one line of nothing but %j", (piece) => {
    const from = performance.now();
    printedBy({ stdout: piece.repeat(Math.ceil(200_000 / piece.length)), stderr: "" });
    expect(performance.now() - from).toBeLessThan(2_000);
  });

  it("is soon read from any number of lines", () => {
    const from = performance.now();
    fingerprintOfFailure("a\n".repeat(2_500_000));
    expect(performance.now() - from).toBeLessThan(3_000);
  });

  it.each([
    ["the end of a long line", `${"a".repeat(600)}1`, `${"a".repeat(600)}2`],
    ["a name", "FAIL a", "FAIL b"],
    ["a value", "expected 4 to be 5", "expected 4 to be 6"],
    ["a line more", "FAIL a", "FAIL a\nFAIL a"],
  ])("sees %s", (_what, one, other) => {
    expect(fingerprintOfFailure(one)).not.toBe(fingerprintOfFailure(other));
  });
});
