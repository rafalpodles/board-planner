import { describe, expect, it } from "vitest";
import type { FailedOnCommit } from "./api.js";
import type { RunOpts, Runner } from "./exec.js";
import { createGithubCi } from "./github-ci.js";

const PR = "https://github.com/acme/api/pull/12";
const HEAD = "a".repeat(40);
const NOW = { head: HEAD, runs: [7] };

const check = (name: string, over: Partial<FailedOnCommit> = {}): FailedOnCommit => ({ name, url: null, job: null, blocks: true, cancelled: false, onBase: false, ...over });
const at = (minute: number) => `2027-01-02T10:${String(minute).padStart(2, "0")}:00Z`;
const job = (id: number, conclusion: string | null, over: Record<string, unknown> = {}) => ({
  id, run_id: 7, run_attempt: 1, head_sha: HEAD, conclusion, runner_id: 5, steps: [{ name: "Run tests" }], started_at: at(1), completed_at: at(5), ...over,
});

function github(answers: Record<string, unknown>) {
  const asked: string[] = [];
  const options: RunOpts[] = [];
  const runner: Runner = {
    async run(command, args, opts) {
      expect(command).toBe("/bin/gh");
      const line = args.join(" ");
      asked.push(line);
      options.push(opts);
      const found = Object.entries(answers).find(([part]) => line.includes(part));
      const answer = found?.[1];
      const failed = answer === undefined || answer instanceof Error;
      return { code: failed ? 1 : 0, stdout: failed ? "" : typeof answer === "string" ? answer : JSON.stringify(answer), stderr: answer instanceof Error ? answer.message : "", timedOut: false };
    },
  };
  return { ci: createGithubCi(runner, "/bin/gh", "gho_pinned"), asked, options };
}

describe("what GitHub says of a delivered pull request", () => {
  const pull = (over = {}) => ({ "pulls/12": { state: "open", merged: false, head: { sha: HEAD, ref: "BP-1/worker", repo: { full_name: "acme/api" } }, ...over } });
  const workflow = (id: number, status: string, over = {}) => ({ id, status, head_branch: "BP-1/worker", head_repository: { full_name: "acme/api" }, ...over });
  const workflows = (...runs: object[]) => ({ "actions/runs?head_sha": { workflow_runs: runs } });

  it.each<[string, object[], number[], boolean]>([
    ["every workflow is over", [workflow(7, "completed"), workflow(8, "completed")], [7, 8], true],
    ["no workflow ran", [], [], true],
    ["one only waits for a person's approval", [workflow(7, "completed"), workflow(8, "waiting")], [7, 8], true],
    ["one runs", [workflow(7, "completed"), workflow(8, "in_progress")], [7, 8], false],
    ["one waits with no job yet", [workflow(8, "queued")], [8], false],
    ["one runs for another repository", [workflow(7, "completed"), workflow(8, "queued", { head_repository: { full_name: "someone/api" } })], [7], true],
    ["one runs for another branch", [workflow(7, "completed"), workflow(8, "queued", { head_branch: "main" })], [7], true],
    ["one names no repository", [workflow(8, "queued", { head_repository: null })], [], true],
  ])("is over or not, where %s", async (_, runs, own, finished) => {
    expect(await github({ ...pull(), ...workflows(...runs) }).ci.look("/state", PR)).toEqual({ state: "open", head: HEAD, runs: own, finished });
  });

  it("reads every page of the workflows, and does not know where there are more than ten", async () => {
    const page = (size: number) => ({ workflow_runs: Array.from({ length: size }, (_, index) => workflow(index, "completed")) });
    const { ci } = github({ ...pull(), "per_page=100&page=2": { workflow_runs: [workflow(900, "queued")] }, "per_page=100&page=1": page(100) });
    expect(await ci.look("/state", PR)).toMatchObject({ finished: false });
    expect(await github({ ...pull(), "actions/runs?head_sha": page(100) }).ci.look("/state", PR)).toBeNull();
  });

  it.each<[string, Record<string, unknown>]>([
    ["refuses the pull request", { "pulls/12": new Error("no") }],
    ["answers something else", { "pulls/12": "<html>" }],
    ["refuses the workflows", pull()],
    ["limits the account", { "pulls/12": new Error("gh: API rate limit exceeded for user ID 1. (HTTP 403)") }],
  ])("is not known where GitHub %s", async (_, answers) => {
    expect(await github(answers).ci.look("/state", PR)).toBeNull();
  });

  it.each<[string, Record<string, unknown>]>([
    ["the pull request", { "pulls/12": new Error("gh: Not Found (HTTP 404)") }],
    ["with that login", { "pulls/12": new Error("gh: Bad credentials (HTTP 401)") }],
    ["the workflows", { ...pull(), "actions/runs?head_sha": new Error("gh: Resource not accessible by personal access token (HTTP 403)") }],
  ])("says so where the account may not read %s", async (_, answers) => {
    expect(await github(answers).ci.look("/state", PR)).toBe("no access");
  });

  it("asks nothing more of one that is not open, as the pinned account and on the pull request's own host", async () => {
    const { ci, asked, options } = github(pull({ state: "closed", merged: true }));
    expect(await ci.look("/state", PR)).toMatchObject({ state: "merged" });
    expect(asked).toEqual(["api --hostname github.com repos/acme/api/pulls/12"]);
    expect(options[0]).toMatchObject({ cwd: "/state", env: { GH_TOKEN: "gho_pinned" } });
    expect(await github(pull({ state: "closed" })).ci.look("/state", PR)).toMatchObject({ state: "closed" });
  });
});

