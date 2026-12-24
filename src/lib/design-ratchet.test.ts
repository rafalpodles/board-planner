import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import allowed from "./design-ratchet.json";

const SRC = join(__dirname, "..");
const ROOT = join(SRC, "..");

const PALETTE_HUES =
  "slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose";
const COLOUR_UTILITIES =
  "bg|text|border(?:-[trblxyse])?|ring|ring-offset|inset-ring|outline|fill|stroke|from|via|to|divide|placeholder|accent|caret|decoration|shadow|inset-shadow|drop-shadow|text-shadow";
const HEX = "#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\\w-])";

const PATTERNS = {
  arbitrarySize: /(?<![\w-])text-\[(?:\d+\.?\d*|\.\d+)(?:px|rem|em|pt)\]/g,
  largeNamedSize: /(?<![\w-])text-(?:base|lg|[2-9]?xl)(?![\w-])/g,
  paletteColour: new RegExp(
    String.raw`(?<![\w-])(?:${COLOUR_UTILITIES})-(?:(?:${PALETTE_HUES})-\d{2,3}|black|white)(?:\/\d{1,3})?(?![\w-])`,
    "g",
  ),
  hexLiteral: new RegExp(
    String.raw`(?<=["'\`[_]|[,:]\s?|(?:px|em|rem|%|solid|dashed|dotted|\d)\s)${HEX}|(?<=\(\s?)#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6})(?![\w-])`,
    "g",
  ),
} as const;

type StyleKind = keyof typeof PATTERNS;
type ElementKind = "rawButton" | "rawField";
type Kind = StyleKind | ElementKind;
type Counts = Partial<Record<Kind, number>>;
const STYLE_KINDS = Object.keys(PATTERNS) as StyleKind[];
const KINDS: Kind[] = [...STYLE_KINDS, "rawButton", "rawField"];

const SHARED_CONTROLS = "src/components/ui/";
const RAW_ELEMENTS = new Map<string, ElementKind>([
  ["button", "rawButton"],
  ["input", "rawField"],
  ["select", "rawField"],
  ["textarea", "rawField"],
]);

const STRING_KINDS = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
]);
const NOT_A_STYLE = /^(?:href|id|htmlFor|placeholder|aria-[\w-]+)$/;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$|\.d\.ts$/.test(entry)
      ? [path]
      : [];
  });
}

function attributeOf(node: ts.Node, file: ts.SourceFile): string {
  let at: ts.Node = node.parent;
  while (
    ts.isJsxExpression(at) ||
    ts.isConditionalExpression(at) ||
    ts.isBinaryExpression(at) ||
    ts.isParenthesizedExpression(at)
  ) {
    at = at.parent;
  }
  return ts.isJsxAttribute(at) ? at.name.getText(file) : "";
}

function parse(fileName: string, text: string): ts.SourceFile {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(
    fileName,
    text,
    ts.ScriptTarget.Latest,
    true,
    kind,
  );
}

function isHiddenInput(
  node: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  file: ts.SourceFile,
): boolean {
  return node.attributes.properties.some((attribute) => {
    if (
      !ts.isJsxAttribute(attribute) ||
      attribute.name.getText(file) !== "type"
    )
      return false;
    const value = attribute.initializer;
    const literal =
      value && ts.isJsxExpression(value) ? value.expression : value;
    return (
      !!literal && ts.isStringLiteralLike(literal) && literal.text === "hidden"
    );
  });
}

