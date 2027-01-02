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

/** As much of a text as fits a rule: whole sentences, or whole words of a longer one */
function shortened(raw: string): string {
  const text = oneLine(raw);
  if (text.length <= BOARD_RULE_MAX_LENGTH) return text;
  const start = text.slice(0, BOARD_RULE_MAX_LENGTH + 1);
  return /^.*[.!?](?=\s)/.exec(start)?.[0] ?? /^.*(?=\s)/.exec(start)?.[0] ?? "";
}

// The reviewer's own words, and no other check's: each of those begins its reason in another way
const REVIEWER_REFUSED =
  /^The execution worker blocked the merge at the \*\*.+?\*\* gate\.\n\n(?:In [^\n]+?: )?(?:A previous attempt [^\n]+\n\n)?the reviewer rejected the change: (.*(?:\n.+)*)/;

/** What a rule made from this comment begins as, or null for one that no rule is made from */
export function ruleDraftFrom({ body, source, editedSource }: Pick<ApiComment, "body" | "source" | "editedSource">): string | null {
  if (editedSource && editedSource !== source) return null;
  if (source === "web-ui") return shortened(body) || null;
  if (source === "worker") return shortened(REVIEWER_REFUSED.exec(body)?.[1] ?? "") || null;
  return null;
}

/** What a rule made from an answer begins as. An option is the agent's wording and not the person's, so it is left out */
export const ruleDraftFromAnswer = ({ text }: Pick<NonNullable<ApiTaskQuestion["answer"]>, "text">): string => shortened(text);
