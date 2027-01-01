import { isErasedLabel } from "@/lib/erased-label";
import { PROJECT_KEY_MAX_LENGTH, PROJECT_KEY_PATTERN } from "@/lib/urls";
import { PM_USERNAME } from "@/lib/pm/username";

/**
 * A project key and a username are not free text. Both are interpolated into places that give
 * their characters meaning — a task URL, a notification title, and from there the markup of a
 * Slack or Discord message, where `>` closes a link and `#` opens a heading. Escaping at each of
 * those sinks has been tried and keeps missing one: the character sets differ per service, and a
 * new sink arrives without one. Constraining the source is the version that stays fixed (BP-401).
 *
 * `PROJECT_KEY_PATTERN` is reused rather than restated: it is what the router already accepts as a
 * project segment, so a key it would refuse to route was never usable anyway.
 */
export { PROJECT_KEY_MAX_LENGTH, PROJECT_KEY_PATTERN };

/**
 * Lower-case, and long enough for the machine accounts this instance mints itself
 * (`worker-<24 hex>` is 31 characters — see `src/lib/worker-user.ts`).
 */
export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{1,31}$/;

export const PROJECT_KEY_RULE =
  `A project key starts with a letter and may hold up to ${PROJECT_KEY_MAX_LENGTH} letters, digits, hyphens or underscores`;
export const USERNAME_RULE =
  "A username is lower-case, starts with a letter or digit, and may hold up to 32 letters, digits, dots, hyphens or underscores";

export function isValidProjectKey(key: string): boolean {
  return PROJECT_KEY_PATTERN.test(key);
}

const LETTERS_WITHOUT_A_DECOMPOSITION: Record<string, string> = {
  Ł: "L",
  Ø: "O",
  Æ: "AE",
  Œ: "OE",
};

export function latinFold(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[ŁØÆŒłøæœ]/g, (letter) => {
      const folded = LETTERS_WITHOUT_A_DECOMPOSITION[letter.toUpperCase()];
      return letter === letter.toUpperCase() ? folded : folded.toLowerCase();
    });
}

export function suggestProjectKey(name: string, taken: Iterable<string> = []): string {
  const words = latinFold(name)
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean);
  while (words.length > 0 && !/^[A-Z]/.test(words[0])) words.shift();
  if (words.length === 0) return "";
  const base =
    words.length === 1
      ? words[0].slice(0, 3)
      : words
          .slice(0, 4)
          .map((word) => word[0])
          .join("");

  const used = new Set([...taken].map((key) => key.toUpperCase()));
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

const CONNECTOR_USERNAME = /^connector-[a-z]+$/;

// The identities this instance mints for itself, and the label a deleted account is left under; a person holding one would be taken for it
export function isReservedUsername(username: string): boolean {
  return username === PM_USERNAME || /^worker-[0-9a-f]{24}$/.test(username) || CONNECTOR_USERNAME.test(username) || isErasedLabel(username);
}

export function isValidUsername(username: string): boolean {
  return USERNAME_PATTERN.test(username);
}

/**
 * A display name is free text — it has to hold anybody's name, in any script, so a pattern that
 * enumerated the allowed characters would refuse somebody theirs. What it may not hold is a
 * control character. The sinks BP-401 constrained a username for read this field too: a
 * notification title on its way into a Slack or Discord message, and the PM agent's system prompt
 * (`src/lib/pm/agent.ts`), where a newline ends the line the instruction was written on.
 *
 * A source constraint, not an escaping layer: these characters never reach a sink because they are
 * never stored. It says nothing about the characters that are — a name is still text somebody
 * chose, and every renderer still has to treat it as text.
 */
export const FULL_NAME_MAX_LENGTH = 80;

export const FULL_NAME_RULE = `A name cannot be blank, must be at most ${FULL_NAME_MAX_LENGTH} characters, and cannot contain line breaks or other control characters`;

// C0, DEL and C1; the two Unicode separators that break a line in a renderer without being matched
// by \s in a JavaScript regex; and the bidi-override, bidi-isolate and zero-width family — the
// characters a "Trojan Source"-style payload uses to make a name RENDER as something other than
// what it is, which control-character stripping alone does not stop (BP-413 review). That distinct
// risk is why this range is wider than "characters that break layout": U+202E (RTL override) does
// not break a line or reach any script sink, it just lies to whoever reads the string with their
// own eyes — which for an unauthenticated machine's name is the entire trust boundary a person's
// approval click depends on.
//
// Exported so a writer that cannot refuse a name outright — a machine's own display name has
// nobody to hand a 400 to and ask to retype (BP-413) — can strip the same characters this refuses,
// rather than restating the set.
export function isControlCodePoint(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200f) || // zero-width space/joiners, and the LTR/RTL marks
    (code >= 0x202a && code <= 0x202e) || // bidi embeds and overrides
    (code >= 0x2066 && code <= 0x2069) || // bidi isolates
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0xfeff // BOM / zero-width no-break space
  );
}

