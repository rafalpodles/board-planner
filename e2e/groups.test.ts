import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { GROUPS, GROUP_NAMES, WEBKIT_SPECS } from "./groups";
import { planShards } from "./shards";
import TIMES from "./spec-times.json";
import { SMOKES } from "./smoke/smokes";
import { SECOND_PASS_ENV } from "./flaky-reporter";

// Recursive, because `testDir: "./e2e"` is: a spec in a subdirectory is collected by Playwright
// and would be invisible to a flat listing — running in no job at all, which is the one thing
// this file exists to prevent.
const specs = readdirSync(join(__dirname), { recursive: true, encoding: "utf8" }).filter((f) =>
  f.endsWith(".spec.ts")
);
const grouped: string[] = Object.values(GROUPS).flat();
const workflow = readFileSync(join(__dirname, "..", ".github", "workflows", "ci.yml"), "utf8");

const e2eJob = workflow.match(/^  e2e:\n(?:(?: {4}.*)?\n)*/m)?.[0] ?? "";

// ci.yml's matrix expression, which is JavaScript once its two contexts are given
function matrixFor(plan: { result: string; outputs: { e2e?: string } }): { server: string; shard: number; groups: string; specs?: string }[] {
  const expression = e2eJob.match(/include: >-\s*\$\{\{([\s\S]*?)\}\}/)?.[1];
  expect(expression, "the e2e job has no matrix.include expression").toBeDefined();
  return new Function("needs", "fromJSON", `return ${expression}`)({ plan_e2e: plan }, JSON.parse);
}

describe("the e2e jobs", () => {
  const planned = planShards(["board", "project"], TIMES);
  const everyGroup = GROUP_NAMES.map((groups, i) => ({ server: "dev", shard: i + 1, groups }));

  it("are exactly the ones the plan chose", () => {
    expect(matrixFor({ result: "success", outputs: { e2e: JSON.stringify(planned) } })).toEqual(planned);
  });

  it.each([
    ["the plan job failed", { result: "failure", outputs: {} }],
    ["the plan job failed after it answered", { result: "failure", outputs: { e2e: JSON.stringify(planned) } }],
    ["the plan job was cancelled", { result: "cancelled", outputs: {} }],
    ["the plan is missing", { result: "success", outputs: {} }],
    ["the plan is empty", { result: "success", outputs: { e2e: "" } }],
    ["the plan is an empty list", { result: "success", outputs: { e2e: "[]" } }],
  ])("are every group, whole, when %s", (_, plan) => {
    expect(matrixFor(plan)).toEqual(everyGroup);
  });

  it("start whatever became of the plan job", () => {
    expect(e2eJob).toMatch(/^ {4}needs: plan_e2e\n {4}if: \$\{\{ !cancelled\(\) \}\}$/m);
    expect(workflow).toContain("      e2e: ${{ steps.plan.outputs.e2e }}\n");
  });

  it("run their own spec files of the group they are named for, and the whole group without a plan", () => {
    expect(e2eJob).toContain("SPECS: ${{ matrix.specs }}\n");
    expect(e2eJob).toContain("PROJECTS: ${{ matrix.groups }}\n");
    expect(e2eJob).toContain(`if ! E2E_JSON_REPORT="$FIRST_PASS" npx playwright test $(printf -- '--project=%s ' $PROJECTS) $SPECS; then`);
  });

  // upload-artifact refuses a second artifact of the same name, which would cost the traces of
  // every shard but the first to fail, and the route-files job a shard's request log
  it("keep each shard's artifacts apart", () => {
    expect(workflow).toContain("name: playwright-artifacts-${{ matrix.server }}-${{ matrix.shard }}");
    expect(workflow).toContain("name: request-log-${{ matrix.server }}-${{ matrix.shard }}");
    for (const jobs of [planShards(GROUP_NAMES, TIMES), everyGroup]) {
      const every = jobs.map(({ server, shard }) => `${server}-${shard}`);
      expect(new Set(every).size).toBe(every.length);
    }
  });

  // Without them every spec of `people` that needs one skips itself, and the job is green
  it("start the extra servers for the specs of `people`, and for no other job", () => {
    const expression = e2eJob.match(/E2E_ORGANISATIONS_SERVER: \$\{\{(.*)\}\}/)?.[1];
    for (const server of ["PROXIED", "PASSWORDLESS", "ORGANISATIONS"]) {
      expect(e2eJob).toContain(`E2E_${server}_SERVER: \${{${expression}}}\n`);
    }
    const starts = new Function("matrix", "contains", `return ${expression}`);
    for (const job of [...planShards(GROUP_NAMES, TIMES), ...everyGroup]) {
      const has = job.groups.split(" ").includes("people");
      expect(starts(job, (text: string, part: string) => text.includes(part)), job.groups).toBe(has ? "1" : "");
    }
  });

  // BP-1086: without it a test the first pass failed and this one passed is listed as nothing
  it("run the second pass in the same groups, and tell the flake reporter which run it is", () => {
    const secondPass = workflow.split("\n").find((line) => line.includes('$(cat "$AGAIN")')) ?? "";
    expect(secondPass.trim()).toBe(`${SECOND_PASS_ENV}=1 npx playwright test $(printf -- '--project=%s ' $PROJECTS) $(cat "$AGAIN")`);
  });

  it("start the second pass from the first one's production build", () => {
    const [before] = e2eJob.split("E2E_SECOND_PASS=1 npx");
    expect(before.trimEnd().split("\n").at(-1)?.trim()).toBe('export E2E_PREBUILT="$E2E_PROD"');
  });

  it("only run the second pass after a failed first one, and keep the first pass's traces", () => {
    expect(workflow).toContain("cp -R e2e/.artifacts e2e/.artifacts-first-pass");
    expect(workflow).toMatch(/path: \|\n\s+e2e\/\.artifacts\n\s+e2e\/\.artifacts-first-pass/);
    const [upload] = e2eJob.match(/^ {6}- uses: actions\/upload-artifact@v7\n(?: {7,}.*\n)*? {10}name: playwright-artifacts-(?:.*\n(?! {6}- ))*/m) ?? [""];
    expect(upload).toContain("if: ${{ failure() || hashFiles('e2e/.artifacts-first-pass/**') != '' }}\n");
    // It also runs in a job the second pass saved, which a refused upload must not turn red
    expect(upload).toMatch(/^ {8}continue-on-error: true$/m);
    expect(upload).toMatch(/^ {10}overwrite: true$/m);
  });
});

