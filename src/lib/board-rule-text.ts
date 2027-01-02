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
  return text.slice(0, end);
}

// The reviewer's own words, with the list they announce, and no other check's: each of those begins its reason in another way
const REVIEWER_REFUSED =
  /^The execution worker blocked the merge at the \*\*.+?\*\* gate\.\n\n(?:In [^\n]+?: )?(?:A previous attempt [^\n]+\n\n)?the reviewer rejected the change: ((?:.*(?:\n.+)*:\n\n(?=[-*•] |\d+[.)] ))?.*(?:\n.+)*)/;

/** What a rule made from this comment begins as, or null for one that no rule is made from */
export function ruleDraftFrom({ body, source, editedSource }: Pick<ApiComment, "body" | "source" | "editedSource">): string | null {
  if (editedSource && editedSource !== source) return null;
  if (source === "web-ui") return shortened(body) || null;
  if (source === "worker") return shortened(REVIEWER_REFUSED.exec(body)?.[1] ?? "") || null;
  return null;
}

/** What a rule made from an answer begins as. An option is the agent's wording and not the person's, so it is left out */
export const ruleDraftFromAnswer = ({ text }: Pick<NonNullable<ApiTaskQuestion["answer"]>, "text">): string => shortened(text);
