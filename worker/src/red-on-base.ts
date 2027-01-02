import { homedir, tmpdir } from "node:os";
import { stripVTControlCharacters } from "node:util";
import type { BaseTestsAnswer } from "./base-tests.js";
import { scrub } from "./scrub.js";

export type RedOnBase = Extract<BaseTestsAnswer, { kind: "red-on-base" }>;

const MAX_NAME_CHARS = 160;
const MAX_LIST_CHARS = 700;
const MAX_WHY_CHARS = 300;
// Under what the board comment is cut to, so that what is said last is never what is lost
const MAX_COMMENT_CHARS = 1900;

/** The first red base holds nothing, since the next task may be the one that repairs the tests. */
export const holdsAgent = ({ sincePassed }: RedOnBase): boolean => sincePassed > 1;

/** Text the suite printed, on one line and unable to close a code span. Scrubbed before it is cut. */
function printed(text: string, limit = MAX_NAME_CHARS): string {
  let line = scrub(stripVTControlCharacters(text));
  for (const [path, short] of [[homedir(), "~"], [tmpdir(), "[tmp]"]]) if (path.length > 1) line = line.replaceAll(path, short);
  line = line
    .replace(/(?:\/private)?\/var\/folders\/[^\s:)]+|\/private\/tmp\/[^\s:)]+/g, "[tmp]")
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029`]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

/** As many from the start as there is room for, and never none. */
function fitting(lines: string[], room: number): string[] {
  let length = 0;
  return lines.filter((line, index) => (length += line.length + 1) <= room || index === 0);
}

function listed(tests: string[], room = MAX_LIST_CHARS): string {
  const lines = fitting(tests.slice(0, MAX_LIST_CHARS).map(printedLine), room);
  const more = tests.length - lines.length;
  return [...lines, ...(more > 0 ? [`- and ${more} more`] : [])].join("\n");
}

const printedLine = (line: string) => `- \`${printed(line)}\``;

const count = (tests: string[]) => `${tests.length} ${tests.length === 1 ? "test" : "tests"}`;

/** For the run's record and the notification, which hold a sentence. */
export function redOnBaseDetail({ baseSha, tests }: RedOnBase): string {
  const which = tests.length ? `${count(tests)}, ${printed(tests[0])}${tests.length > 1 ? " first" : ""}` : "the suite names none";
  return `the tests were already failing on base ${baseSha.slice(0, 10)}: ${which}`;
}

/** What the task says. `where` is the work, which is kept whatever the base is, and last, as several repositories make it long. */
export function redOnBaseComment(red: RedOnBase, baseBranch: string, where: string): string {
  const branch = `\`${printed(baseBranch)}\``;
  const base = `${branch} at \`${red.baseSha.slice(0, 10)}\``;
  const held = holdsAgent(red)
    ? `\n\nThis worker already saw them fail on ${branch} in the last day or so, and has not seen them pass there since, so it now leaves the project's other tasks on this agent in their column. Between tasks it runs the tests on ${branch} again, when that moves and otherwise at growing intervals of up to an hour, and takes them once the tests pass there, once the project's commands or the agent's gates change, after a day at most, or when the worker is restarted. Another agent, or a person, can take the repair.`
    : "";
  const before =
    `The execution worker stopped: the tests were already failing before it changed anything, so this run did not spend an attempt. ` +
    `Once they pass on ${branch}, move this task back to run it again.${held}\n\n`;
  const what = red.tests.length
    ? `${red.tests.length === 1 ? "This test fails" : `These ${red.tests.length} tests fail`} on ${base}, without this change. With it the suite names no other, ends with the same exit code and prints nothing else but what passed:`
    : `The test command fails on ${base} without this change, and prints the same with it. It names no test; its last lines:`;
  const room = Math.min(MAX_LIST_CHARS, MAX_COMMENT_CHARS - before.length - what.length - where.length);
  const list = red.tests.length ? listed(red.tests, room) : fitting(red.lastLines.map(printedLine).reverse(), room).reverse().join("\n");
  return `${before}${what}\n\n${list}\n\n${where}`;
}

/** What is added after the output of a refusal the change did cause, or "" where there is nothing to add. */
export function besideRefusal(answer: BaseTestsAnswer | null): string {
  if (answer?.kind === "undecided") {
    const output = answer.output ? `: \`${printed(answer.output, MAX_WHY_CHARS)}\`` : "";
    return `Whether the tests were already failing on the base branch could not be told: ${printed(answer.why, MAX_WHY_CHARS)}${output}`;
  }
  if (answer?.kind !== "only-with-change" || answer.alreadyRed.length === 0) return "";
  return `${answer.alreadyRed.length} of these tests ${answer.alreadyRed.length === 1 ? "fails" : "fail"} on the base branch too. Only with this change:\n\n${listed(answer.newlyRed)}`;
}
