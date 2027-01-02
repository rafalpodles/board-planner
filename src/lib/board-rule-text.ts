import { unseenProblem } from "./skill-rules";
import type { ApiComment, ApiTaskQuestion } from "@/types";

export const BOARD_RULES_MAX = 40;
export const BOARD_RULE_MAX_LENGTH = 300;

export type ParsedRule = { ok: true; text: string } | { ok: false; error: string };

const refused = (error: string): ParsedRule => ({ ok: false, error });
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** A rule as it is kept: one line, with nothing in it that a reader would not see */
export function parseBoardRule(raw: unknown): ParsedRule {
  if (typeof raw !== "string" || !raw.trim()) return refused("Write the rule first");
  if (unseenProblem("", raw)) return refused("The rule has hidden characters. Type it again.");
  const text = oneLine(raw);
  return text.length > BOARD_RULE_MAX_LENGTH ? refused(`A rule may have at most ${BOARD_RULE_MAX_LENGTH} characters`) : { ok: true, text };
}

// Less than this is a heading or a "No.", and not what somebody said
const A_SENTENCE = 15;
const A_LINE = BOARD_RULE_MAX_LENGTH / 2;

/** As much of a text as fits a rule: whole sentences, whole words of a longer one, or whole characters where no spaces are */
function shortened(raw: string): string {
  const text = oneLine(raw);
  if (text.length <= BOARD_RULE_MAX_LENGTH) return text;
  const start = text.slice(0, BOARD_RULE_MAX_LENGTH + 1);
  const sentences = /^.*(?:[.!?](?=\s)|[。！？؟](?=.))/.exec(start)?.[0] ?? "";
  if (sentences.length >= A_SENTENCE) return sentences;
  const words = /^.*(?=\s)/.exec(start)?.[0] ?? "";
  if (words.length >= A_LINE) return words;
  let end = 0;
  for (const { index, segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    if (index + segment.length > BOARD_RULE_MAX_LENGTH) break;
    end = index + segment.length;
  }
  return text.slice(0, end).replace(/[\u200C\u200D]+$/, "");
}

// No other check begins its reason like this. An older worker wrote the reason as it was, and not in a block
const REFUSED_AT = String.raw`^The execution worker blocked the merge at the \*\*.+?\*\* gate\.\n\n`;
const REVIEWER_REFUSED = new RegExp(String.raw`${REFUSED_AT}(?:In (?:(?!: )[^\n])+: )?(?:A previous attempt [^\n]+\n\n)?the reviewer rejected the change: `);
// A place with ": " in it is taken for an older worker's line, which may go on with any check's words
const REFUSED_IN_BLOCK = new RegExp(
  String.raw`${REFUSED_AT}(?:In (?:(?!: )[^\n])+\n\n|A previous attempt [^\n]+\n\n)?(\x60{3,})question\nthe reviewer rejected the change: ?([^]*?)\n\1(?:\n|$)`
);
const LIST = /^[ \t]*(?:[-*•]|\d+[.)])\s/;
const HEADING = /^#{1,6} .+$/;
const WORKER_ADDS = /^(?:The work is |The change it refused:|\*\*The )/;

/** The reviewer's first paragraph, with what it announces: a list, or the paragraph under a heading */
function reviewersWords(body: string): string {
  const inBlock = REFUSED_IN_BLOCK.exec(body)?.[2];
  const begins = REVIEWER_REFUSED.exec(body);
  if (inBlock === undefined && !begins) return "";
  const said = inBlock ?? body.slice(begins![0].length);
  const blocks = said.split(/\n[ \t]*\n/).filter((block) => block.trim());
  const end = blocks.findIndex((block, at) => {
    const before = blocks[at - 1] ?? "";
    const listGoesOn = LIST.test(block) && (/:\s*$/.test(before) || before.split("\n").some((line) => LIST.test(line)));
    return (inBlock === undefined && WORKER_ADDS.test(block)) || !(at === 0 || HEADING.test(before.trim()) || listGoesOn);
  });
  return (end === -1 ? blocks : blocks.slice(0, end)).map((block) => block.trim().replace(/^#{1,6} /, "")).join("\n");
}

/** What a rule made from this comment begins as, or null for one that no rule is made from */
export function ruleDraftFrom({ body, source, editedSource }: Pick<ApiComment, "body" | "source" | "editedSource">): string | null {
  if (editedSource && editedSource !== source) return null;
  if (source === "web-ui") return shortened(body) || null;
  if (source === "worker") return shortened(reviewersWords(body)) || null;
  return null;
}

/** What a rule made from an answer begins as. An option is the agent's wording and not the person's, so it is left out */
export const ruleDraftFromAnswer = ({ text }: Pick<NonNullable<ApiTaskQuestion["answer"]>, "text">): string => shortened(text);
