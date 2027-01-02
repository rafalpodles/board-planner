import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { isPermission, TASK_ACTION_PERMISSIONS } from "./permissions";

const ROOT = join(__dirname, "..", "..");
const PROJECT_ROUTES = join(ROOT, "src/app/api/projects/[projectId]");
const PROJECT_ROUTE_FACTORIES = ["src/lib/task-comment-route.ts", "src/lib/checklist-item-route.ts"];

const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const GUARDS = new Set(["withProjectPermission", "withProjectAccessOrWorker", "withTaskPermission"]);
const MIDDLEWARE = new Set(["@/lib/middleware", "./middleware"]);

// Each one guards itself, and the second element is how it does
const GUARDED_BY_HAND: Record<string, RegExp> = {
  "src/app/api/projects/[projectId]/github/webhook/route.ts POST": /await secretThatSigned\(db, projectId, signature, read\.value\);\n\s*if \(!sealed\) return refused\(\);/,
  "src/app/api/projects/[projectId]/pm/chat/route.ts POST": /await check\(db, user, projectId, "pm\.chat"\)/,
  "src/app/api/projects/[projectId]/tasks/claim/route.ts POST": /^export const POST = withWorker\(/m,
  "src/app/api/projects/[projectId]/tasks/[taskId]/pictures/[fileId]/route.ts GET":
    /^export const GET = withWorker\([\s\S]*"execution\.runId": runId[\s\S]*await check\(db, owner, projectId, "project\.read"\)/m,
};

type Method = { key: string; permission: string | null; source: string; body: string };

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return routeFiles(path);
    return /^route\.(?:ts|tsx|js|mjs)$/.test(name) ? [path] : [];
  });
}

function isExported(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

function guardsImportedBy(tree: ts.SourceFile): Set<string> {
  const imported = new Set<string>();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!MIDDLEWARE.has(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (!element.propertyName && GUARDS.has(element.name.text)) imported.add(element.name.text);
    }
  }
  return imported;
}

function permissionNamedBy(initializer: ts.Expression | undefined, guards: Set<string>): string | null {
  if (!initializer || !ts.isCallExpression(initializer)) return null;
  const callee = initializer.expression;
  const [first] = initializer.arguments;
  if (!ts.isIdentifier(callee) || !guards.has(callee.text)) return null;
  if (!first || !ts.isStringLiteral(first)) return null;
  if (callee.text !== "withTaskPermission") return first.text;
  return Object.hasOwn(TASK_ACTION_PERMISSIONS, first.text)
    ? TASK_ACTION_PERMISSIONS[first.text as keyof typeof TASK_ACTION_PERMISSIONS]
    : `an action withTaskPermission does not know: ${first.text}`;
}

function localDeclarations(tree: ts.SourceFile): Map<string, string> {
  const found = new Map<string, string>();
  for (const statement of tree.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name) found.set(statement.name.text, statement.getText(tree));
    if (ts.isVariableStatement(statement)) {
      for (const d of statement.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer) found.set(d.name.text, d.initializer.getText(tree));
      }
    }
  }
  return found;
}

function withLocalCallees(text: string, locals: Map<string, string>): string {
  const seen = new Set<string>();
  let body = text;
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, declared] of locals) {
      if (!seen.has(name) && new RegExp(`(?<![\\w$.])${name}(?![\\w$])`).test(body)) {
        seen.add(name);
        body += `\n${declared}`;
        grew = true;
      }
    }
  }
  return body;
}

