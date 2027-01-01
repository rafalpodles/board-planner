import { scrub } from "./scrub.js";

const LINE_BREAKS = /\r\n?|[\u0085\u2028\u2029]/g;
// Zero-width joiners stay: scripts and emoji are written with them
const UNPRINTED = /(?![\t\n\u200c\u200d])[\p{Cc}\p{Cf}\p{Cs}]/gu;

const MAX_NAME_CHARS = 100;

/** Untrusted text without control characters or secrets, in that order, so nothing unprinted can split a secret. */
export function cleanUntrusted(text: string): string {
  return scrub(text.replace(LINE_BREAKS, "\n").replace(UNPRINTED, "")).trim();
}

export interface QuoteLimits {
  limit: number;
  /** Which end of a text over the limit is quoted. */
  keep: "start" | "end";
}

/** Text somebody else wrote, as a block the agent can tell from its own instructions and the text cannot close. */
export function quoteUntrusted(text: string, { limit, keep }: QuoteLimits): string {
  const clean = cleanUntrusted(text);
  const cut = clean.length > limit;
  const kept = cut ? (keep === "start" ? clean.slice(0, limit) : clean.slice(-limit)).replace(UNPRINTED, "") : clean;
  const longestRun = Math.max(0, ...(kept.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const note = cut ? `\n(Cut: only the ${keep === "start" ? "first" : "last"} ${limit} characters are quoted.)` : "";
  return `${fence}\n${kept}\n${fence}${note}`;
}

/** An untrusted name on one line, in quotes it cannot close. */
export function quoteName(name: string, fallback = ""): string {
  const clean = cleanUntrusted(name.replace(/\s+/g, " ")).slice(0, MAX_NAME_CHARS).replace(UNPRINTED, "");
  return JSON.stringify(clean || fallback);
}
