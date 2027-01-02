const LINE_BREAKS = /\r\n?|[\u0085\u2028\u2029]/g;
// A joiner and the emoji selector (FE0F) are judged by what they stand between, the rest never show
const UNPRINTED = /(?![\t\n\u200c\u200d\ufe0f])[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Noncharacter_Code_Point}]/gu;
const JOINERS = /[\u200c\u200d\ufe0f]+/g;
const WRITTEN_JOINERS = new Set(["\u200c", "\u200d", "\ufe0f", "\ufe0f\u200d"]);

// The same as worker/src/quote.ts, so that an agent is quoted what a person was shown
function withoutUnprinted(text: string): string {
  const printed = text.replace(UNPRINTED, "");
  return printed.replace(JOINERS, (joiners, at: number) => {
    const before = printed.charCodeAt(at - 1);
    const after = printed.charCodeAt(at + joiners.length);
    return WRITTEN_JOINERS.has(joiners) && before > 0x7f && after > 0x7f ? joiners : "";
  });
}

// Every space of any width, and what is no space but draws nothing either: an empty Braille cell, a null notehead, blank hieroglyphs
const BLANKS = /[\p{Zs}\u2800\u{1d159}\u{13441}\u{13442}]/gu;
const MAX_BLANKS = 32;
const LONG_GAPS = new RegExp(`[ \\t]{${MAX_BLANKS + 1},}`, "g");

/** A text somebody else wrote as it looks on a page, with no gap in it that could push a part out of sight. */
export function printableText(text: string): string {
  const lines = withoutUnprinted(text.replace(LINE_BREAKS, "\n").replace(BLANKS, " "))
    .replace(LONG_GAPS, (gap) => gap.slice(0, MAX_BLANKS))
    .split("\n")
    .map((line) => line.trimEnd());
  return lines.filter((line, at) => line || lines[at - 1] || at === 0).join("\n").trim();
}

export const printableLine = (text: string): string => printableText(text).replace(/\s+/g, " ");
