import { stripControlCharacters } from "./identifiers";

// The scripts whose spelling needs an unseen joiner. Before any other letter it can only hide something
const JOINED_LETTER = String.raw`(?=[\p{L}\p{M}])[${["Arab", "Beng", "Deva", "Gujr", "Guru", "Knda", "Mlym", "Orya", "Sinh", "Taml", "Telu"].map((script) => String.raw`\p{scx=${script}}`).join("")}]`;
const NEEDED_JOINER = [
  // A Persian ending also follows a number or a foreign name
  String.raw`\u200C(?<=(?![\uFE0E\uFE0F])[\p{L}\p{M}\p{Nd}]\u200C)(?=${JOINED_LETTER})`,
  String.raw`\u200D(?<=${JOINED_LETTER}\u200D)(?=${JOINED_LETTER})`,
  String.raw`\u200D(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F]\u200D)(?=\p{Extended_Pictographic})`,
].join("|");

// What a reader would not see: marks no screen draws, marks that turn text round, line ends only an interpreter knows.
// Allowed are an emoji's own marks, and a byte order mark or a form feed where sources begin with one.
const UNSEEN = new RegExp(
  String.raw`(?!${NEEDED_JOINER})(?:[\0-\x08\v\x0E-\x1F\x7F-\x9F\u2028\u2029\u2800\uF860\uF861\uFFF9-\uFFFC\p{Noncharacter_Code_Point}]|\r(?!\n)|(?<!^|\n)\f|(?<!^)\uFEFF|(?<!\p{Extended_Pictographic}|[#*\d](?=\uFE0F\u20E3))[\uFE0E\uFE0F]|(?![\uFE0E\uFE0F\uFEFF])\p{Default_Ignorable_Code_Point})`,
  "u"
);
const AROUND_JOINERS = new RegExp(`(${NEEDED_JOINER})`, "u");

/** Where the first character is that a reader would not see, or -1 */
export const firstUnseen = (text: string): number => text.search(UNSEEN);

/** A text on one line, without what reorders or hides it. A joiner that spelling or an emoji needs stays */
export const onOneLine = (text: string): string =>
  text
    .replace(/\s+/g, " ")
    .split(AROUND_JOINERS)
    .map((part, at) => (at % 2 ? part : stripControlCharacters(part)))
    .join("")
    .trim();
