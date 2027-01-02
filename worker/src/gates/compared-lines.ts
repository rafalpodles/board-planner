import { createHash } from "node:crypto";
import { scrub } from "../scrub.js";

const MAX_TEXT_CHARS = 300;
/** A program can print a line of any length, and no pattern here is to read a longer one. */
export const MAX_LINE_CHARS = 500;

// A slice keeps the whole output it was cut from in memory, and a result is remembered for hours
export const copied = (text: string): string => Buffer.from(text).toString();

const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 8);

/** Cut to a length, without half a secret at the end and still unlike another text that begins alike. */
export function shortened(text: string, limit = MAX_TEXT_CHARS): string {
  if (text.length <= limit) return text;
  return `${scrub(text).slice(0, limit)}… ${hashOf(text)}`;
}

/** Nothing of a text, and still unlike another. */
export const hidden = (text: string): string => `[redacted] ${hashOf(text)}`;

// The rule for all that follows: a line or a number is left out only in a shape one runner is known to
// print it in, the whole line of it. Anything else may be what a check failed on, and is compared as printed
const TOOK = "\\d+(?:\\.\\d+)? ?(?:ms|s|m|h)";

/** What moves from run to run in a line that is compared, and what is left of the line. */
const MOVING: [RegExp, string][] = [
  // Stack frames: V8's, vitest's, Python's, pytest's, Java's and Go's
  [/^(\s*at (?:.+ \()?(?:\S+\.\w+|node:\S+)):\d+:\d+(\)?(?: \{)?)$/, "$1$2"],
  [/^( *❯ (?:\S+ )?\S+\.\w+):\d+:\d+$/, "$1"],
  [/^( *File ".+", line )\d+(, in .+)$/, "$1$2"],
  [/^(\S+\.py:)\d+:( [A-Z]\w+)?$/, "$1$2"],
  [/^(\s*at .+\([\w$]+\.(?:java|kt|groovy|scala)):\d+\)$/, "$1)"],
  [/^(\t\S.*\.go):\d+(?: \+0x[0-9a-f]+)?$/, "$1"],
  [/^(panic|[\w./-]+\.[\w.*()[\]-]+)\([^()]*\b0x[0-9a-f][^()]*\)$/, "$1"],
  [/^goroutine \d+ \[/, "goroutine ["],
  [/^(created by .+ in goroutine )\d+$/, "$1"],
  // How long a failing test took, and which in the run it was
  [new RegExp(`^( {3,}× .+| × (?:\\|[^|]+\\| )?\\S+\\.\\w+ > .+) ${TOOK}((?: \\((?:retry|repeat) x\\d+\\))*)$`), "$1$2"],
  [new RegExp(`^( *❯ .+) \\(\\d+\\)(?: ${TOOK})?$`), "$1"],
  [new RegExp(`^( {2,}✕ .+) \\(${TOOK}\\)$`), "$1"],
  [/^( *✖ .+) \(\d+\.\d+ms\)$/, "$1"],
  [/^( *[﹣⚠] .+) \(\d+\.\d+ms\)( # .+)$/, "$1$2"],
  [new RegExp(`^( *[✘-] ) *\\d+ (.+:\\d+:\\d+ › .+?)(?: \\(${TOOK}\\))?$`), "$1$2"],
  [new RegExp(`^(FAIL \\S+) \\(${TOOK}\\)$`), "$1"],
  [new RegExp(`^( *--- (?:FAIL|SKIP): .+) \\(${TOOK}\\)$`), "$1"],
  [new RegExp(`^(FAIL\\t\\S+)\\t${TOOK}$`), "$1"],
  [/^(\S+\.py::.+ (?:FAILED|ERROR|XFAIL|XPASS|SKIPPED)(?: \(.+\))?) +\[ *\d+%\]$/, "$1"],
  [new RegExp(`^(\\[ERROR\\] \\S.* Time elapsed: )${TOOK}( <<< (?:FAILURE|ERROR)!)$`), "$1$2"],
  [/^BUILD FAILED in (?:\d+m )?\d+s$/, "BUILD FAILED"],
  [/^( {2,})\d+\) (?=\S)/, "$1"],
  [/^( *not ok )\d+ (?=- )/, "$1"],
  // Where npm wrote its log, the process Node warns from, and the gate's own temporary directory
  [/^(npm (?:error|ERR!) A complete log of this run can be found in: ).+$/, "$1"],
  [/^\(node:\d+\) /, "(node) "],
  [/cp-gate-\w+/g, "cp-gate"],
];

/** A line without what another run of the same suite prints differently. */
export const steady = (line: string): string => MOVING.reduce((text, [pattern, kept]) => text.replace(pattern, kept), line).trim();

/** Lines that say that a test passed, began or took a while, and those of a download. */
const HARMLESS = [
  /^\s*[✓✔√] /,
  new RegExp(`^ +(?:Start at {2}[\\d:]+|Duration {2}${TOOK}(?: \\(.+\\))?)$`),
  /^⎯+\[\d+\/\d+\]⎯*$/,
  new RegExp(`^PASS(?: \\S+\\.[cm]?[jt]sx?(?: \\(${TOOK}\\))?)?$`),
  new RegExp(`^Time: {8}${TOOK}(?:, estimated ${TOOK})?$`),
  /^ *--- PASS: /,
  /^=== (?:RUN|PAUSE|CONT|NAME) /,
  /^ok {2}\t\S+/,
  /^\? {3}\t\S+\t\[no test files\]$/,
  /^ *ok \d+(?: - .+)?$/,
  /^ *# Subtest: /,
  /^ *1\.\.\d+$/,
  /^ +(?:---|\.\.\.)$/,
  /^ +duration_ms: [\d.]+$/,
  /^ +type: '(?:test|suite)'$/,
  /^[ℹ#] duration_ms [\d.]+$/,
  /^test .+ \.\.\. ok$/,
  /^running \d+ tests?$/,
  /^\w+ \([\w.]+\) \.\.\. ok$/,
  /^Ran \d+ tests? in [\d.]+s$/,
  /^(?:collecting \.\.\. )?collected \d+ items?$/,
  /^\S+\.py::.+ PASSED(?: +\[ *\d+%\])?$/,
  /^[^>]+ > [^>]+ PASSED$/,
  /^> Task :\S+(?: (?:UP-TO-DATE|NO-SOURCE|FROM-CACHE))?$/,
  /^\d+ actionable tasks?: [\w\s,-]+$/,
  /^\[INFO\]$/,
  /^\[INFO\] Running [\w.$]+$/,
  /^\[INFO\] Tests run: \d+, Failures: 0, Errors: 0, Skipped: 0(?:, Time elapsed: .+)?$/,
  /^\[INFO\] Compiling \d+ source files? with /,
  /^\[INFO\] (?:Total time|Finished at): /,
  /^(?:\[INFO\] )?Download(?:ing|ed) from \S+: \S+(?: \(.+\))?$/,
  /^Progress \(\d+\): /,
  /^Running \d+ tests? using \d+ workers?$/,
  /^\[\d+\/\d+\] (?:\[[^\]]+\] › )?\S+:\d+:\d+ › /,
];

const wordsOf = (separator: string) => `\\d+ [a-z]+(?: [a-z]+)*(?:${separator}\\d+ [a-z]+(?: [a-z]+)*)*`;
const PYTEST = "\\d+ (?:failed|passed|skipped|deselected|xfailed|xpassed|warnings?|errors?|rerun)";

/** The summary lines that hold nothing but totals, each as its runner prints it. */
const TOTALS = [
  new RegExp(`^ +(?<label>Test Files|Tests|Snapshots|Errors) {2}(?<counts>${wordsOf(" \\| ")})(?: \\(\\d+\\))?$`),
  /^⎯+ (?<label>Failed Tests|Failed Suites) (?<counts>\d+) ⎯+$/,
  new RegExp(`^ *(?<label>❯ .+) \\((?<counts>\\d+ tests?(?: \\| \\d+ [a-z]+)*)\\)(?: ${TOOK})?$`),
  new RegExp(`^(?<label>Test Suites|Tests|Snapshots): +(?<counts>${wordsOf(", ")})$`),
  new RegExp(`^ {2}(?<counts>\\d+ (?:passing|pending|failing|passed|failed|skipped|flaky|interrupted|did not run))(?: \\(${TOOK}\\))?$`),
  /^[ℹ#] (?<counts>(?:tests|suites|pass|fail|cancelled|skipped|todo) \d+)$/,
  new RegExp(`^(?:=+ )?(?<counts>${PYTEST}(?:, ${PYTEST})*) in [\\d.]+s(?: \\([\\d:]+\\))?(?: =+)?$`),
  /^FAILED \((?<counts>[a-z ]+=\d+(?:, [a-z ]+=\d+)*)\)$/,
  /^test result: FAILED\. (?<counts>\d+ passed; \d+ failed; \d+ ignored; \d+ measured; \d+ filtered out); finished in [\d.]+s$/,
  new RegExp(`^\\[(?:ERROR|WARNING)\\] (?<counts>Tests run: \\d+, Failures: \\d+, Errors: \\d+, Skipped: \\d+)(?:, Time elapsed: ${TOOK}(?: <<< (?:FAILURE|ERROR)!)? --? in (?<label>\\S+))?$`),
  /^(?<counts>\d+ tests? completed, \d+ failed(?:, \d+ skipped)?)$/,
  /^(?<counts>\d+ examples?, \d+ failures?(?:, \d+ pending)?)$/,
];

const PASSED = /^(?:pass|passed|passing|total|tests?|suites|tests run|tests? completed|examples?)$/i;

type Counted = [text: string, times: number];

/** What is in a line of totals beside the tests that passed, which move when a change adds one. Null for any other line. */
function totalled(line: string): Counted[] | null {
  for (const pattern of TOTALS) {
    const { label = "", counts } = pattern.exec(line)?.groups ?? {};
    if (!counts) continue;
    return counts.split(/ \| |[,;] /).flatMap((clause): Counted[] => {
      const [, times] = /(\d+)/.exec(clause) ?? [];
      const word = clause.replace(/[\d:= ]+$|^\d+ ?/g, "");
      return PASSED.test(word) ? [] : [[`${label} ${word}`.trim(), Number(times)]];
    });
  }
  return null;
}

/** pytest and unittest: a character for each test, and a dot for one that passed. */
function dotted(line: string): Counted[] | null {
  const [, file = "", tests] = /^(\S+\.py )?([.FEsxX]+)(?: +\[ *\d+%\])?$/.exec(line) ?? [];
  return tests ? [...tests.replaceAll(".", "")].map((result) => [`${file}${result}`, 1]) : null;
}

/** Every line and how often it was printed, but for those that say a test passed. Counted, so that one more of the same is a difference. `secret` are lines nobody may be shown. */
export function comparedLines(lines: string[], secret: Set<string> = new Set()): Map<string, number> {
  const compared = new Map<string, number>();
  // node --test heads a group before it is known to pass, and ticks it after
  const ticked = new Set(lines.flatMap((line) => /^ *✔ (.+) \([\d.]+ms\)$/.exec(line)?.[1] ?? []));
  for (const line of lines) {
    if (HARMLESS.some((pattern) => pattern.test(line)) || ticked.has(/^ *▶ (.+)$/.exec(line)?.[1] ?? "")) continue;
    for (const [text, times] of totalled(line) ?? dotted(line) ?? ([[steady(line), 1]] as Counted[])) {
      const key = secret.has(line) ? hidden(text) : shortened(text);
      const before = compared.get(key);
      if (times > 0) compared.set(before === undefined ? copied(key) : key, (before ?? 0) + times);
    }
  }
  return compared;
}
