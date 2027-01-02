export const MAX_JOURNAL_ENTRIES = 2000;
export const JOURNAL_BATCH = 50;
export const MAX_JOURNAL_PATH = 200;

// A joiner and the emoji selector are part of how some names are written; nothing else that never shows is
const UNSHOWN = /(?![\u200c\u200d\ufe0f])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Noncharacter_Code_Point}]/u;
const ROOTED = /^(?:[/\\~]|[a-z][a-z0-9+.-]*:[/\\])/i;
const PROGRAM = /^[a-z0-9][a-z0-9._+-]{0,29}$/i;
const LIKE_A_TOKEN = /^(?:(?=.*[A-Z])(?=.*\d).{12,}|[0-9a-f-]{16,})$/;

/** A path inside a repository, and never one that says where the repository is. */
export function isJournalPath(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > MAX_JOURNAL_PATH) return false;
  if (UNSHOWN.test(value) || ROOTED.test(value)) return false;
  return value.split("/").every((part) => part !== "" && part !== "..");
}

/** The bare name of a program. */
export function isJournalCommand(value: unknown): value is string {
  return typeof value === "string" && PROGRAM.test(value) && !LIKE_A_TOKEN.test(value);
}
