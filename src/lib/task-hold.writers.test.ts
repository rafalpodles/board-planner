import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import writers from "./task-hold.writers.json";

const SRC = join(__dirname, "..");
const ROOT = join(SRC, "..");

const WRITE =
  /\bTask\s*\.\s*(?:findOneAndUpdate|findByIdAndUpdate|findOneAndReplace|replaceOne|updateOne|updateMany|bulkWrite|deleteOne|deleteMany|findOneAndDelete|findByIdAndDelete)\b|\btask\w*\.(?:save|updateOne|deleteOne)\(|collection\(\s*["'`]tasks["'`]/g;
const OWNER = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+|const\s+)(\w+)/gm;
const SHARED_CHECK = /\bnotHeldAgainst\(|\bjudgeHold\(|\bsamePin\(/;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry) ? [path] : [];
  });
}

interface Writer {
  key: string;
  writes: number;
  text: string;
}

export function writersIn(file: string, source: string): Writer[] {
  const owners = [...source.matchAll(OWNER)].map((m) => ({ name: m[1], at: m.index }));
  const found = new Map<string, Writer>();
  for (const match of source.matchAll(WRITE)) {
    const index = owners.findLastIndex((o) => o.at <= match.index);
    const key = `${file}#${index < 0 ? "module" : owners[index].name}`;
    const text = index < 0 ? source : source.slice(owners[index].at, owners[index + 1]?.at);
    found.set(key, { key, writes: (found.get(key)?.writes ?? 0) + 1, text });
  }
  return [...found.values()];
}

const all = sources(SRC).flatMap((path) => writersIn(relative(ROOT, path), readFileSync(path, "utf8")));
const counted = (list: Writer[]) => Object.fromEntries(list.map((w) => [w.key, w.writes]).sort());
const ignores = writers.ignores as Record<string, { writes: number; why: string }>;

describe("every writer of a task has decided what an agent session's hold is to it", () => {
  it("knows every write, by function and count", () => {
    expect(
      counted(all),
      "A write to a task was added, moved or removed. One that can change a task's status, assignee or agent, archive it or delete it must go through the shared check (src/lib/task-hold.ts) and be counted under `checks` in src/lib/task-hold.writers.json; any other goes under `ignores` with the reason."
    ).toEqual(
      Object.fromEntries(
        [...Object.entries(writers.checks), ...Object.entries(ignores).map(([key, { writes }]) => [key, writes] as const)].sort()
      )
    );
  });

  it("finds the shared check in every writer that says it has it", () => {
    expect(all.filter((w) => w.key in writers.checks && !SHARED_CHECK.test(w.text)).map((w) => w.key)).toEqual([]);
  });

  it("has a reason for every writer that ignores it", () => {
    expect(Object.entries(ignores).filter(([, { why }]) => !why.trim())).toEqual([]);
    expect(Object.keys(ignores).filter((key) => key in writers.checks)).toEqual([]);
  });

  it("would see a new writer that skips the check", () => {
    const source = `export async function sneak(db) {\n  await db.Task.updateOne({ _id }, { $set: { status } });\n}\n`;
    expect(counted(writersIn("src/lib/new.ts", source))).toEqual({ "src/lib/new.ts#sneak": 1 });
    expect(SHARED_CHECK.test(source)).toBe(false);
  });
});
