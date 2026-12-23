import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { judge } from "./ci-passed";

const ok = { result: "success" };
const skipped = { result: "skipped" };
const neverStarted = { result: "cancelled", outputs: {} };
const cancelledAfterStart = { result: "cancelled", outputs: { acquired: "true" } };
const failed = { result: "failure", outputs: { acquired: "true" } };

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
    expect(verdict.warnings).toEqual([expect.stringContaining("smoke_worker was cancelled before it started")]);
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

  it("fails when the arm64 job was cancelled and its twin did not run", () => {
    expect(judge({ worker: neverStarted, worker_on_intel: skipped })).toMatchObject({
      passed: false,
      errors: ["worker: cancelled with the whole run"],
    });
  });

  it("fails on a cancelled job that has no twin", () => {
    expect(judge({ app: neverStarted })).toMatchObject({ passed: false, errors: ["app: cancelled"] });
  });

  it("fails when it is given no job at all", () => {
    expect(judge({}).passed).toBe(false);
  });
});

describe("scripts/ci-passed.ts as the job runs it", () => {
  const script = join(import.meta.dirname, "ci-passed.ts");
  const run = (needs: string | undefined) => {
    const env = { ...process.env };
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

  it("exits 1 when NEEDS is missing or not JSON", () => {
    expect(run(undefined)).toBe(1);
    expect(run("not json")).toBe(1);
  });
});
