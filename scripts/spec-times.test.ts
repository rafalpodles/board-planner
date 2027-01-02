import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(import.meta.dirname, "spec-times.ts");
const T0 = 1_800_000_000_000;
const line = (spec: string, start: number, end: number) =>
  JSON.stringify({ start: T0 + start * 1000, end: T0 + end * 1000, group: "board", spec });

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "spec-times-"));
  file = join(dir, "spec-times.json");
  writeFileSync(file, "{}");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function log(job: string, name: string, lines: string[]) {
  mkdirSync(join(dir, "logs", job), { recursive: true });
  writeFileSync(join(dir, "logs", job, name), `${lines.join("\n")}\n`);
}

function measure() {
  mkdirSync(join(dir, "logs"), { recursive: true });
  const { status } = spawnSync(
    process.execPath,
    ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", SCRIPT, join(dir, "logs")],
    { env: { ...process.env, SPEC_TIMES_FILE: file }, encoding: "utf8" }
  );
  return { status, times: JSON.parse(readFileSync(file, "utf8")) as Record<string, number> };
}

describe("scripts/spec-times.ts", () => {
  it("adds up each spec's tests over every job, hooks between them included", () => {
    log("request-log-board-1", "tests-1-1.ndjson", [
      line("epics.spec.ts", 0, 10),
      line("epics.spec.ts", 12, 20),
      line("labels.spec.ts", 21, 30),
      JSON.stringify({ runEnd: T0 + 35_000 }),
    ]);
    log("request-log-board-2", "tests-2-1.ndjson", [line("not-found.spec.ts", 5, 9), JSON.stringify({ runEnd: T0 + 9_000 })]);
    expect(measure()).toEqual({
      status: 0,
      times: { "epics.spec.ts": 21, "labels.spec.ts": 14, "not-found.spec.ts": 4 },
    });
  });

  it("leaves a second pass out, which would count its specs twice", () => {
    log("request-log-board-1", "tests-9-1.ndjson", [line("epics.spec.ts", 0, 10), JSON.stringify({ runEnd: T0 + 10_000 })]);
    log("request-log-board-1", "tests-1-2.ndjson", [line("epics.spec.ts", 100, 150), JSON.stringify({ runEnd: T0 + 150_000 })]);
    expect(measure().times).toEqual({ "epics.spec.ts": 10 });
  });

  it("keeps the time of a spec the run left out, and drops one that is in no group", () => {
    writeFileSync(file, JSON.stringify({ "labels.spec.ts": 7, "gone.spec.ts": 9 }));
    log("request-log-board-1", "tests-1-1.ndjson", [line("epics.spec.ts", 0, 10), JSON.stringify({ runEnd: T0 + 10_000 })]);
    expect(measure().times).toEqual({ "epics.spec.ts": 10, "labels.spec.ts": 7 });
  });

  it("refuses a directory with no test times and keeps the file", () => {
    writeFileSync(file, JSON.stringify({ "labels.spec.ts": 7 }));
    expect(measure()).toEqual({ status: 1, times: { "labels.spec.ts": 7 } });
  });
});
