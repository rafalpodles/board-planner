import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isPermission } from "./permissions";

const ROOT = join(__dirname, "..", "..");
const PROJECT_ROUTES = join(ROOT, "src/app/api/projects/[projectId]");
const PROJECT_ROUTE_FACTORIES = ["src/lib/task-comment-route.ts", "src/lib/checklist-item-route.ts"];

const METHOD_EXPORT =
  /^export\s+(?:const|let|var|async\s+function\*?|function\*?)\s*(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\b(.*)$/gm;
const NAMED_GUARD = /^ = (?:withProjectPermission|withProjectAccessOrWorker)\((["'])([^"']+)\1/;
const METHOD_BINDING = /(?<!["'.\w$])(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\s*(?:=(?!=)|\()/g;
const UNREADABLE_EXPORT = /^export(?! (?:(?:const|async function|function) [A-Za-z_$]|type |interface |enum |class ))/m;

// Each one guards itself, and the second element is how it does
const GUARDED_BY_HAND: Record<string, RegExp> = {
  "src/app/api/projects/[projectId]/pm/chat/route.ts POST": /await check\(db, user, projectId, "pm\.chat"\)/,
  "src/app/api/projects/[projectId]/tasks/claim/route.ts POST": /^export const POST = withWorker\(/m,
};

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return routeFiles(path);
    return name === "route.ts" ? [path] : [];
  });
}

function methodsOf(file: string) {
  const source = readFileSync(join(ROOT, file), "utf8");
  return [...source.matchAll(METHOD_EXPORT)].map(([, method, rest]) => ({
    key: `${file} ${method}`,
    permission: NAMED_GUARD.exec(rest)?.[2] ?? null,
    source,
  }));
}

const files = [...routeFiles(PROJECT_ROUTES).map((f) => relative(ROOT, f)), ...PROJECT_ROUTE_FACTORIES];
const methods = files.flatMap(methodsOf);

describe("every project route names the permission it needs (BP-1179)", () => {
  it("finds the routes it is checking", () => {
    expect(methods.length).toBeGreaterThan(100);
  });

  it("finds no export it cannot read a method from", () => {
    expect(files.filter((file) => UNREADABLE_EXPORT.test(readFileSync(join(ROOT, file), "utf8")))).toEqual([]);
  });

  it("reads every method a file binds, however the statement is written", () => {
    const missed = files.filter((file) => {
      const source = readFileSync(join(ROOT, file), "utf8");
      return (source.match(METHOD_BINDING) ?? []).length !== methods.filter((m) => m.key.startsWith(`${file} `)).length;
    });
    expect(missed).toEqual([]);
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