// Dropped rather than refused: the writers that need this (a machine's own name, BP-413) have
// nobody to hand a 400 to and ask to retype.
export function stripControlCharacters(value: string): string {
  let out = "";
  for (const character of value) {
    if (!isControlCodePoint(character.codePointAt(0) ?? 0)) out += character;
  }
  return out;
}

export function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    if (isControlCodePoint(character.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

// The schema trims, so validate what will be stored — checking the untrimmed string is what let a
// name of nothing but spaces past the admin form's `!fullName` check and into a 500 (BP-410).
export function normaliseFullName(fullName: string): string {
  return fullName.trim();
}

export function isValidFullName(fullName: string): boolean {
  if (fullName.length === 0 || fullName.length > FULL_NAME_MAX_LENGTH) return false;
  return !hasControlCharacters(fullName);
}

/**
 * Blank as a reader means it, which `trim()` does not: it removes whitespace, and the ways to write
 * a string that paints nothing are wider than whitespace. A title of one zero-width space was
 * stored and rendered as an empty heading on the board and on the task screen — the outcome BP-437
 * exists to prevent, one paste further along (BP-440).
 *
 * `\p{Cf}` is most of it (U+200B, the word joiner U+2060, the BOM, the bidi controls). The two
 * Hangul fillers are named separately because they are `Lo` — letters by category, blank by
 * rendering, which is why this cannot be a category check alone.
 */
const INVISIBLE_CATEGORIES = /[\s\p{Cc}\p{Cf}\p{Zs}]/u;
const HANGUL_FILLERS = new Set([0x3164, 0xffa0]);

export function rendersBlank(value: string): boolean {
  for (const character of value) {
    if (HANGUL_FILLERS.has(character.codePointAt(0) ?? 0)) continue;
    if (!INVISIBLE_CATEGORIES.test(character)) return false;
  }
  return true;
}

/**
 * A task title and an acceptance criterion are free text like a display name, and they live here
 * for the same reason: what constrains them is a character rule, not a pattern. The control-
 * character half is `isControlCodePoint` shared rather than restated — U+202E does not render
 * blank, it reverses the rendering of everything after it.
 *
 * The length cap is the other half. Nothing capped a title at any layer, so a megabyte of one
 * saved and then reached `src/lib/notifications.ts`, which interpolates a title into a Slack
 * payload. 200 keeps every stored title under the 256 the worker truncates a branch name and a PR
 * title at (`worker/src/delivery.ts`), the tightest consumer downstream.
 */
export const TASK_TITLE_MAX_LENGTH = 200;
export const CRITERION_TEXT_MAX_LENGTH = 500;
export const MAX_CHECKLIST_ITEMS = 200;
export const TASK_DESCRIPTION_MAX_LENGTH = 100_000;
export const COMMENT_BODY_MAX_LENGTH = 20_000;
export const AI_PROMPT_MAX_LENGTH = 10_000;

/**
 * The two per-project lists BP-323 missed. Both are read on every board load and both grew without
 * a ceiling of any kind (BP-716). Fifty each, taking the custom-field list's number rather than
 * inventing a third — its number only, not its mechanism: that one is checked with a count read
 * after loading the document, which bounds nothing under concurrency, and these two are enforced
 * in the write's own filter.
 *
 * A template's own text is bounded by what it becomes: a template is copied into a task, so
 * holding it to the task's limits is the only bound that means anything downstream.
 */
export const MAX_CATEGORIES = 50;
export const MAX_TASK_TEMPLATES = 50;
export const MAX_SAVED_VIEWS = 300;
export const MAX_SHARED_VIEWS = 50;
export const MAX_SAVED_VIEWS_PER_PERSON = 25;
export const SAVED_VIEW_NAME_MAX_LENGTH = 100;
export const SAVED_VIEW_TEXT_MAX_LENGTH = 200;
export const CATEGORY_NAME_MAX_LENGTH = 50;
export const TEMPLATE_NAME_MAX_LENGTH = 100;

export const COMMENT_BODY_RULE = `A comment must be at most ${COMMENT_BODY_MAX_LENGTH.toLocaleString("en-US")} characters`;
export const TASK_TITLE_RULE = `A title must be at most ${TASK_TITLE_MAX_LENGTH} characters and cannot contain zero-width, bidi or other control characters`;
export const CRITERION_TEXT_RULE = `An acceptance criterion must be at most ${CRITERION_TEXT_MAX_LENGTH} characters and cannot contain zero-width, bidi or other control characters`;

export function isValidTaskTitle(title: string): boolean {
  if (rendersBlank(title) || title.length > TASK_TITLE_MAX_LENGTH) return false;
  return !hasControlCharacters(title);
}

export function isValidCriterionText(text: string): boolean {
  if (rendersBlank(text) || text.length > CRITERION_TEXT_MAX_LENGTH) return false;
  return !hasControlCharacters(text);
}
