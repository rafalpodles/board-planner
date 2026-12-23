import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FINAL_RESULTS, judge as judgeWith, runnerlessJobs, TWIN_SUFFIX } from "./ci-passed";

const ok = { result: "success" };
const skipped = { result: "skipped" };
// What `needs` says of a job GitHub discarded for want of a runner, though the API calls it cancelled
const neverStarted = { result: "abandoned", outputs: {} };
const cancelledWhileQueued = { result: "cancelled", outputs: {} };
const cancelledAfterStart = { result: "cancelled", outputs: { acquired: "true" } };
const failed = { result: "failure", outputs: { acquired: "true" } };

// What the jobs API records for a job GitHub never gave a runner: no runner name, no steps
const NO_RUNNER = new Set(["app", "worker", "worker_on_intel", "smoke_worker", "smoke_worker_on_intel"]);
const judge = (needs: Parameters<typeof judgeWith>[0]) => judgeWith(needs, NO_RUNNER);

describe("the CI passed gate", () => {
  it("passes when every job passed or was skipped, the Intel twins included", () => {
    expect(judge({ app: ok, e2e: skipped, worker: ok, worker_on_intel: skipped }).passed).toBe(true);
  });

  it("fails on any failed job", () => {
    expect(judge({ app: failed, worker: ok, worker_on_intel: skipped })).toMatchObject({
      passed: false,
      errors: ["app: failure"],
    });
  });

  it("fails when the arm64 job ran and failed, whatever its twin did", () => {
    for (const [worker, twin] of [
      [failed, skipped],
      [failed, ok],
      [{ result: "failure", outputs: {} }, ok],
    ]) {
      expect(judge({ worker, worker_on_intel: twin })).toMatchObject({
        passed: false,
        errors: ["worker: failure"],
      });
    }
  });

  it("fails when the arm64 job was cancelled after it started, a timeout, even if its twin passed", () => {
    expect(judge({ smoke_worker: cancelledAfterStart, smoke_worker_on_intel: ok })).toMatchObject({
      passed: false,
      errors: ["smoke_worker: cancelled"],
    });
  });

  it("takes the twin's pass for an arm64 job that never started, and says so", () => {
    const verdict = judge({ smoke_worker: neverStarted, smoke_worker_on_intel: ok });
    expect(verdict.passed).toBe(true);
    expect(verdict.warnings).toEqual([expect.stringContaining("smoke_worker never got a macOS arm64 runner")]);
  });

  it("fails when the twin ran and failed", () => {
    expect(judge({ worker: neverStarted, worker_on_intel: failed })).toMatchObject({
      passed: false,
      errors: [expect.stringContaining("worker_on_intel on Intel: failure")],
    });
  });

  it("fails with a rerun message when neither pool had a runner", () => {
    expect(judge({ worker: neverStarted, worker_on_intel: neverStarted })).toMatchObject({
      passed: false,
      errors: [expect.stringContaining("no test failed. Re-run the failed jobs")],
    });
  });

  it("does not blame capacity for a twin that started and was then cancelled", () => {
    expect(judge({ worker: neverStarted, worker_on_intel: cancelledAfterStart })).toMatchObject({
      passed: false,
      errors: [expect.stringContaining("worker_on_intel on Intel: cancelled")],
    });
  });

  it("takes the twin's pass for an arm64 job reported as cancelled before it started", () => {
    expect(judge({ worker: cancelledWhileQueued, worker_on_intel: ok }).passed).toBe(true);
  });

  it("fails when the arm64 job was cancelled and its twin did not run", () => {
    expect(judge({ worker: cancelledWhileQueued, worker_on_intel: skipped })).toMatchObject({
      passed: false,
      errors: ["worker: cancelled, and the whole run was cancelled"],
    });
  });

  it("fails on a cancelled job that has no twin", () => {
    expect(judge({ app: cancelledWhileQueued })).toMatchObject({ passed: false, errors: ["app: cancelled"] });
  });

  it("fails when the jobs API shows the arm64 job had a runner, though needs looks the same", () => {
    expect(judgeWith({ worker: neverStarted, worker_on_intel: ok }, new Set(["worker_on_intel"]))).toMatchObject({
      passed: false,
      errors: ["worker: abandoned"],
    });
  });

  it("does not blame capacity when the jobs API shows the twin had a runner", () => {
    expect(judgeWith({ worker: neverStarted, worker_on_intel: neverStarted }, new Set(["worker"]))).toMatchObject({
      passed: false,
      errors: [expect.stringContaining("worker_on_intel on Intel: abandoned")],
    });
  });

  it("fails when it is given no job at all", () => {
    expect(judge({}).passed).toBe(false);
  });
});

