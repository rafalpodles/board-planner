import { scrub, withoutControl } from "./scrub.js";

const LINE_BREAKS = /\r\n?|[\u0085\u2028\u2029]/g;
// A joiner and the emoji selector (FE0F) are judged by what they stand between, the rest never show
const UNPRINTED = /(?![\t\n\u200c\u200d\ufe0f])[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\p{Noncharacter_Code_Point}]/gu;
const JOINERS = /[\u200c\u200d\ufe0f]+/g;
const WRITTEN_JOINERS = new Set(["\u200c", "\u200d", "\ufe0f", "\ufe0f\u200d"]);

const MAX_NAME_CHARS = 100;

// Emoji and some scripts are written with joiners, one at a time and never beside ASCII, which every
// secret is made of. Anywhere else they only split a secret or hide text
function withoutUnprinted(text: string): string {
  const printed = text.replace(UNPRINTED, "");
  return printed.replace(JOINERS, (joiners, at: number) => {
    const before = printed.charCodeAt(at - 1);
    const after = printed.charCodeAt(at + joiners.length);
    return WRITTEN_JOINERS.has(joiners) && before > 0x7f && after > 0x7f ? joiners : "";
  });
}

/** What a terminal would have shown of a text, line by line. Holds what it held of secrets. */
export function printable(text: string): string {
  return withoutUnprinted(withoutControl(text).replace(LINE_BREAKS, "\n"));
}

/** Untrusted text without control characters or secrets, in that order, so nothing unprinted can split a secret. */
export function cleanUntrusted(text: string): string {
  return scrub(withoutUnprinted(text.replace(LINE_BREAKS, "\n"))).trim();
}

export interface QuoteLimits {
  limit: number;
  /** Which end of a text over the limit is quoted. */
  keep: "start" | "end";
  /** Part of it is missing already, so the quotation says so even when the rest fits. */
  alreadyCut?: boolean;
  /** The language of the block, for one a person reads in a comment. */
  tag?: string;
}

/** Text somebody else wrote, as a block the agent can tell from its own instructions and the text cannot close. */
export function quoteUntrusted(text: string, limits: QuoteLimits): string {
  return quoteCleaned(cleanUntrusted(text), limits);
}

/** The same for a text that went through cleanUntrusted. */
export function quoteCleaned(clean: string, { limit, keep, alreadyCut = false, tag }: QuoteLimits): string {
  const over = clean.length > limit;
  const kept = over ? withoutUnprinted(keep === "start" ? clean.slice(0, limit) : clean.slice(-limit)) : clean;
  const note = over || alreadyCut ? `\n(Cut: only the ${keep === "start" ? "first" : "last"} ${Math.min(limit, clean.length)} characters are quoted.)` : "";
  return `${fenced(kept, tag)}${note}`;
}

const fenceFor = (text: string, shortest: number): string =>
  "`".repeat(Math.max(shortest, 1 + Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))));

/** Text already cleaned, between more backticks than it holds. `tag` is the language of the block. */
export function fenced(text: string, tag = ""): string {
  const fence = fenceFor(text, 3);
  return `${fence}${tag}\n${text}\n${fence}`;
}

/** Text already cleaned, on one line of a comment as code, which nothing in it can close. */
export function inCode(text: string): string {
  const line = text.replace(/\s+/g, " ");
  const fence = fenceFor(line, 1);
  return `${fence} ${line} ${fence}`;
}

/** Untrusted text on one line, whole, in quotes it cannot close. */
export function quoteLine(text: string): string {
  return JSON.stringify(cleanUntrusted(text).replace(/\s+/g, " "));
}

/** An untrusted name on one line, in quotes it cannot close. */
export function quoteName(name: string, fallback = ""): string {
  const clean = withoutUnprinted(cleanUntrusted(name.replace(/\s+/g, " ")).slice(0, MAX_NAME_CHARS));
  return JSON.stringify(clean || fallback);
}