function read(file: string): { methods: Method[]; unreadable: string[] } {
  const source = readFileSync(join(ROOT, file), "utf8");
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const methods: Method[] = [];
  const unreadable: string[] = [];
  const guards = guardsImportedBy(tree);
  const locals = localDeclarations(tree);
  const method = (name: string, permission: string | null, body: string) =>
    methods.push({ key: `${file} ${name}`, permission, source, body: withLocalCallees(body, locals) });

  for (const statement of tree.statements) {
    if (ts.isExportDeclaration(statement) || ts.isExportAssignment(statement)) {
      unreadable.push(`${file}: ${statement.getText(tree).slice(0, 60)}`);
    } else if (ts.isVariableStatement(statement) && isExported(statement)) {
      if (!(statement.declarationList.flags & ts.NodeFlags.Const)) {
        unreadable.push(`${file}: an exported let or var, which can be reassigned`);
        continue;
      }
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) {
          unreadable.push(`${file}: ${declaration.name.getText(tree)}`);
        } else if (HTTP_METHODS.has(declaration.name.text)) {
          method(declaration.name.text, permissionNamedBy(declaration.initializer, guards), declaration.initializer?.getText(tree) ?? "");
        }
      }
    } else if (ts.isFunctionDeclaration(statement) && isExported(statement) && statement.name) {
      if (HTTP_METHODS.has(statement.name.text)) method(statement.name.text, null, statement.getText(tree));
    }
  }
  return { methods, unreadable };
}

const files = [...routeFiles(PROJECT_ROUTES).map((f) => relative(ROOT, f)), ...PROJECT_ROUTE_FACTORIES];
const scanned = files.map(read);
const methods = scanned.flatMap((s) => s.methods);

describe("every project route names the permission it needs (BP-1179)", () => {
  it("finds the routes it is checking", () => {
    expect(methods.length).toBeGreaterThan(100);
  });

  it("finds no export it cannot read a method from", () => {
    expect(scanned.flatMap((s) => s.unreadable)).toEqual([]);
  });

  it("wraps each method in a guard naming a catalogue permission, or is on the short list that guards itself", () => {
    const unnamed = methods.filter((m) => m.permission === null && !(m.key in GUARDED_BY_HAND)).map((m) => m.key);
    const unknown = methods.filter((m) => m.permission !== null && !isPermission(m.permission)).map((m) => `${m.key}: ${m.permission}`);

    expect(unnamed).toEqual([]);
    expect(unknown).toEqual([]);
  });

  it("still finds each self-guarding route guarding itself the way the list says", () => {
    for (const [key, guard] of Object.entries(GUARDED_BY_HAND)) {
      const method = methods.find((m) => m.key === key);
      expect(method, key).toBeDefined();
      expect(method!.permission, key).toBeNull();
      expect(method!.source, key).toMatch(guard);
    }
  });
});

const SPENDS_THE_AI_ALLOWANCE = /\b(?:writeSummary|writeReleaseNotes|findDuplicates|generateTask|gatewayAssist|gatewayChat|gatewayWrite|openGate|runPmTurn|runPmTrigger|runTriage|drainTriage)\(/;
const MAY_SPEND = new Set(["ai.use", "pm.chat", "pm.manage"]);

describe("a project route that spends the organisation's AI allowance asks for a permission that includes it (BP-1180)", () => {
  const spenders = methods.filter((m) => SPENDS_THE_AI_ALLOWANCE.test(m.body));

  it("finds the routes that spend it", () => {
    expect(spenders.map((m) => m.key)).toEqual(
      expect.arrayContaining([
        "src/app/api/projects/[projectId]/summaries/route.ts POST",
        "src/app/api/projects/[projectId]/release-notes/route.ts POST",
        "src/app/api/projects/[projectId]/duplicates/route.ts POST",
        "src/app/api/projects/[projectId]/ai/generate-task/route.ts POST",
        "src/app/api/projects/[projectId]/pm/chat/route.ts POST",
        "src/app/api/projects/[projectId]/pm/review/route.ts POST",
      ])
    );
  });

  it("never lets project.read alone spend it", () => {
    const tooWeak = spenders
      .filter((m) => !(m.permission === null ? m.key in GUARDED_BY_HAND : MAY_SPEND.has(m.permission)))
      .map((m) => `${m.key}: ${m.permission}`);
    expect(tooWeak).toEqual([]);
  });
});