describe("which jobs the jobs API shows never had a runner", () => {
  const names = { worker: "Worker", smoke_worker: "Smoke", worker_on_intel: "Worker on Intel" };

  it("is a job with no runner name and no steps, found by its name", () => {
    const jobs = [
      { name: "Worker", runner_name: "", steps: [] },
      { name: "Smoke", runner_name: "GitHub Actions 1", steps: [{}] },
      { name: "Worker on Intel", runner_name: null },
    ];
    expect([...runnerlessJobs(names, jobs)].sort()).toEqual(["worker", "worker_on_intel"]);
  });

  it("is not a job that has steps, nor one the API does not list", () => {
    expect(runnerlessJobs(names, [{ name: "Worker", runner_name: "", steps: [{}] }]).size).toBe(0);
  });
});

describe("scripts/ci-passed.ts as the job runs it", () => {
  const script = join(import.meta.dirname, "ci-passed.ts");
  const run = (needs: string | undefined) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_API_URL: "http://127.0.0.1:1", JOB_NAMES: "{}" };
    delete env.NEEDS;
    if (needs !== undefined) env.NEEDS = needs;
    try {
      execFileSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", script], { env, stdio: "pipe" });
      return 0;
    } catch (error) {
      return (error as { status: number }).status;
    }
  };

  it("exits 0 when the gate passes", () => {
    expect(run(JSON.stringify({ app: ok }))).toBe(0);
  });

  it("exits 1 when a job failed", () => {
    expect(run(JSON.stringify({ app: ok, worker: failed }))).toBe(1);
  });

  it("exits 1 when a twin passed but the jobs API cannot be read", () => {
    expect(run(JSON.stringify({ worker: neverStarted, worker_on_intel: ok }))).toBe(1);
  });

  it("exits 1 when NEEDS is missing or not JSON", () => {
    expect(run(undefined)).toBe(1);
    expect(run("not json")).toBe(1);
  });
});

describe("the twins in ci.yml", () => {
  const workflow = readFileSync(join(import.meta.dirname, "../.github/workflows/ci.yml"), "utf8");
  const twins = [...workflow.matchAll(new RegExp(`^  ([a-z_]+)${TWIN_SUFFIX}:\\n((?: {4}.*\\n)*)`, "gm"))];

  it("exist for both macOS jobs", () => {
    expect(twins.map((m) => m[1]).sort()).toEqual(["smoke_worker", "worker"]);
  });

  it("start on the same results the gate treats as never started", () => {
    const finalList = `fromJSON('${JSON.stringify(FINAL_RESULTS).replaceAll(",", ", ")}')`;
    for (const [, primary, body] of twins) {
      expect(body).toContain(`needs: ${primary}\n`);
      expect(body).toContain(
        `if: \${{ !cancelled() && !contains(${finalList}, needs.${primary}.result) && needs.${primary}.outputs.acquired != 'true' }}`
      );
    }
  });

  it("are named in the gate's JOB_NAMES as ci.yml names them, with their arm64 jobs", () => {
    const listed = workflow.match(/^ {10}JOB_NAMES: >-\n((?: {12}.*\n)+)/m)?.[1] ?? "";
    const jobNames = JSON.parse(listed.replace(/\n\s*/g, " ")) as Record<string, string>;
    const expected = twins.flatMap(([, primary]) => [primary, primary + TWIN_SUFFIX]);
    expect(Object.keys(jobNames).sort()).toEqual(expected.sort());
    for (const [job, name] of Object.entries(jobNames)) {
      expect(workflow).toMatch(new RegExp(`^  ${job}:\\n(?: {4}#.*\\n)*    name: ${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n`, "m"));
    }
  });
});
