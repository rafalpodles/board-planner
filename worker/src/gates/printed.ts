import { createHash } from "node:crypto";
import type { CommandResult } from "../exec.js";
import { printable } from "../quote.js";
import { scrubbedTail } from "../scrub.js";
import type { PrintedOutput, PrintedText } from "../types.js";
import { copied, MAX_LINE_CHARS, shortened, steady } from "./compared-lines.js";

export const MAX_PRINTED_CHARS = 8_000;
const MAX_COMPARED_CHARS = 5_000_000;
const MAX_COMPARED_LINES = 50_000;

const MOVING: [RegExp, string][] = [
  [/\b\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?/g, "<time>"],
  [/\b\d{1,2}:\d\d:\d\d(?:[.,]\d+)?(?: ?[AP]M)?/gi, "<time>"],
  [/\b\d+(?:\.\d+)? ?(?:ms|msec|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)\b/gi, "<took>"],
  [/\b(pid|process)([ :=#]+)\d+/gi, "$1$2<pid>"],
  [/\((node|python\d*|ruby|java):\d+\)/g, "($1)"],
  [/^\[\d+\] /g, ""],
  [/\b0x[0-9a-f]+\b/gi, "<address>"],
];

/** A failure without what differs between two runs that fail alike. */
export function fingerprintOfFailure(text: string): string {
  const lines = printable(text.slice(-MAX_COMPARED_CHARS))
    .split("\n")
    .slice(-MAX_COMPARED_LINES)
    .map((line) => shortened(line, MAX_LINE_CHARS))
    .map((line) => MOVING.reduce((kept, [pattern, name]) => kept.replace(pattern, name), steady(line)).trim())
    .filter(Boolean)
    .sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

function cutToItsEnd(stream: string): PrintedText {
  const text = printable(stream).trim();
  const tail = printable(scrubbedTail(text, MAX_PRINTED_CHARS)).trim();
  return { text: copied(tail), cut: text.length > MAX_PRINTED_CHARS };
}

export function printedBy({ stdout, stderr }: Pick<CommandResult, "stdout" | "stderr">): PrintedOutput {
  return { stdout: cutToItsEnd(stdout), stderr: cutToItsEnd(stderr), fingerprint: fingerprintOfFailure(`${stdout}\n${stderr}`) };
}
