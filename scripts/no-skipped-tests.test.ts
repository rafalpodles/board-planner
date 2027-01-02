import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import config from "../vitest.config";
import { NoSkippedTests } from "./no-skipped-tests";

const DATABASE = { MONGODB_INTEGRATION_URI: "mongodb://127.0.0.1:1/x" };

function run(file: string, test: string, { env = {}, args = [], line = "" }: { env?: Record<string, string>; args?: string[]; line?: string } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "no-skipped-")));
  const reporter = JSON.stringify(join(import.meta.dirname, "no-skipped-tests.ts"));
  writeFileSync(
    join(root, "vitest.config.mjs"),
    `import { NoSkippedTests } from ${reporter};\nexport default { test: { globals: true, include: ["*.test.js"], reporters: ["default", new NoSkippedTests()] } };\n`
  );
  writeFileSync(join(root, file), `it("runs", () => {});\n${test}\n`);
  const inherited = { ...process.env };
  for (const name of ["MONGODB_INTEGRATION_URI", "CI", "GITHUB_ACTIONS"]) delete inherited[name];
  try {
    execFileSync("npx", ["vitest", "run", "--root", root, "--config", join(root, "vitest.config.mjs"), ...args, ...(line ? [`${join(root, file)}:${line}`] : [])], {
      cwd: join(import.meta.dirname, ".."),
      env: { ...inherited, ...env },
      stdio: "pipe",
    });
    return { code: 0, said: "" };
  } catch (error) {
    const { status, stderr } = error as { status: number; stderr: Buffer };
    return { code: status, said: String(stderr) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const SKIPS_ITSELF = `describe.skipIf(!process.env.SOME_OTHER_URI)("on a database", () => { it("reads", () => {}); });`;

describe("a test that skips itself", { timeout: 60_000 }, () => {
  it("fails the run under an ordinary name, whatever it waits for", () => {
    const { code, said } = run("things.test.js", SKIPS_ITSELF);
    expect(code).toBe(1);
    expect(said).toContain("things.test.js > on a database > reads");
    expect(run("things.test.js", SKIPS_ITSELF, { env: DATABASE }).code).toBe(1);
  });

  it("fails the run with a database when its name says it needs one: it waits for another variable", () => {
    expect(run("things.integration.test.js", SKIPS_ITSELF, { env: DATABASE }).code).toBe(1);
  });

  it("may, when its name says it needs a database and there is none", () => {
    expect(run("things.integration.test.js", SKIPS_ITSELF)).toEqual({ code: 0, said: "" });
  });

  it("is not meant when somebody runs one test by its name", () => {
    expect(run("things.test.js", SKIPS_ITSELF, { args: ["-t", "runs"] }).code).toBe(0);
  });

  it("is not meant when somebody runs the test on one line", () => {
    expect(run("things.test.js", SKIPS_ITSELF, { line: "1" })).toEqual({ code: 0, said: "" });
  });

  it("is not meant when somebody focuses a test on their own computer, and is in CI", () => {
    const focused = `it.only("is being written", () => {});`;
    expect(run("things.test.js", focused)).toEqual({ code: 0, said: "" });
    const inCI = run("things.test.js", focused, { env: { CI: "true" }, args: ["--allowOnly"] });
    expect(inCI.code).toBe(1);
    expect(inCI.said).toContain("things.test.js > runs");
  });

  it("is looked for in every run of this suite", () => {
    expect(config.test?.reporters).toContainEqual(expect.any(NoSkippedTests));
  });
});
