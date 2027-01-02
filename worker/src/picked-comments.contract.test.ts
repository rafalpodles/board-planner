import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_PICKED_CHARS } from "./last-question.js";

const read = (...path: string[]) => readFileSync(join(import.meta.dirname, ...path), "utf8");
const SERVER = read("..", "..", "src", "lib", "printable-text.ts");
const WORDS = read("..", "..", "src", "lib", "send-back-words.ts");

/** From the first pattern to the end of the function, without its comments. */
function strips(source: string): string {
  const start = source.indexOf("const LINE_BREAKS");
  const end = source.indexOf("\n}\n", source.indexOf("function withoutUnprinted"));
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end).replace(/^\/\/.*\n/gm, "").replace(/^const MAX_NAME_CHARS.*\n/m, "").replace(/\n+/g, "\n");
}

describe("a comment picked from a pull request", () => {
  it("is shown to the person without the same characters the agent is quoted it without", () => {
    expect(strips(SERVER)).toBe(strips(read("quote.ts")));
  });

  it("is never left out of the newest send-back for its length", () => {
    const most = Number(/MAX_PICKED_CHARS = ([\d_]+);/.exec(WORDS)?.[1].replaceAll("_", ""));
    expect(most).toBeGreaterThan(0);
    expect(MAX_PICKED_CHARS).toBeGreaterThanOrEqual(most);
  });
});
