// The markdown parser is quadratic in the shape of the body, and throws out of its own stack when
// nesting runs deep (BP-1107): 6,000 `>` stall a tab for seconds and then crash the page. A body
// past any limit here is not parsed; it is read and shown as text.
const MOST_PARSED_CHARS = 20_000;
const MOST_EMPHASIS_MARKERS = 2_000;
const MOST_LAZY_LINES = 500;
const NESTING_TOKENS = 40;

// A run of container markers (`>`, `-`, `*`, `+`, `1.`) at the start of a line
const DEEPLY_NESTED = new RegExp(
  `^(?:[ \\t]*(?:>|[-*+](?=[ \\t])|\\d{1,9}[.)](?=[ \\t]))){${NESTING_TOKENS},}`,
  "m"
);
// Only a space or a tab makes a line blank to the parser; a no-break space is text
const BLANK_LINE = /^[ \t]*$/;
const CONTAINER_LINE = /^[ \t]*(?:>|[-*+][ \t]|\d{1,9}[.)][ \t])/;

const LINE_BREAK = /\r\n|\r|\n/;
const OPENING_FENCE = /^(?:(`{3,})[^`]*|(~{3,}).*)$/;
// An indented fence may be a list item's, and what follows a tag may not be Markdown at all
const UNSURE_FROM_HERE = /^ {0,3}<|^ {1,3}(?:`{3}|~{3})/;

/**
 * The closed code blocks that stand in no list or quote, as the indexes of their two fences, read line by line
 * as the parser reads them. Ends at a line after which the parser may see the blocks elsewhere.
 */
export function closedCodeBlocks(lines: string[]): [number, number][] {
  const blocks: [number, number][] = [];
  for (let at = 0; at < lines.length; at++) {
    const opening = OPENING_FENCE.exec(lines[at]);
    const fence = opening?.[1] ?? opening?.[2];
    if (!fence) {
      if (UNSURE_FROM_HERE.test(lines[at])) break;
      continue;
    }
    const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
    let end = at + 1;
    while (end < lines.length && !closing.test(lines[end])) end++;
    if (end === lines.length) break;
    blocks.push([at, end]);
    at = end;
  }
  return blocks;
}

function outsideCodeBlocks(markdown: string): string {
  const lines = markdown.replace(/^\uFEFF/, "").split(LINE_BREAK);
  for (const [opening, closing] of closedCodeBlocks(lines)) lines.fill("", opening, closing + 1);
  return lines.join("\n");
}

/** `quotesInBlocks`: written by a worker, which puts what it quotes into code blocks, so those are not counted. */
export function tooCostlyToParse(body: string, { quotesInBlocks = false } = {}): boolean {
  if (body.length > MOST_PARSED_CHARS) return true;
  const markdown = quotesInBlocks ? outsideCodeBlocks(body) : body;
  if (DEEPLY_NESTED.test(markdown)) return true;

  let markers = 0;
  let atLineStart = true;
  for (let i = 0; i < markdown.length; i++) {
    const char = markdown[i];
    if (char === "\n" || char === "\r") {
      atLineStart = true;
      continue;
    }
    if (char === " " || char === "\t") continue;
    const bullet = atLineStart && char === "*" && /[ \t]/.test(markdown[i + 1] ?? "");
    atLineStart = false;
    if ((char !== "*" && char !== "_") || bullet) continue;
    // snake_case and __dunder__ names: an underscore between two word characters emphasises nothing
    if (char === "_" && /\w/.test(markdown[i - 1] ?? "") && /\w/.test(markdown[i + 1] ?? "")) continue;
    if (++markers > MOST_EMPHASIS_MARKERS) return true;
  }

  // Lines that continue a quote or list item without repeating its marker
  let inContainer = false;
  let lazy = 0;
  for (const line of markdown.split(LINE_BREAK)) {
    if (BLANK_LINE.test(line)) {
      inContainer = false;
      lazy = 0;
    } else if (CONTAINER_LINE.test(line)) {
      inContainer = true;
    } else if (inContainer && ++lazy > MOST_LAZY_LINES) {
      return true;
    }
  }
  return false;
}