function rawElementsIn(file: ts.SourceFile): ElementKind[] {
  const found: ElementKind[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const kind = RAW_ELEMENTS.get(node.tagName.getText(file));
      if (kind && !isHiddenInput(node, file)) found.push(kind);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function stringsIn(file: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      STRING_KINDS.has(node.kind) &&
      !NOT_A_STYLE.test(attributeOf(node, file))
    ) {
      found.push(node.getText(file));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function countIn(text: string, fileName = "sample.tsx"): Counts {
  const file = parse(fileName, text);
  const strings = stringsIn(file);
  const counts: Counts = {};
  for (const kind of STYLE_KINDS) {
    const n = strings.reduce(
      (sum, s) => sum + (s.match(PATTERNS[kind])?.length ?? 0),
      0,
    );
    if (n > 0) counts[kind] = n;
  }
  if (!fileName.startsWith(SHARED_CONTROLS)) {
    for (const kind of rawElementsIn(file)) {
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
  }
  return counts;
}

const actual: Record<string, Counts> = Object.fromEntries(
  sources(SRC)
    .map((path) => {
      const name = relative(ROOT, path);
      return [name, countIn(readFileSync(path, "utf8"), name)] as const;
    })
    .filter(([, counts]) => Object.keys(counts).length > 0),
);
const allowance = allowed as Record<string, Counts>;

describe("the ratchet on values outside the design tokens and raw controls (BP-1197, BP-1222)", () => {
  it("lets no file add an arbitrary text size, a large named size, a palette colour, a hex literal or a raw control", () => {
    const grown = Object.entries(actual).flatMap(([path, counts]) =>
      KINDS.filter(
        (kind) => (counts[kind] ?? 0) > (allowance[path]?.[kind] ?? 0),
      ).map(
        (kind) =>
          `${path}: ${kind} ${counts[kind]} (allowed ${allowance[path]?.[kind] ?? 0})`,
      ),
    );
    expect(
      grown,
      `Use the theme's tokens instead of adding to src/lib/design-ratchet.json: the named text styles (text-body, text-meta, text-caption…, and text-title-sm…xl or text-metric instead of text-base…text-4xl) and the colour tokens (bg-bg-card, text-on-solid, bg-scrim, bg-role-done…) declared in src/app/globals.css, and a colour from src/lib/palette.ts for anything a project picks. For rawButton use Button or IconButton, and for rawField Input, Select, Textarea, Checkbox, Switch or FilePicker, all in src/components/ui; .claude/skills/bp-task/references/design-system.md says when a raw element is right.\n${grown.join("\n")}\n`,
    ).toEqual([]);
  });

  it("lists only what is still there, so the allowance can only shrink", () => {
    const stale = Object.entries(allowance).flatMap(([path, counts]) =>
      KINDS.filter(
        (kind) => (counts[kind] ?? 0) > (actual[path]?.[kind] ?? 0),
      ).map(
        (kind) =>
          `${path}: ${kind} ${actual[path]?.[kind] ?? 0} (listed ${counts[kind]})`,
      ),
    );
    expect(
      stale,
      `These counts went down. Lower them in src/lib/design-ratchet.json, and remove a file once it has none.\n${stale.join("\n")}\n`,
    ).toEqual([]);
  });

  it("holds only kinds it counts, each with a count above zero", () => {
    const odd = Object.entries(allowance).flatMap(([path, counts]) => {
      const entries = Object.entries(counts);
      return entries.length === 0 ||
        entries.some(([kind, n]) => !KINDS.includes(kind as Kind) || !(n > 0))
        ? [path]
        : [];
    });
    expect(odd).toEqual([]);
  });

  it("is sorted by path", () => {
    const paths = Object.keys(allowance);
    expect(paths).toEqual([...paths].sort());
  });
});

describe("what the ratchet counts", () => {
  it("counts arbitrary text sizes, not other arbitrary values", () => {
    expect(
      countIn(
        `<p className="text-[13px] text-[10.5px] md:text-[0.8rem] text-[.8rem] !text-[9pt] w-[13px] context-[13px] text-sm" />`,
      ),
    ).toEqual({ arbitrarySize: 5 });
  });

  it("counts large named sizes, not the small ones or the title styles", () => {
    expect(
      countIn(
        `<h2 className="text-lg font-semibold @md:text-xl text-2xl text-9xl text-base text-sm text-xs text-title-lg text-xl-x subtext-lg context-xl" />`
      )
    ).toEqual({ largeNamedSize: 5 });
  });

  it("counts palette colour utilities with variants and opacity, not tokens", () => {
    expect(
      countIn(
        `<p className="bg-green-500/10 hover:text-purple-500 text-white bg-black/60 border-l-red-400 border-s-red-400 drop-shadow-black bg-red-500-x bg-bg-card text-text-muted bg-primary-solid text-success" />`,
      ),
    ).toEqual({ paletteColour: 7 });
  });

  it("counts hex colours in strings, styles and arbitrary values", () => {
    expect(
      countIn(
        [
          `const a = { done: "#22c55e", b: '#fff' };`,
          `const c = "text-[#fc6d26] shadow-[0_0_0_1px_#fff]";`,
          "const d = `linear-gradient(to right, #000 0%, (#00000080)`;",
          `const e = { border: "1px solid #e5e7eb", boxShadow: "0 0 0 2px #000000" };`,
        ].join("\n"),
      ),
    ).toEqual({ hexLiteral: 8 });
  });

  it("leaves JSX text, link and id attributes, and issue numbers after a word alone", () => {
    expect(
      countIn(
        `<p title="PR #123456">Fixed in: #123 and BP-5, #456 (#123456)</p>; <a href="#add" id="#fade" placeholder="#123" />; <a href={open ? "#add" : "#fade"} />; toast("see #823 (#912)")`,
      ),
    ).toEqual({});
  });

  it("reads code beside a comment and ignores the comment", () => {
    expect(
      countIn(
        [
          `// bg-green-500 text-[11px] "#ffffff" matches src/*`,
          `useEffect(() => { /* sync */ setX("bg-red-500"); }, []);`,
          `const y = "text-white"; // was "#fff"`,
          `/* text-white */`,
          `<p className="text-[11px]">{/* "#000" */}</p>`,
        ].join("\n"),
      ),
    ).toEqual({ paletteColour: 2, arbitrarySize: 1 });
  });

  it("counts raw buttons and fields, not the shared controls or a hidden input", () => {
    expect(
      countIn(
        [
          `const a = <button type="button">Go</button>;`,
          `const b = <button aria-label="Close" />;`,
          `const c = <><input /><input type="file" /><input type={kind} /><select></select><textarea /></>;`,
          `const d = <><input type="hidden" name="a" /><input type={"hidden"} name="b" /></>;`,
          `const e = <><Button /><IconButton aria-label="Close" /><Input /><Select options={[]} /><Textarea /></>;`,
          `const f = "<button>"; // <button>`,
        ].join("\n"),
      ),
    ).toEqual({ rawButton: 2, rawField: 5 });
  });

  it("leaves raw elements alone where the shared controls are made, and nowhere else", () => {
    const text = `<button className="text-[13px]" />`;
    expect(countIn(text, "src/components/ui/Button.tsx")).toEqual({
      arbitrarySize: 1,
    });
    expect(countIn(text, "src/components/ui-kit/Thing.tsx")).toEqual({
      arbitrarySize: 1,
      rawButton: 1,
    });
  });

  it("reads class strings built in plain TypeScript too", () => {
    expect(
      countIn(
        `export const tone = (on: boolean) => (on ? "bg-red-500" : "text-[12px]");`,
        "x.ts",
      ),
    ).toEqual({
      arbitrarySize: 1,
      paletteColour: 1,
    });
  });
});
