import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import writers from "./task-hold.writers.json";

const SRC = join(__dirname, "..");
const ROOT = join(SRC, "..");

const WRITE =
  /\bTask\s*\.\s*(?:findOneAndUpdate|findByIdAndUpdate|findOneAndReplace|replaceOne|updateOne|updateMany|bulkWrite|deleteOne|deleteMany|findOneAndDelete|findByIdAndDelete)\b|\btask\w*\.(?:save|updateOne|deleteOne)\(|collection\(\s*["'`]tasks["'`]/g;
const CREATE = /\bTask\s*\.\s*(?:create|insertMany|build|insertOne)\(/g;
const OWNER = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+|const\s+)(\w+)/gm;
const SHARED_CHECK = /\bnotHeldAgainst\(|\bjudgeHold\(|\bsamePin\(/;
// judgeHold asks the rules too, for a task that is already on the board
const RULE_CHECK = /\bjudgeHold\(|\bjudgeRules\(|\bjudgeMove\(/;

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

export function writersIn(file: string, source: string, write = WRITE): Writer[] {
  const owners = [...source.matchAll(OWNER)].map((m) => ({ name: m[1], at: m.index }));
  const found = new Map<string, Writer>();
  for (const match of source.matchAll(write)) {
    const index = owners.findLastIndex((o) => o.at <= match.index);
    const key = `${file}#${index < 0 ? "module" : owners[index].name}`;
    const text = index < 0 ? source : source.slice(owners[index].at, owners[index + 1]?.at);
    found.set(key, { key, writes: (found.get(key)?.writes ?? 0) + 1, text });
  }
  return [...found.values()];
}

const every = (write: RegExp) => sources(SRC).flatMap((path) => writersIn(relative(ROOT, path), readFileSync(path, "utf8"), write));
const all = every(WRITE);
const creators = every(CREATE);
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

describe("every writer of a status has decided what a done column's rules are to it (BP-1253)", () => {
  const { judged, exempt } = writers.rules as { judged: string[]; exempt: Record<string, string> };

  it("knows every place a task is created", () => {
    expect(
      counted(creators),
      "A task is created somewhere new, or no longer is. Count it under `creates` in src/lib/task-hold.writers.json, and say under `rules` whether it follows a done column's rules."
    ).toEqual(writers.creates);
  });

  it("knows for every writer and creator whether it is judged or exempt, and why", () => {
    const deciding = new Set([...Object.keys(writers.checks), ...Object.keys(writers.creates), ...judged, ...Object.keys(exempt)]);
    expect(
      [...deciding].filter((key) => judged.includes(key) === key in exempt),
      "A writer that can put a task in a column is judged by that column's rules (judgeHold or judgeRules), or is exempt with the reason, under `rules` in src/lib/task-hold.writers.json."
    ).toEqual([]);
    expect(Object.entries(exempt).filter(([, why]) => !why.trim())).toEqual([]);
  });

  it("says what a writer that is judged in part lets in unjudged", () => {
    const inPart: Record<string, string> = writers.rules.judgedInPart;
    expect(Object.entries(inPart).filter(([key, why]) => !judged.includes(key) || !why.trim())).toEqual([]);
  });

  it("has no writer in either list that is gone", () => {
    const known = new Set([...all, ...creators].map(({ key }) => key));
    expect([...judged, ...Object.keys(exempt)].filter((key) => !known.has(key))).toEqual([]);
  });

  it("finds the rules asked in every writer that says it asks them", () => {
    const texts = new Map([...all, ...creators].map(({ key, text }) => [key, text]));
    expect(judged.filter((key) => !RULE_CHECK.test(texts.get(key) ?? ""))).toEqual([]);
  });

  it("would see a new creator", () => {
    const source = `export async function sneak(db) {\n  await db.Task.create({ status: "done" });\n}\n`;
    expect(counted(writersIn("src/lib/new.ts", source, CREATE))).toEqual({ "src/lib/new.ts#sneak": 1 });
  });
});
