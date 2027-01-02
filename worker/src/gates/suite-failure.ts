import { createHash } from "node:crypto";
import type { CommandResult } from "../exec.js";
import { scrub, scrubbedTail, scrubOutput, withoutControl } from "../scrub.js";
import { comparedLines, copied, hidden, shortened, steady } from "./compared-lines.js";

/** A test suite that ran to its end and failed, as another run of it can be compared with. */
export interface SuiteFailure {
  code: number;
  /**
   * Every failing test the runner named, as often as it named it, without its place in the run, its
   * timing or this machine's paths. Two tests can print one name, so the count is part of the answer.
   */
  tests: string[];
  /** What it printed, line by line and how often, but for what passed. Null past `COMPARED_AT_MOST`. */
  lines: Map<string, number> | null;
  /** The whole output without order, timings and paths, for a runner that names no test. Empty for no output. */
  fingerprint: string;
  /** The last lines it printed, for a person to read where no test is named. */
  lastLines: string[];
}

const LAST_LINES = 8;
const LAST_CHARS = 20_000;
const MAX_SHOWN_CHARS = 200;
// The suite can print a line of any length and any number of them, and each is read by every pattern
const MAX_LINE_CHARS = 500;
const MAX_LINES = 50_000;
const MAX_CHARS = 5_000_000;
export const COMPARED_AT_MOST = "50,000 lines or 5 million characters";

// "file:12:5", which moves when a change adds a line above the test
const withoutPlace = (file: string) => file.replace(/(?::\d+){1,2}$/, "");

interface Reading {
  add(name: string): void;
}

type Recogniser = (line: string, reading: Reading) => void;

/** Runners whose every failure is one line that says all of it. */
function oneLine(pattern: RegExp, nameOf: (match: RegExpExecArray) => string): () => Recogniser {
  return () => (line, { add }) => {
    const match = pattern.exec(line);
    if (match) add(nameOf(match));
  };
}

const vitest = oneLine(/^ FAIL {2}(\S.*?)(?: \[ .+ \])?$/, ([, name]) => name);
const vitestUnhandled = oneLine(/^This error originated in "(.+?)" test file/, ([, file]) => `${file} > unhandled error`);
const vitestCaught = oneLine(/^Vitest caught \d+ unhandled errors?/, () => "unhandled error");

// The file on one line and each of its tests on a later one
function jest(): Recogniser {
  let file = "";
  return (line, { add }) => {
    const failed = /^FAIL (?!\s)(.+?)(?: \([\d.]+ m?s\))?$/.exec(line);
    if (failed) file = failed[1];
    else if (/^(?:PASS |Test Suites:)/.test(line)) file = "";
    const title = /^ {2}● (.+)$/.exec(line)?.[1];
    if (title && title !== "Console") add(file ? `${file} › ${title}` : title);
  };
}

const playwright = oneLine(
  /^\s*\d+\) (\[[^\]]+\] › )?(\S+?:\d+:\d+) › (.+)$/,
  ([, project = "", place, title]) => `${project}${withoutPlace(place)} › ${title.split(" ──")[0]}`,
);

// Its own section at the end, each title on lines of their own down to the one that ends in a colon
function mocha(): Recogniser {
  let inFailures = false;
  let titles: string[] | null = null;
  return (line, { add }) => {
    if (/^ {2}\d+ failing$/.test(line)) inFailures = true;
    if (!inFailures) return;
    const first = /^ {2}\d+\) (.+)$/.exec(line);
    if (first) titles = [first[1]];
    else if (titles && line.trim()) titles.push(line.trim());
    else titles = null;
    if (titles && titles[titles.length - 1].endsWith(":")) {
      add(titles.join(" › ").slice(0, -1));
      titles = null;
    }
  };
}

function nodeTest(): Recogniser {
  let file = "";
  return (line, { add }) => {
    const title = /^✖ (.+?)(?: \([\d.]+m?s\))?$/.exec(line)?.[1];
    if (file && title) add(`${file} › ${title}`);
    file = /^test at (\S.*)$/.exec(line)?.[1] ?? "";
    if (file) file = withoutPlace(file);
  };
}