describe("every end-to-end spec belongs to exactly one group", () => {
  it("names no spec that does not exist", () => {
    expect(grouped.filter((f) => !specs.includes(f))).toEqual([]);
  });

  it("leaves no spec out — one left out runs in no CI job at all", () => {
    expect(specs.filter((f) => !grouped.includes(f))).toEqual([]);
  });

  it("puts no spec in two groups, which would run it twice", () => {
    expect(grouped.filter((f, i) => grouped.indexOf(f) !== i)).toEqual([]);
  });
});

describe("the WebKit subset", () => {
  it("names only specs that also run in Chromium, in a group", () => {
    expect(WEBKIT_SPECS.filter((file) => !grouped.includes(file))).toEqual([]);
  });

  it("has a job that installs WebKit and runs the project", () => {
    const job = workflow.match(/^  e2e_webkit:\n(?:(?: {4}.*)?\n)*/m)?.[0] ?? "";
    expect(job).toContain("npx playwright install --with-deps webkit");
    expect(job).toContain('E2E_WEBKIT: "1"');
    expect(job).toContain("npx playwright test --project=webkit");
  });
});

describe("every live smoke runs in a CI job of its own", () => {
  const smokeFiles = readdirSync(join(__dirname, "smoke")).filter((f) => f.endsWith(".smoke.ts"));

  it("names every smoke file in SMOKES, and nothing else", () => {
    expect(Object.values(SMOKES).sort()).toEqual(smokeFiles.sort());
  });

  it("runs the worker smoke on macOS, where it does not skip itself", () => {
    const job = workflow.match(/^  smoke_worker:\n(?:(?: {4}.*)?\n)*/m)?.[0] ?? "";
    expect(job).toMatch(/^ {4}runs-on: macos-/m);
  });

  it("runs each smoke project from ci.yml", () => {
    for (const name of Object.keys(SMOKES)) {
      expect(workflow).toContain(`npx playwright test -c playwright.smoke.config.ts --project=${name}`);
    }
  });
});

describe("the CI passed gate", () => {
  const jobsBlock = workflow.slice(workflow.indexOf("\njobs:\n"));
  const jobIds = [...jobsBlock.matchAll(/^ {2}([A-Za-z0-9_-]+):/gm)].map((m) => m[1]);
  const gate = jobsBlock.match(/^ {2}ci-passed:\n(?:(?: {4}.*)?\n?)*/m)?.[0] ?? "";
  const needed = [...(gate.match(/^ {4}needs:\n((?: {6}- .*\n)*)/m)?.[1] ?? "").matchAll(/- (\S+)/g)].map(
    (m) => m[1]
  );

  it("needs every other job, so a job added later cannot fail unnoticed", () => {
    expect(jobIds).toContain("ci-passed");
    expect(needed.sort()).toEqual(jobIds.filter((id) => id !== "ci-passed" && id !== "main-issue").sort());
  });

  it("runs even when a needed job failed", () => {
    expect(gate).toMatch(/^ {4}if: always\(\)$/m);
  });
});
