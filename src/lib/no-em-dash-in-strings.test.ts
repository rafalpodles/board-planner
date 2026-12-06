import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const ROOT = join(__dirname, "..", "..");
const ROOTS = [join(ROOT, "src"), join(ROOT, "worker", "src")];
const EM_DASH = "—";

const TEXT_KINDS = new Set([
  ts.SyntaxKind.StringLiteral,
  ts.SyntaxKind.NoSubstitutionTemplateLiteral,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.TemplateTail,
  ts.SyntaxKind.JsxText,
]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === "node_modules" ? [] : sources(path);
    return /\.(ts|tsx|mts|mjs|js)$/.test(entry) && !/\.(test|spec)\.|\.d\.ts$/.test(entry) ? [path] : [];
  });
}

function emDashesInText(fileName: string, text: string): number[] {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const lines: number[] = [];
  const visit = (node: ts.Node) => {
    if (TEXT_KINDS.has(node.kind) && node.getText(file).includes(EM_DASH)) {
      lines.push(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return lines;
}

describe("text the product shows (BP-1169)", () => {
  it("finds an em dash in a string, a template and JSX text, and not in a comment", () => {
    const sample = [
      `// a comment — left alone`,
      `const a = "one — two";`,
      `const b = \`three — \${a}\`;`,
      `const c = <p>four — five</p>;`,
    ].join("\n");
    expect(emDashesInText("sample.tsx", sample)).toEqual([2, 3, 4]);
  });

  it("has no em dash in any string the app or the worker can show", () => {
    const found = ROOTS.flatMap(sources).flatMap((path) =>
      emDashesInText(path, readFileSync(path, "utf8")).map((line) => `${relative(ROOT, path)}:${line}`)
    );
    expect(found).toEqual([]);
  });
});
