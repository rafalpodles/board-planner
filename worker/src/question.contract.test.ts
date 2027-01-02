import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { literally, MAX_OPTION_CHARS, MAX_OPTIONS, MAX_REASON_CHARS, MAX_TEXT_CHARS } from "./question.js";

const SERVER = join(import.meta.dirname, "..", "..", "src");
const ROUTE = readFileSync(join(SERVER, "app", "api", "workers", "[workerId]", "questions", "route.ts"), "utf8");
const RECORD = readFileSync(join(SERVER, "lib", "task-question-record.ts"), "utf8");
const WORKER = readFileSync(join(import.meta.dirname, "question.ts"), "utf8");

function bodyOf(source: string, name: string): string {
  const start = source.indexOf(`export function ${name}(`);
  expect(start).toBeGreaterThan(-1);
  return source.slice(source.indexOf("{\n", start), source.indexOf("\n}", start));
}
const limit = (source: string, name: string) => Number(new RegExp(`const ${name} = ([\\d_]+);`).exec(source)?.[1].replaceAll("_", ""));

describe("a question on both sides", () => {
  it("is put into words the same way, in the comment and in the next prompt", () => {
    expect(bodyOf(WORKER, "questionText")).toBe(bodyOf(RECORD, "questionAsText"));
  });

  it("wraps in a comment by a tag of its own, and nobody's other blocks do", () => {
    const styles = readFileSync(join(SERVER, "app", "globals.css"), "utf8");
    const tag = /^`+(\S+)\n/.exec(literally("Which?"))?.[1];

    expect(styles).toMatch(new RegExp(`pre > code\\.language-${tag} \\{\\s+white-space: pre-wrap;`));
    expect(styles.match(/code\.language-/g)).toHaveLength(1);
    expect(tag).toBe("question");
  });

  it("is never cut by the server, which would cut what the person was shown in the comment", () => {
    expect(limit(RECORD, "MAX_QUESTION_CHARS")).toBeGreaterThanOrEqual(MAX_TEXT_CHARS);
    expect(limit(RECORD, "MAX_REASON_CHARS")).toBeGreaterThanOrEqual(MAX_REASON_CHARS);
    expect(limit(RECORD, "MAX_OPTION_CHARS")).toBeGreaterThanOrEqual(MAX_OPTION_CHARS);
    expect(limit(RECORD, "MAX_QUESTION_OPTIONS")).toBe(MAX_OPTIONS);
    const imported = /import \{([^}]*)\} from "@\/lib\/task-question-record"/.exec(ROUTE)?.[1].split(",").map((name) => name.trim());
    expect(imported).toEqual(expect.arrayContaining(["MAX_OPTION_CHARS", "MAX_PLAN_CHARS", "MAX_QUESTION_CHARS", "MAX_QUESTION_OPTIONS", "MAX_REASON_CHARS"]));
  });
});
