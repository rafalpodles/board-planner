import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { filesToRunAgain } from "./second-pass";

const ROOT = join(import.meta.dirname, "..");
const workflow = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");

/** The e2e job's own shell step */
const STEP = (workflow.match(/^ {6}- name: Tests\n {8}env:\n {10}PROJECTS: [\s\S]*?^ {8}run: \|\n((?: {10}.*\n)+)/m)?.[1] ?? "")
  .replace(/^ {10}/gm, "")
  .replaceAll("${{ matrix.server }}", "dev")
  .replaceAll("${{ matrix.shard }}", "1");

const scratch: string[] = [];
afterAll(() => scratch.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const CONFIG = `
export default {
  testDir: "./e2e",
  outputDir: "./e2e/.artifacts",
  workers: 1,
  reporter: [["list"], ...(process.env.E2E_JSON_REPORT ? [["json", { outputFile: process.env.E2E_JSON_REPORT }]] : []), ...(process.env.STUB_CRASH ? [["./crash.ts"]] : [])],
  projects: [{ name: "board" }, { name: "people", testMatch: "people.ts" }],
};`;

const PRELUDE = `
import { appendFileSync } from "node:fs";
import { test } from "@playwright/test";
const ran = (name: string) => appendFileSync(process.env.RAN!, (process.env.E2E_SECOND_PASS ? "2:" : "1:") + name + "\\n");
const second = process.env.E2E_SECOND_PASS === "1";
`;

/** Runs the step in a project of its own, with the real runner. No spec opens a browser. */
async function runStep(specs: Record<string, string>, { env = {}, step = STEP }: { env?: Record<string, string>; step?: string } = {}) {
  expect(step, "ci.yml has no such step").not.toBe("");
  const dir = mkdtempSync(join(tmpdir(), "second-pass-"));
  scratch.push(dir);
  mkdirSync(join(dir, "e2e"));
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
  symlinkSync(join(ROOT, "scripts"), join(dir, "scripts"));
  writeFileSync(join(dir, "package.json"), "{}");
  writeFileSync(join(dir, "playwright.config.ts"), CONFIG);
  writeFileSync(join(dir, "crash.ts"), `export default class { onEnd() { return { status: "failed" }; } }`);
  for (const [name, body] of Object.entries(specs)) writeFileSync(join(dir, "e2e", name), PRELUDE + body);

  const ran = join(dir, "ran.txt");
  const { PATH, HOME } = process.env;
  const code = await new Promise<number>((resolve) =>
    execFile(
      "bash",
      ["-e", "-c", step],
      {
        cwd: dir,
        env: {
          PATH,
          HOME,
          RAN: ran,
          PROJECTS: "board people",
          SPECS: Object.keys(specs).map((name) => `e2e/${name}`).join(" "),
          FIRST_PASS: join(dir, "first-pass.json"),
          AGAIN: join(dir, "second-pass.txt"),
          ...env,
        } as unknown as NodeJS.ProcessEnv,
      },
      (error) => resolve(error ? Number(error.code ?? 1) : 0)
    )
  );
  const lines = existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n") : [];
  const of = (pass: string) => lines.filter((line) => line.startsWith(pass)).map((line) => line.slice(2));
  return { code, first: of("1:"), again: of("2:") };
}

const steady = `test("steady", () => ran("steady"));`;
const serial = (third: string) => `
test.describe.configure({ mode: "serial" });
test("one", () => ran("one"));
test("two", () => { ran("two"); ${third} });
test("three", () => ran("three"));
test("four", () => ran("four"));
`;

describe("the e2e job's second pass", { timeout: 60_000 }, () => {
  it("runs the tests that never ran behind a failed one in a serial file, and no file that was fine", async () => {
    const flake = serial("if (!second) throw new Error('flaked');");
    expect(await runStep({ "serial.spec.ts": flake, "steady.spec.ts": steady })).toEqual({
      code: 0,
      first: ["one", "two", "steady"],
      again: ["one", "two", "three", "four"],
    });
  });

  it("is red when one of those tests is broken", async () => {
    const hidden = serial("if (!second) throw new Error('flaked');").replace('ran("four")', '{ throw new Error("broken"); }');
    expect((await runStep({ "serial.spec.ts": hidden })).code).not.toBe(0);
  });

  it("runs every test behind a beforeAll that failed", async () => {
    const setUp = `
test.describe.configure({ mode: "serial" });
test.beforeAll(() => { if (!second) throw new Error("flaked"); });
test("one", () => ran("one"));
test("two", () => ran("two"));
`;
    expect(await runStep({ "set-up.spec.ts": setUp })).toEqual({ code: 0, first: [], again: ["one", "two"] });
  });

  it("runs the spec file again, not the helper that declares its tests", async () => {
    const helper = `
export const declare = (name: string, flakes: boolean) => {
  test(name, () => { ran(name); if (flakes && !second) throw new Error("flaked"); });
  test.describe("nested", () => test(name + " nested", () => ran(name + " nested")));
};`;
    const spec = (name: string, flakes: boolean) => `import { declare } from "./helper"; declare("${name}", ${flakes});`;
    const specs = { "helper.ts": helper, "flaky.spec.ts": spec("flaky", true), "steady.spec.ts": spec("steady", false) };
    const { code, again } = await runStep(specs, { env: { SPECS: "e2e/flaky.spec.ts e2e/steady.spec.ts" } });
    expect({ code, again }).toEqual({ code: 0, again: ["flaky", "flaky nested"] });
  });

  it("leaves a file alone for a test that skips itself", async () => {
    const skips = `test.skip("never", () => ran("never")); test("at run time", () => { test.skip(true, "why"); });`;
    const fails = `test("flaky", () => { ran("flaky"); if (!second) throw new Error("flaked"); });`;
    const { code, again } = await runStep({ "skips.spec.ts": skips, "fails.spec.ts": fails, "steady.spec.ts": steady });
    expect({ code, again }).toEqual({ code: 0, again: ["flaky"] });
  });

  it("does not happen after a green first pass", async () => {
    expect(await runStep({ "steady.spec.ts": steady })).toEqual({ code: 0, first: ["steady"], again: [] });
  });

  const fails = { "fails.spec.ts": `test("flaky", () => { ran("flaky"); if (!second) throw new Error("flaked"); });`, "steady.spec.ts": steady };
  const spoiled = (how: string) => STEP.replace("node --disable-warning", `${how}\nnode --disable-warning`);

  it.each([
    ["missing", 'rm "$FIRST_PASS"'],
    ["cut short", `printf '{"config":' > "$FIRST_PASS"`],
    ["of another shape", `printf '{}' > "$FIRST_PASS"`],
    ["about an error outside any test", `printf '{"config":{"rootDir":"/"},"suites":[],"errors":[{}]}' > "$FIRST_PASS"`],
  ])("runs the whole shard again when the report is %s", async (_, how) => {
    expect((await runStep(fails, { step: spoiled(how) })).again).toEqual(["flaky", "steady"]);
  });

  it("stays red when the run failed for a reason no test carries", async () => {
    expect(await runStep({ "steady.spec.ts": steady }, { env: { STUB_CRASH: "1" } })).toMatchObject({ code: 1, again: [] });
  });
});

describe("the files a report asks to run again", () => {
  type Test = { status: string; expectedStatus: string; results: { status: string }[] };
  const passed: Test = { status: "expected", expectedStatus: "passed", results: [{ status: "passed" }] };
  const again = (file: string, test: Test, { nested = false } = {}) => {
    const specs = [{ tests: [passed] }, { tests: [test] }];
    const suite = nested ? { file, specs: [], suites: [{ file, specs }] } : { file, specs };
    return filesToRunAgain({ config: { rootDir: "/repo/e2e" }, suites: [suite], errors: [] }, "/repo");
  };

  it.each<[string, Test, boolean]>([
    ["failed", { status: "unexpected", expectedStatus: "passed", results: [{ status: "failed" }] }, true],
    ["never started", { status: "skipped", expectedStatus: "passed", results: [] }, true],
    ["was interrupted", { status: "skipped", expectedStatus: "passed", results: [{ status: "interrupted" }] }, true],
    ["was left out by the runner", { status: "skipped", expectedStatus: "passed", results: [{ status: "skipped" }] }, true],
    ["skips itself", { status: "skipped", expectedStatus: "skipped", results: [{ status: "skipped" }] }, false],
    ["passed on retry", { status: "flaky", expectedStatus: "passed", results: [{ status: "failed" }, { status: "passed" }] }, false],
  ])("a test that %s", (_, test, runs) => {
    const files = runs ? ["e2e/a.spec.ts"] : [];
    expect(again("a.spec.ts", test)).toEqual(files);
    expect(again("a.spec.ts", test, { nested: true })).toEqual(files);
  });
});

it("the suite's own config writes the report the second pass reads", () => {
  expect(readFileSync(join(ROOT, "playwright.config.ts"), "utf8")).toContain(
    '["json", { outputFile: process.env.E2E_JSON_REPORT }]'
  );
});
