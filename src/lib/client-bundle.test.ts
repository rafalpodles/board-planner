import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("..", import.meta.url));

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|d)\.tsx?$/.test(entry.name) ? [path] : [];
  });

/** What a file asks the bundler for as it loads: a type-only import is erased. */
function staticImports(file: ts.SourceFile): string[] {
  return file.statements.flatMap((statement) => {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : [];
      const onlyTypes = clause?.isTypeOnly || (!clause?.name && named.length > 0 && named.every((name) => name.isTypeOnly));
      return onlyTypes ? [] : [(statement.moduleSpecifier as ts.StringLiteral).text];
    }
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && !statement.isTypeOnly) {
      return [(statement.moduleSpecifier as ts.StringLiteral).text];
    }
    return [];
  });
}

const isLoader = (callee: ts.Expression) =>
  callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require");

function isCalledAtOnce(fn: ts.Node): boolean {
  let outer = fn;
  while (ts.isParenthesizedExpression(outer.parent)) outer = outer.parent;
  return ts.isCallExpression(outer.parent) && outer.parent.expression === outer;
}

function calledImports(file: ts.SourceFile, when: "ever" | "atLoad"): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (when === "atLoad" && ts.isFunctionLike(node) && !isCalledAtOnce(node)) return;
    if (ts.isCallExpression(node) && isLoader(node.expression) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      found.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const loadedAtOnce = (file: ts.SourceFile) => [...staticImports(file), ...calledImports(file, "atLoad")];

/** Also what it loads later: that module lands in a client chunk of its own. */
const loadedEver = (file: ts.SourceFile) => [...staticImports(file), ...calledImports(file, "ever")];

function resolved(from: string, specifier: string): string | undefined {
  if (!/^(@\/|\.)/.test(specifier)) return undefined;
  const base = specifier.startsWith("@/") ? join(SRC, specifier.slice(2)) : join(dirname(from), specifier);
  return [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")].find(
    (path) => existsSync(path) && statSync(path).isFile()
  );
}

const isClient = (file: ts.SourceFile) => {
  const first = file.statements[0];
  return !!first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === "use client";
};

const parse = (path: string, text: string) => ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);

const isBuiltin = (specifier: string) => specifier.startsWith("node:") || builtinModules.includes(specifier.split("/")[0]);

describe("what the browser is sent", () => {
  const parsed = new Map(sourceFiles(SRC).map((path) => [path, parse(path, readFileSync(path, "utf8"))]));
  const reachedFrom = new Map<string, string | null>([...parsed].filter(([, file]) => isClient(file)).map(([path]) => [path, null]));
  for (const path of reachedFrom.keys()) {
    const file = parsed.get(path);
    if (!file) continue;
    for (const specifier of loadedEver(file)) {
      const next = resolved(path, specifier);
      if (next && !reachedFrom.has(next)) reachedFrom.set(next, path);
    }
  }
  const route = (path: string | null | undefined): string => (path ? `${route(reachedFrom.get(path))} > ${relative(SRC, path)}` : "");

  it("is followed through the modules client components import", () => {
    expect(reachedFrom.has(join(SRC, "lib/repository.ts"))).toBe(true);
  });

  // The bundler swaps `crypto` and its like for a browser copy that evaluates strings, which the
  // content security policy refuses: no type error, no build error, a broken page
  it("loads no Node built-in from any of them", () => {
    const offending = [...reachedFrom.keys()].flatMap((path) =>
      loadedAtOnce(parsed.get(path) ?? parse("", ""))
        .filter(isBuiltin)
        .map((specifier) => `${specifier}:${route(path)}`)
    );
    expect(offending).toEqual([]);
  });

  it.each([
    ['import crypto from "crypto";', ["crypto"]],
    ['const crypto = await import("crypto");', ["crypto"]],
    ['const crypto = require("crypto");', ["crypto"]],
    ['if (ready) { require("node:crypto"); }', ["node:crypto"]],
    ['(async () => { await import("crypto"); })();', ["crypto"]],
    ['const hash = (function () { return require("crypto"); })();', ["crypto"]],
    ['import type { Hash } from "crypto";', []],
    ['const hash = async () => (await import("crypto")).createHash("sha256");', []],
    ['function hash() { return require("crypto"); }', []],
    ['later(() => require("crypto"));', []],
    ['(() => () => require("crypto"))();', []],
  ])("counts what runs as the module loads: %s", (text, expected) => {
    expect(loadedAtOnce(parse("sample.ts", text)).filter(isBuiltin)).toEqual(expected);
  });

  it.each(["lib/github.ts", "lib/safe-fetch.ts"])("does not hold %s, which calls other services with a board's tokens", (file) => {
    const path = join(SRC, file);
    expect(parsed.has(path)).toBe(true);
    expect(reachedFrom.has(path) ? route(path) : null).toBeNull();
  });

  it.each(["undici", "mongoose", "mongodb"])("does not hold %s, not even in a chunk loaded later", (library) => {
    const offending = [...reachedFrom.keys()].flatMap((path) =>
      loadedEver(parsed.get(path) ?? parse("", ""))
        .filter((specifier) => specifier === library || specifier.startsWith(`${library}/`))
        .map(() => route(path))
    );
    expect(offending).toEqual([]);
  });
});
