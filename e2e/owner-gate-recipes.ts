import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

export const RECIPES_SPEC = join(__dirname, "project-owner-gate.spec.ts");

/** The keys of an object literal in the spec, read without running it: the spec imports Playwright and the seed */
export function recipeKeys(name: string, source = readFileSync(RECIPES_SPEC, "utf8")): string[] {
  const file = ts.createSourceFile("spec.ts", source, ts.ScriptTarget.Latest);
  const literal = file.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => [...statement.declarationList.declarations])
    .find((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name)?.initializer;
  if (!literal || !ts.isObjectLiteralExpression(literal)) throw new Error(`${name} is not an object literal in the spec`);
  return literal.properties.map((property) => {
    if (ts.isPropertyAssignment(property) && ts.isStringLiteral(property.name)) return property.name.text;
    throw new Error(`${name} has an entry this does not read: ${property.getText(file).slice(0, 80)}`);
  });
}

/** What the list of recipes and the scan disagree on, each line naming its route */
export function recipeProblems(scanned: { key: string; line?: number }[], recipes: string[], list: string): string[] {
  const keys = new Set(scanned.map((route) => route.key));
  return [
    ...scanned
      .filter((route) => !recipes.includes(route.key))
      .map(({ key, line }) => `${key}${line ? ` (line ${line})` : ""} has no recipe: add one to ${list}`),
    ...recipes.filter((key) => !keys.has(key)).map((key) => `${key} is no longer owner-gated: take it out of ${list}`),
  ];
}
