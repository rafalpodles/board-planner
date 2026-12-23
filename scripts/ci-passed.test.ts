import { describe, expect, it } from "vitest";
import { judge } from "./ci-passed";

const ok = { result: "success" };
const skipped = { result: "skipped" };
const cancelled = { result: "cancelled" };
const failed = { result: "failure" };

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
    expect(judge({ worker: failed, worker_on_intel: skipped })).toMatchObject({
      passed: false,
      errors: ["worker: failure"],
    });
  });

  it("takes the twin's pass for an arm64 job that never got a runner, and says so", () => {
    const verdict = judge({ smoke_worker: cancelled, smoke_worker_on_intel: ok });
    expect(verdict.passed).toBe(true);
    expect(verdict.warnings).toEqual([expect.stringContaining("smoke_worker got no macOS arm64 runner")]);
  });

  it("fails when the twin ran and failed", () => {
    expect(judge({ worker: cancelled, worker_on_intel: failed })).toMatchObject({
      passed: false,
      errors: [expect.stringContaining("worker_on_intel on Intel: failure")],
    });
  });

  it("fails with a rerun message when neither pool had a runner", () => {
    expect(judge({ worker: cancelled, worker_on_intel: cancelled })).toMatchObject({
      passed: false,
      errors: [expect.stringContaining("no test failed. Re-run the failed jobs")],
    });
  });

  it("fails when the arm64 job was cancelled and its twin did not run", () => {
    expect(judge({ worker: cancelled, worker_on_intel: skipped }).passed).toBe(false);
  });

  it("fails on a cancelled job that has no twin", () => {
    expect(judge({ app: cancelled })).toMatchObject({ passed: false, errors: ["app: cancelled"] });
  });
});
