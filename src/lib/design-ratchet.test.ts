import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import allowed from "./design-ratchet.json";

const SRC = join(__dirname, "..");
const ROOT = join(SRC, "..");

const PALETTE_HUES =
  "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const COLOUR_UTILITIES =
  "bg|text|border(?:-[trblxy])?|ring|ring-offset|outline|fill|stroke|from|via|to|divide|placeholder|accent|caret|decoration|shadow";

const PATTERNS = {
  arbitrarySize: /(?<![\w-])text-\[\d+(?:\.\d+)?(?:px|rem|em)\]/g,
  paletteColour: new RegExp(
    String.raw`(?<![\w-])(?:${COLOUR_UTILITIES})-(?:(?:${PALETTE_HUES})-\d{2,3}|black|white)(?:\/\d{1,3})?(?![\w-])`,
    "g"
  ),
  hexLiteral:
    /(?:(?<=["'`[]|[,:]\s?)#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})|(?<=\(\s?)#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}))(?![\w-])/g,
} as const;

type Kind = keyof typeof PATTERNS;
type Counts = Partial<Record<Kind, number>>;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return entry.endsWith(".tsx") && !entry.endsWith(".test.tsx") ? [path] : [];
  });
}

function withoutComments(text: string): string {
  return text
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

function countIn(text: string): Counts {
  const code = withoutComments(text);
  const counts: Counts = {};
  for (const kind of Object.keys(PATTERNS) as Kind[]) {
    const n = code.match(PATTERNS[kind])?.length ?? 0;
    if (n > 0) counts[kind] = n;
  }
  return counts;
}

const actual: Record<string, Counts> = Object.fromEntries(
  sources(SRC)
    .map((path) => [relative(ROOT, path), countIn(readFileSync(path, "utf8"))] as const)
    .filter(([, counts]) => Object.keys(counts).length > 0)
);
const allowance = allowed as Record<string, Counts>;
const KINDS = Object.keys(PATTERNS) as Kind[];

describe("the ratchet on values outside the design tokens (BP-1197)", () => {
  it("lets no file add an arbitrary text size, a palette colour or a hex literal", () => {
    const grown = Object.entries(actual).flatMap(([path, counts]) =>
      KINDS.filter((kind) => (counts[kind] ?? 0) > (allowance[path]?.[kind] ?? 0)).map(
        (kind) => `${path}: ${kind} ${counts[kind]} (allowed ${allowance[path]?.[kind] ?? 0})`
      )
    );
    expect(
      grown,
      `Use the named text styles (text-body, text-meta, text-caption…), the colour tokens (bg-bg-card, text-on-solid, bg-role-done…) and the swatch palette instead of adding to src/lib/design-ratchet.json. The design system: https://claude.ai/artifact/FPMNS4FxBqr6v9YA3oDu2v\n${grown.join("\n")}\n`
    ).toEqual([]);
  });

  it("lists only what is still there, so the allowance can only shrink", () => {
    const stale = Object.entries(allowance).flatMap(([path, counts]) =>
      KINDS.filter((kind) => (counts[kind] ?? 0) > (actual[path]?.[kind] ?? 0)).map(
        (kind) => `${path}: ${kind} ${actual[path]?.[kind] ?? 0} (listed ${counts[kind]})`
      )
    );
    expect(
      stale,
      `These counts went down. Lower them in src/lib/design-ratchet.json, and remove a file once it has none.\n${stale.join("\n")}\n`
    ).toEqual([]);
  });

  it("is sorted by path", () => {
    const paths = Object.keys(allowance);
    expect(paths).toEqual([...paths].sort());
  });
});

describe("what the ratchet counts", () => {
  it("counts arbitrary text sizes, not other arbitrary values", () => {
    expect(countIn(`<p className="text-[13px] text-[10.5px] md:text-[0.8rem] w-[13px] text-sm" />`)).toEqual({
      arbitrarySize: 3,
    });
  });

  it("counts palette colour utilities with variants and opacity, not tokens", () => {
    expect(
      countIn(
        `<p className="bg-green-500/10 hover:text-purple-500 text-white bg-black/60 border-l-red-400 bg-bg-card text-text-muted bg-primary-solid text-success" />`
      )
    ).toEqual({ paletteColour: 5 });
  });

  it("counts hex colours in strings and arbitrary values, not issue numbers in prose", () => {
    expect(
      countIn(
        `const a = { done: "#22c55e", b: '#fff' }; const c = "text-[#fc6d26]"; const d = "linear-gradient(to right, #000 0%, (#00000080)"; <p>See #823 (#912) and PR #123456</p>`
      )
    ).toEqual({ hexLiteral: 5 });
  });

  it("ignores what sits in a comment", () => {
    expect(
      countIn(`// bg-green-500 text-[11px] "#ffffff"\n/* text-white */\n{/* "#000" */}\n<p className="x" />`)
    ).toEqual({});
  });
});