describe("what is behind the checks that count as the failure", () => {
  const causes = async (jobs: ReturnType<typeof job>[], failed: FailedOnCommit[]) => {
    const { ci, asked } = github({
      "runs/7/jobs": { jobs },
      "runs/8/jobs": { jobs },
      ...Object.fromEntries(jobs.map((each) => [`actions/jobs/${each.id}`, each])),
    });
    const found = await ci.causes("/state", PR, NOW, failed);
    return found && { real: found.real.map(({ name }) => name), cut: found.cut.map(({ name }) => name), runs: found.runs, onBase: found.onBase.map(({ name }) => name), asked };
  };

  it("is the job itself, or a check of another service", async () => {
    expect(await causes([job(2, "failure"), job(3, "success")], [check("test", { job: 2 }), check("coverage")])).toMatchObject({ real: ["test", "coverage"], cut: [], runs: [] });
  });

  it("goes by name where GitHub has no such job, and is not known where it only does not answer", async () => {
    const failed = [check("Jest Tests", { job: 9 }), check("test", { job: 2 })];
    const answered = (message: string) => github({ "actions/jobs/9": new Error(message), "actions/jobs/2": job(2, "failure"), "runs/7/jobs": { jobs: [job(2, "failure")] } }).ci.causes("/state", PR, NOW, failed);
    expect(await answered("gh: Not Found (HTTP 404)")).toMatchObject({ real: failed, cut: [] });
    expect(await answered("gh: Resource not accessible (HTTP 403)")).toMatchObject({ real: failed, cut: [] });
    expect(await answered("gh: Bad Gateway (HTTP 502)")).toBeNull();
  });

  it("is the job before the one that only waits for it", async () => {
    const jobs = [job(2, "failure"), job(3, "failure"), job(4, "failure", { started_at: at(6), completed_at: at(7) })];
    const failed = [check("test", { job: 2, blocks: false }), check("lint", { job: 3, blocks: false, onBase: true }), check("CI passed", { job: 4 })];
    expect(await causes(jobs, failed)).toMatchObject({ real: ["test", "CI passed"], cut: [] });
  });

  it.each([
    ["cancelled", { conclusion: "cancelled" }],
    ["given no machine", { conclusion: "failure", runner_id: 0, steps: [] }],
  ])("is nothing of the change's where a job was %s, nor where the job after it failed for that", async (_, over) => {
    const jobs = [job(2, null, over), job(4, "failure", { started_at: at(6), completed_at: at(7) })];
    const failed = [check("test", { job: 2, blocks: false }), check("CI passed", { job: 4 })];
    expect(await causes(jobs, failed)).toMatchObject({ real: [], cut: ["test"], runs: [{ id: 7, once: true }] });
    expect(await causes(jobs, [check("test", { job: 2 })])).toMatchObject({ real: [], cut: ["test"], runs: [{ id: 7, once: true }] });
  });

  it("knows a workflow that ran again already, and a cancelled check that is no job", async () => {
    expect(await causes([job(2, "cancelled", { run_attempt: 2 })], [check("test", { job: 2 })])).toMatchObject({ runs: [{ id: 7, once: false }] });
    expect(await causes([], [check("deploy", { cancelled: true })])).toMatchObject({ real: [], cut: ["deploy"], runs: [] });
  });

  const gate = (over: Record<string, unknown> = {}) => job(4, "failure", { started_at: at(6), completed_at: at(7), ...over });

  it("is nothing of the change's where the job only waited for ones that fail on the base branch too", async () => {
    const jobs = [job(2, "failure"), job(3, "failure"), gate()];
    const failed = (lintOnBase: boolean) => [check("test", { job: 2, blocks: false, onBase: true }), check("lint", { job: 3, blocks: false, onBase: lintOnBase }), check("CI passed", { job: 4 })];
    expect(await causes(jobs, failed(true))).toMatchObject({ real: [], cut: [], onBase: ["test", "lint"] });
    expect(await causes(jobs, failed(false))).toMatchObject({ real: ["lint", "CI passed"], onBase: [] });
  });

  it("is what was cancelled where the rest before the job fails on the base branch too", async () => {
    const failed = [check("test", { job: 2, blocks: false, onBase: true }), check("slow", { job: 3, blocks: false, cancelled: true }), check("CI passed", { job: 4 })];
    expect(await causes([job(2, "failure"), job(3, "cancelled"), gate()], failed)).toMatchObject({ real: [], cut: ["slow"] });
  });

  it("is a job of its own where it began after a cancelled one while another still ran", async () => {
    const failed = [check("slow", { job: 2, blocks: false, cancelled: true }), check("test", { job: 4 })];
    const beside = (over: Record<string, unknown>) => causes([job(2, "cancelled"), job(3, "success", over), gate()], failed);
    expect(await beside({ completed_at: at(9) })).toMatchObject({ real: ["test"], cut: [] });
    expect(await beside({ started_at: at(8), completed_at: at(9) })).toMatchObject({ real: [], cut: ["slow"] });
    const onBase = [check("lint", { job: 2, blocks: false, onBase: true }), check("test", { job: 4 })];
    expect(await causes([job(2, "failure"), job(3, "success", { completed_at: at(9) }), gate()], onBase)).toMatchObject({ real: ["test"], onBase: [] });
  });

  it("leaves out what fails on the base branch and what nothing requires", async () => {
    expect(await causes([job(2, "failure")], [check("test", { job: 2, onBase: true }), check("docs", { blocks: false })])).toMatchObject({ real: [], cut: [], runs: [], onBase: ["test"], asked: [] });
  });

  it("is not known where GitHub does not answer, or the job is of another commit or of no run that counts", async () => {
    expect(await causes([job(2, "failure", { run_id: 8 })], [check("test", { job: 2 })])).toBeNull();
    expect(await causes([], [check("test", { job: 2 })])).toBeNull();
    expect(await causes([job(2, "failure", { head_sha: "b".repeat(40) })], [check("test", { job: 2 })])).toBeNull();
    const { ci } = github({ "actions/jobs/2": job(2, "failure") });
    expect(await ci.causes("/state", PR, NOW, [check("test", { job: 2 })])).toBeNull();
  });
});

describe("what it asks of GitHub Actions", () => {
  it("runs the failed jobs of a workflow again, and gives the reason where it may not", async () => {
    const ran = github({ "run rerun": "" });
    expect(await ran.ci.rerun("/state", PR, 7)).toBe("");
    expect(ran.asked).toEqual(["run rerun 7 --failed --repo acme/api"]);
    expect(await github({ "run rerun": new Error("Must have admin rights\nmore") }).ci.rerun("/state", PR, 7)).toBe("Must have admin rights");
  });

  it("reads the end of a job's log, on the pull request's own host", async () => {
    const { ci, asked, options } = github({ "jobs/2/logs": "the log" });
    expect(await ci.log("/state", "https://git.example.com/acme/api/pull/12", check("test", { job: 2 }))).toBe("the log");
    expect(asked).toEqual(["api --hostname git.example.com repos/acme/api/actions/jobs/2/logs"]);
    expect(options[0].lastStdoutChars).toBeGreaterThan(0);
    expect(await ci.log("/state", PR, check("coverage"))).toBeNull();
    expect(await github({}).ci.log("/state", PR, check("test", { job: 2 }))).toBeNull();
  });
});
