import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { GROUP_NAMES } from "../e2e/groups";
import { e2eErrors, FINAL_RESULTS, judge as judgeWith, MAY_BE_SKIPPED, plannedE2eJobs, runnerlessJobs, TWIN_SUFFIX } from "./ci-passed";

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
  it("passes when every job passed, or was skipped by a rule of its own, the Intel twins included", () => {
    expect(judge({ app: ok, e2e: ok, smoke_licence: skipped, worker: ok, worker_on_intel: skipped }).passed).toBe(true);
    expect(judge({ app: ok, worker: skipped, worker_on_intel: skipped }).passed).toBe(true);
  });

  it("fails when the e2e jobs, or any other that no rule leaves out, were skipped", () => {
    for (const job of ["e2e", "plan_e2e", "route_groups", "app"]) {
      expect(judge({ worker: ok, [job]: skipped })).toMatchObject({ passed: false, errors: [`${job}: skipped`] });
    }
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

const CHOSEN = [
  { group: "board", server: "production", shard: 1, specs: "e2e/epics.spec.ts" },
  { group: "project", server: "production", shard: 1, specs: "e2e/my-tasks.spec.ts" },
  { group: "project", server: "dev", shard: 2, specs: "e2e/sidebar-fleet.spec.ts" },
];
const planned = { result: "success", outputs: { e2e: JSON.stringify(CHOSEN), worker: "true" } };
interface Chosen {
  group: string;
  shard: number;
  server?: string;
}
const e2eName = ({ group, shard, server = "dev" }: Chosen) => `End to end — ${group} (shard ${shard}, ${server})`;
const passedJobs = (chosen: Chosen[]) =>
  chosen.map((job) => ({ name: e2eName(job), conclusion: "success", runner_name: "GitHub Actions 1", steps: [{}] }));

describe("the e2e jobs the gate asks for", () => {
  it("are the plan's", () => {
    expect(plannedE2eJobs(planned)).toEqual(CHOSEN.map(e2eName));
  });

  it("are every group, whole, when there is no plan", () => {
    const every = GROUP_NAMES.map((group) => e2eName({ group, shard: 1 }));
    const without: Parameters<typeof plannedE2eJobs>[0][] = [
      undefined,
      { result: "failure", outputs: {} },
      { ...planned, result: "failure" },
      { result: "success", outputs: {} },
      { result: "success", outputs: { e2e: "" } },
      { result: "success", outputs: { e2e: "[]" } },
    ];
    for (const plan of without) expect(plannedE2eJobs(plan)).toEqual(every);
  });

  it("must each have ended in success", () => {
    const names = CHOSEN.map(e2eName);
    const [board, ...rest] = passedJobs(CHOSEN);
    expect(e2eErrors(names, [board, ...rest])).toEqual([]);
    for (const conclusion of ["failure", "cancelled", "skipped", "timed_out"]) {
      expect(e2eErrors(names, [{ ...board, conclusion }, ...rest])).toEqual([`${names[0]}: ${conclusion}`]);
    }
    expect(e2eErrors(names, [{ ...board, conclusion: null }, ...rest])).toEqual([`${names[0]}: planned, and never ran`]);
    expect(e2eErrors(names, rest)).toEqual([`${names[0]}: planned, and never ran`]);
  });

  it("carry the name ci.yml gives them", () => {
    const workflow = readFileSync(join(import.meta.dirname, "../.github/workflows/ci.yml"), "utf8");
    const template = workflow.match(/^ {2}e2e:\n(?: {4}#.*\n)* {4}name: (.*)$/m)?.[1] ?? "";
    const rendered = (matrix: Chosen) =>
      template.replace(/\$\{\{(.*?)\}\}/g, (_, expression) => String(new Function("matrix", `return ${expression}`)(matrix)));
    for (const job of [{ group: "project", shard: 2, server: "production" }, { group: "project", shard: 2 }]) {
      expect(plannedE2eJobs({ result: "success", outputs: { e2e: JSON.stringify([job]) } })).toEqual([rendered(job)]);
    }
  });
});

describe("scripts/ci-passed.ts as the job runs it", () => {
  const script = join(import.meta.dirname, "ci-passed.ts");
  const judged = async (needs: string | undefined, ...answers: unknown[][]) => {
    const [jobs] = answers;
    const api = createServer((_, res) => res.end(JSON.stringify({ jobs: answers.length > 1 ? answers.shift() : answers[0] })));
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    const { port } = api.address() as { port: number };
    const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_API_URL: `http://127.0.0.1:${jobs ? port : 1}`, JOB_NAMES: "{}", JOBS_RETRY_AFTER_MS: "1,1" };
    delete env.NEEDS;
    if (needs !== undefined) env.NEEDS = needs;
    try {
      const { stdout } = await promisify(execFile)(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", script], { env });
      return { code: 0, stdout };
    } catch (error) {
      return error as { code: number; stdout: string };
    } finally {
      api.close();
    }
  };

  const run = async (...args: Parameters<typeof judged>) => (await judged(...args)).code;

  it("asks again while a planned job that is over has no conclusion yet, or is not listed", async () => {
    const needs = JSON.stringify({ plan_e2e: planned, e2e: ok });
    const [board, ...rest] = passedJobs(CHOSEN);
    const stale = [{ ...board, conclusion: null }, ...rest];
    expect(await run(needs, stale, rest, [board, ...rest])).toBe(0);
    expect(await run(needs, stale)).toBe(1);
  });

  it("asks for a new plan when it cannot read the plan, which re-running this job would not give", async () => {
    const { code, stdout } = await judged(
      JSON.stringify({ plan_e2e: { result: "success", outputs: { e2e: "[{" } }, e2e: ok }),
      passedJobs(CHOSEN)
    );
    expect(code).toBe(1);
    expect(stdout).toContain("re-run all jobs");
    expect(stdout).not.toContain("re-run this job alone");
  });

  it("exits 0 when the gate passes", async () => {
    expect(await run(JSON.stringify({ app: ok }))).toBe(0);
    expect(await run(JSON.stringify({ app: ok, plan_e2e: planned, e2e: ok }), passedJobs(CHOSEN))).toBe(0);
  });

  it("exits 1 when a job failed", async () => {
    expect(await run(JSON.stringify({ app: ok, worker: failed }))).toBe(1);
  });

  it("exits 1 when the e2e jobs were skipped, or one the plan chose is not among those that ran", async () => {
    expect(await run(JSON.stringify({ plan_e2e: planned, e2e: skipped }), [])).toBe(1);
    expect(await run(JSON.stringify({ plan_e2e: planned, e2e: ok }), passedJobs(CHOSEN.slice(1)))).toBe(1);
  });

  it("exits 1 when a failed plan did not run every group", async () => {
    const noPlan = JSON.stringify({ plan_e2e: { result: "success", outputs: {} }, e2e: ok });
    const every = GROUP_NAMES.map((group) => ({ group, shard: 1 }));
    expect(await run(noPlan, passedJobs(every))).toBe(0);
    expect(await run(noPlan, passedJobs(every.slice(1)))).toBe(1);
  });

  it("exits 1 when it cannot read which e2e jobs ran", async () => {
    expect(await run(JSON.stringify({ plan_e2e: planned, e2e: ok }))).toBe(1);
  });

  it("exits 1 when a twin passed but the jobs API cannot be read", async () => {
    expect(await run(JSON.stringify({ worker: neverStarted, worker_on_intel: ok }))).toBe(1);
  });

  it("exits 1 when NEEDS is missing or not JSON", async () => {
    expect(await run(undefined)).toBe(1);
    expect(await run("not json")).toBe(1);
  });
});

describe("the jobs the gate lets be skipped", () => {
  it("are the ones an `if:` of their own may leave out", () => {
    const workflow = readFileSync(join(import.meta.dirname, "../.github/workflows/ci.yml"), "utf8");
    const jobs = [...workflow.slice(workflow.indexOf("\njobs:\n")).matchAll(/^ {2}([\w-]+):\n((?:(?: {4}.*)?\n)*)/gm)];
    const conditional = jobs
      .filter(([, , body]) => /^ {4}if: /m.test(body) && !/^ {4}if: (always\(\)|\$\{\{ !cancelled\(\) \}\})$/m.test(body))
      .map(([, id]) => id)
      .filter((id) => !id.endsWith(TWIN_SUFFIX));
    expect(conditional.sort()).toEqual([...MAY_BE_SKIPPED].sort());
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