function tap(): Recogniser {
  let title = "";
  return (line, { add }) => {
    const location = /^\s+location: '(.+)'$/.exec(line)?.[1];
    if (title && location) add(`${withoutPlace(location)} › ${title}`);
    const failed = /^\s*not ok \d+(?: -)? (.+?)(?: # time=.*)?$/.exec(line)?.[1];
    if (failed && !/ # (?:TODO|SKIP)\b/i.test(failed)) {
      title = failed;
      add(title);
    } else if (location || /^\s*ok \d+/.test(line)) {
      title = "";
    }
  };
}

const pytest = oneLine(/^(?:FAILED|ERROR) (\S+\.py(?:::[^[\]]+?(?:\[.*?\])?)?)(?: - .*)?$/, ([, name]) => name);
const unittest = oneLine(/^(?:FAIL|ERROR): (\w+ \([\w.]+\).*)$/, ([, name]) => name);

// Tests first, then the package they are in
function goTest(): Recogniser {
  let tests: string[] = [];
  return (line, { add }) => {
    const test = /^\s*--- FAIL: (.+?)(?: \([\d.]+s\))?$/.exec(line)?.[1];
    if (test) tests.push(test);
    const done = /^(FAIL|ok {2})\t(\S+)/.exec(line);
    if (!done) return;
    if (done[1] === "FAIL") (tests.length ? tests.map((name) => `${done[2]} ${name}`) : [done[2]]).forEach(add);
    tests = [];
  };
}

function cargo(): Recogniser {
  let binary = "";
  return (line, { add }) => {
    binary = /^\s*Running .*\((?:.*\/)?([\w-]+?)-[0-9a-f]+\)$/.exec(line)?.[1] ?? binary;
    const test = /^test (.+?)(?: \(line \d+\))? \.\.\. FAILED$/.exec(line)?.[1];
    if (test) add(binary ? `${binary} ${test}` : test);
  };
}

const surefire = oneLine(
  /^\[ERROR\] (?!Tests run:)(\S.*?)(?: -- |\s+)Time elapsed: .*<<< (?:FAILURE|ERROR)!$/,
  ([, name]) => name,
);
const gradle = oneLine(/^([^\s>].*?) > (.+) FAILED$/, ([, suite, test]) => `${suite} > ${test}`);
const rspec = oneLine(/^rspec '?(\S+?)(?::\d+|\[[\d:]+\])'? # (.+)$/, ([, file, title]) => `${file} ${title}`);

const RECOGNISERS = [
  vitest, vitestUnhandled, vitestCaught, jest, playwright, mocha, nodeTest, tap,
  pytest, unittest, goTest, cargo, surefire, gradle, rspec,
];

function namesIn(lines: string[]): string[] {
  const names: string[] = [];
  const reading: Reading = { add: (name) => names.push(copied(shortened(name.trim()))) };
  const recognisers = RECOGNISERS.map((make) => make());
  for (const line of lines) for (const recognise of recognisers) recognise(line, reading);
  // A TAP line names the test before the file it is in is known
  const placed = countOf(names.flatMap((name) => (name.includes(" › ") ? [name.slice(name.indexOf(" › ") + 3)] : [])));
  return names
    .filter((name) => {
      const left = placed.get(name) ?? 0;
      if (left > 0) placed.set(name, left - 1);
      return name && left === 0;
    })
    .sort();
}

export function countOf(texts: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1);
  return counts;
}

function fingerprintOf(lines: string[]): string {
  const printed = lines.map(steady).filter(Boolean);
  return printed.length ? createHash("sha256").update(printed.sort().join("\n")).digest("hex") : "";
}

const NOT_FOUND = /command not found|^(?:\S*\/)?(?:ba|da|z)?sh: .*: not found$|^g?make(?:\[\d+\])?: .*: No such file or directory$|Missing script: /;

/** A program the command names is not there. */
export function commandNotFound({ code, tests, lines }: SuiteFailure): boolean {
  return code === 126 || code === 127 || (tests.length === 0 && [...(lines?.keys() ?? [])].some((line) => NOT_FOUND.test(line)));
}

/** A package by name, and no file of the repository's own. */
export function packageNotFound({ lines }: SuiteFailure): boolean {
  return [...(lines?.keys() ?? [])].some((line) => /Cannot find (?:module|package) ['"][^./]/.test(line));
}

const LINE_BREAK = /[\r\n\v\f\u0085\u2028\u2029]|\u001b\[[\d;]*[A-HJf]/g;

/** As a terminal would have shown it one line after the other: a line that is drawn over is a line too. */
const plain = (output: string): string => withoutControl(output.replace(LINE_BREAK, "\n")).replace(/[ \t]{20,}/g, " ".repeat(20));

const linesOf = (text: string): string[] => text.split("\n").map((line) => line.trimEnd());

/** The lines that are secret only together with those around them, as the body of a key is. */
function secretIn(text: string, lines: string[]): Set<string> {
  const scrubbed = scrubOutput(text);
  if (scrubbed === text) return new Set();
  const shown = new Set(linesOf(scrubbed));
  return new Set(lines.filter((line) => !shown.has(line) && !shown.has(scrub(line).trimEnd())).map((line) => shortened(line, MAX_LINE_CHARS)));
}

/** `directories` are the ones this run had to itself, which another run of the same suite has under other names. */
export function suiteFailure(result: Pick<CommandResult, "code" | "stdout" | "stderr">, directories: string[]): SuiteFailure {
  const own = [...new Set(directories.filter(Boolean))].sort((a, b) => b.length - a.length);
  const text = plain(
    own.reduce(
      (output, directory) => output.replaceAll(`file://${directory}/`, "").replaceAll(`${directory}/`, "").replaceAll(directory, "."),
      `${result.stdout}\n${result.stderr}`,
    ),
  );
  const whole = linesOf(text);
  const scrubbable = text.length <= MAX_CHARS;
  // Past the limit a long line is not worth the scrubbing it needs before it can be cut
  const lines = whole.map((line) => (line.length <= MAX_LINE_CHARS ? line : scrubbable ? shortened(line, MAX_LINE_CHARS) : hidden(line)));
  const printed = lines.filter((line) => line.trim());
  const comparable = scrubbable && printed.length <= MAX_LINES;
  return {
    code: result.code,
    tests: namesIn(lines),
    lines: comparable ? comparedLines(printed, secretIn(text, whole)) : null,
    fingerprint: comparable ? fingerprintOf(printed) : "",
    lastLines: linesOf(scrubbedTail(text, LAST_CHARS))
      .filter((line) => line.trim())
      .slice(-LAST_LINES)
      .map((line) => copied(shortened(line, MAX_SHOWN_CHARS))),
  };
}
