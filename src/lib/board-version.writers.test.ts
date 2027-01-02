import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import writers from "./board-version.writers.json";

const SRC = join(__dirname, "..");
const ROOT = join(SRC, "..");

const WRITES_A_BOARD =
  /\b(?:Task|Sprint|Project)\s*\.\s*(?:create|insertMany|findOneAndUpdate|findByIdAndUpdate|findOneAndReplace|replaceOne|updateOne|updateMany|bulkWrite|deleteOne|deleteMany|findOneAndDelete|findByIdAndDelete)\b/;
const LOADS_A_BOARD = /\b(?:Task|Sprint|Project)\s*\.\s*find(?:One|ById)?\s*\(/;
const SAVES = /\.save\(/;
const writesABoard = (text: string) => WRITES_A_BOARD.test(text) || (LOADS_A_BOARD.test(text) && SAVES.test(text));
const WRITE_METHOD = /^export (?:const (?:POST|PUT|PATCH|DELETE)\s*=\s*(\w+)|(?:async )?function (?:POST|PUT|PATCH|DELETE)\b)/gm;
const PROJECT_GUARDS = ["withProjectPermission", "withProjectAccessOrWorker", "withTaskPermission"];
const VALUE_IMPORT = /^import (?!type\b)[^;]*? from "([^"]+)"/gm;
const RAISES = /\braiseBoardVersion\(/;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [relative(ROOT, path)] : [];
  });
}

type Source = { file: string; text: string };

const methodGuards = (text: string) => [...text.matchAll(WRITE_METHOD)].map((match) => match[1] ?? "");
const isRoute = (file: string) => /\/route\.ts$/.test(file);
// The project middleware raises for these, and project-route-permissions.test.ts holds each project route to it
const isGuarded = ({ file, text }: Source) => isRoute(file) && methodGuards(text).every((guard) => PROJECT_GUARDS.includes(guard));

const importsOf = ({ file, text }: Source) =>
  [...text.matchAll(VALUE_IMPORT)].map(([, from]) => (from.startsWith("@/") ? `src/${from.slice(2)}` : join(dirname(file), from)) + ".ts");

export function mustDecide(all: Source[]): string[] {
  const writing = all.filter((source) => writesABoard(source.text) && !isGuarded(source)).map(({ file }) => file);
  const callers = all.filter(
    (source) => !isGuarded(source) && importsOf(source).some((file) => writing.includes(file))
  );
  return [...new Set([...writing, ...callers.map(({ file }) => file)])].sort();
}

// A model only mentions a write in its comments, and board-version.ts is the raise itself
const all = sources(SRC).filter((file) => !/^src\/(?:models\/|lib\/board-version\.ts$)/.test(file)).map((file) => ({ file, text: readFileSync(join(ROOT, file), "utf8") }));
const explained: Record<string, string> = { ...writers.raisedElsewhere, ...writers.notRaised };

describe("every write to a board outside the project middleware has decided who raises its version (BP-1248)", () => {
  it("has no writer that is missing from src/lib/board-version.writers.json", () => {
    expect(
      mustDecide(all).filter((file) => !writers.raises.includes(file) && !(file in explained)),
      "These write tasks, sprints or projects outside the project middleware, or import what does. An open board learns of a change from raiseBoardVersion (src/lib/board-version.ts): call it once after the write and list the file under `raises`, or list it under `raisedElsewhere` or `notRaised` with the reason."
    ).toEqual([]);
  });

  it("lists only files that still write, each once and with a reason", () => {
    const writing = mustDecide(all);
    expect(Object.keys(explained).filter((file) => !writing.includes(file))).toEqual([]);
    expect(Object.entries(explained).filter(([, why]) => !why.trim())).toEqual([]);
    expect([...writers.raises, ...Object.keys(writers.raisedElsewhere)].filter((file) => file in writers.notRaised)).toEqual([]);
    expect(writers.raises.filter((file) => file in writers.raisedElsewhere)).toEqual([]);
  });

  it("finds the call in exactly the files that say they make it", () => {
    const calling = all.filter(({ file, text }) => RAISES.test(text) && file !== "src/lib/middleware.ts");
    expect(calling.map(({ file }) => file).sort()).toEqual(writers.raises);
  });

  it("would see a worker's route and a tick that write through a service, and a document loaded and saved", () => {
    const service = { file: "src/lib/asking.ts", text: "export const ask = (db) => db.Task.updateOne({ _id }, { $set: {} });" };
    const route = (guard: string) => ({
      file: "src/app/api/ask/route.ts",
      text: `import { ask } from "@/lib/asking";\nexport const POST = ${guard}(async () => ask());`,
    });
    expect(mustDecide([service, route("withWorker")])).toEqual(["src/app/api/ask/route.ts", "src/lib/asking.ts"]);
    expect(mustDecide([service, route("withProjectPermission")])).toEqual(["src/lib/asking.ts"]);
    const tick = { file: "src/lib/tick.ts", text: 'import { ask } from "./asking";\nexport const tick = () => ask();' };
    expect(mustDecide([service, tick])).toEqual(["src/lib/asking.ts", "src/lib/tick.ts"]);
    const saving = { file: "src/lib/rename.ts", text: "const row = await db.Task.findById(id);\nrow.title = title;\nawait row.save();" };
    expect(mustDecide([saving])).toEqual(["src/lib/rename.ts"]);
  });
});
