import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { areUnfinished, branchCi, type CountedChecks, countedChecks, type JudgedFor } from "./counted-checks";

const SHA = "a".repeat(40);
const AT = { owner: "o", repo: "r", token: "t" };
const PULL: JudgedFor = { pullRequest: 12, repository: "o/r", branch: "BP-1/worker" };

const job = (name: string, conclusion: string | null, suite = 1) => ({
  name, conclusion, status: conclusion === null ? "in_progress" : "completed", app: { id: 15368, slug: "github-actions" }, check_suite: { id: suite },
});
const other = (name: string, conclusion: string | null) => ({ ...job(name, conclusion, 99), app: { id: 9, slug: "railway" } });
const workflow = (suite: number, over: Record<string, unknown> = {}) => ({
  id: suite * 10, check_suite_id: suite, event: "push", status: "completed", head_branch: "main", head_repository: { full_name: "o/r" }, ...over,
});
const ofThePull = (suite: number, over: Record<string, unknown> = {}) => workflow(suite, { event: "pull_request", head_branch: "BP-1/worker", ...over });
const posted = (...statuses: [string, string][]) => ({ state: "pending", statuses: statuses.map(([context, state]) => ({ context, state })) });

let runs: ReturnType<typeof job>[];
let status: ReturnType<typeof posted>;
let workflows: unknown[];
let pulls: { number: number; head: { sha: string } }[];
let refused: { match: string; status: number; headers?: Record<string, string> } | null;
let asked: string[];

beforeEach(() => {
  [runs, status, workflows, pulls, refused, asked] = [[], posted(), [workflow(1)], [], null, []];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (address: string) => {
      const { pathname, searchParams } = new URL(String(address));
      const path = pathname.replace("/repos/o/r/", "");
      asked.push(path);
      if (refused && path.startsWith(refused.match)) return new Response("no", { status: refused.status, headers: refused.headers });
      const page = Number(searchParams.get("page") ?? 1);
      const paged = <T>(all: T[]) => all.slice((page - 1) * 100, page * 100);
      const body = path.startsWith("branches/")
        ? { commit: { sha: SHA } }
        : path === "actions/runs"
          ? { workflow_runs: searchParams.get("head_sha") === SHA ? paged(workflows) : [] }
          : path === "pulls"
            ? searchParams.get("state") === "open" ? paged(pulls) : []
            : path.endsWith("/status") ? status : { total_count: runs.length, check_runs: runs };
      return new Response(JSON.stringify(body), { status: 200 });
    })
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("which checks of a commit count for a pull request (BP-1274)", () => {
  const counted = async (judged = PULL) => {
    const found = await countedChecks(AT, SHA, { runs, status } as never, judged);
    return found === "forbidden" ? found : found && [...found.runs.map(({ name }) => name), ...(found.status?.statuses ?? []).map(({ context }) => context)];
  };

  it("counts a job whose workflow ran for its branch of its repository", async () => {
    runs = [job("its own", "failure", 1), job("another repository", "failure", 2), job("another branch", "failure", 3), job("no workflow", "failure", 4), job("no repository", "failure", 5)];
    workflows = [
      ofThePull(1, { head_repository: { full_name: "O/R" } }),
      ofThePull(2, { head_repository: { full_name: "someone/r" } }),
      ofThePull(3, { head_branch: "main" }),
      ofThePull(5, { head_repository: null }),
    ];
    expect(await counted()).toEqual(["its own"]);
    expect(asked.filter((path) => path === "actions/runs")).toHaveLength(1);
    expect(asked).not.toContain("pulls");
    expect(await counted({ ...PULL, repository: null })).toEqual([]);
  });

  it("counts other checks while no other open pull request has that commit", async () => {
    runs = [job("its own", "failure"), other("deploy", "failure")];
    status = posted(["coverage", "failure"]);
    workflows = [ofThePull(1)];
    pulls = [...Array.from({ length: 100 }, (_, index) => ({ number: 200 + index, head: { sha: "b".repeat(40) } })), { number: 12, head: { sha: SHA } }];
    expect(await counted()).toEqual(["its own", "deploy", "coverage"]);
    pulls.push({ number: 13, head: { sha: SHA } });
    expect(await counted()).toEqual(["its own"]);
  });

  it("is unfinished while anything that counts is, and not for what does not", async () => {
    const unfinished = async () => areUnfinished((await countedChecks(AT, SHA, { runs, status } as never, PULL)) as CountedChecks);
    workflows = [ofThePull(1), ofThePull(2, { status: "queued", head_repository: { full_name: "someone/r" } })];
    runs = [job("its own", "success"), job("another", null, 2)];
    expect(await unfinished()).toBe(false);
    runs = [job("its own", null)];
    expect(await unfinished()).toBe(true);
    runs = [other("deploy", null)];
    expect(await unfinished()).toBe(true);
    runs = [];
    status = posted(["coverage", "pending"]);
    expect(await unfinished()).toBe(true);
    pulls = [{ number: 13, head: { sha: SHA } }];
    expect(await unfinished()).toBe(false);
    workflows = [ofThePull(1, { status: "queued" })];
    expect(await unfinished()).toBe(true);
    workflows = [ofThePull(1, { status: "waiting" })];
    expect(await unfinished()).toBe(false);
  });

  it.each([["the workflows for its rate limit", "actions/runs", 429], ["the pull requests for now", "pulls", 502], ["the workflows for now", "actions/runs", 500]])("is not known where GitHub refuses %s", async (_, match, code) => {
    runs = [other("deploy", "failure")];
    refused = { match, status: code };
    expect(await counted()).toBeNull();
  });

  it.each([["the workflows", "actions/runs", 403], ["the workflows", "actions/runs", 404], ["the pull requests", "pulls", 403]])("says so where the token may not read %s", async (_, match, code) => {
    runs = [other("deploy", "failure")];
    refused = { match, status: code };
    expect(await counted()).toBe("forbidden");
  });

  it("leaves out what waits for a person's approval, and what another app left open for a day", async () => {
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
    const open = (name: string, hours: number | null, app = other) => ({ ...app(name, null), ...(hours === null ? {} : { started_at: ago(hours) }) });
    runs = [job("test", "failure", 1), { ...job("deploy", null, 2), status: "waiting" }, open("scan", 25), open("slow scan", 23), open("no time", null), open("published", 25, (name) => job(name, null, 1))];
    status = { ...posted(["cla", "pending"], ["coverage", "pending"]), total_count: 2 } as never;
    Object.assign(status.statuses[0], { updated_at: ago(25) });
    Object.assign(status.statuses[1], { updated_at: ago(23) });
    workflows = [ofThePull(1), ofThePull(2, { status: "waiting" })];
    expect(await counted()).toEqual(["test", "slow scan", "no time", "coverage"]);
    expect(await countedChecks(AT, SHA, { runs, status } as never, PULL)).toMatchObject({ workflowsRun: false, status: { total_count: 1 } });

    runs = [{ ...job("test", null, 1), started_at: ago(25) } as never];
    workflows = [ofThePull(1, { status: "in_progress" })];
    expect(await counted()).toEqual(["test", "coverage"]);
  });

  it("is not known where there are more workflows than it reads, and counts no other check where there are more pull requests", async () => {
    runs = [job("its own", "failure"), other("deploy", "failure")];
    pulls = Array.from({ length: 1000 }, (_, index) => ({ number: index + 100, head: { sha: "b".repeat(40) } }));
    workflows = [ofThePull(1)];
    expect(await counted()).toEqual(["its own"]);
    workflows = Array.from({ length: 1000 }, () => ofThePull(1));
    expect(await counted()).toBeNull();
  });
});

describe("what fails on a base branch (BP-1274)", () => {
  const main = async (branch = "main") => (await branchCi(AT, branch))!;

  it("leaves out what was only cancelled", async () => {
    runs = [job("test", "failure"), job("lint", "cancelled"), job("unit", "success")];
    status = posted(["coverage", "failure"]);
    workflows = [workflow(1, { head_branch: "release/1" })];
    expect([...(await main("release/1")).failing]).toEqual(["test", "coverage"]);
    expect(asked).toContain("branches/release%2F1");
  });

  it("goes by the workflows that ran for the branch itself", async () => {
    runs = ["push", "schedule", "workflow_dispatch", "pull_request", "workflow_run", "issue_comment"].map((event, index) => job(event, "failure", index + 1));
    workflows = runs.map(({ name }, index) => workflow(index + 1, { event: name }));
    expect([...(await main()).failing]).toEqual(["push", "schedule", "workflow_dispatch"]);
    workflows = [workflow(1, { head_repository: { full_name: "someone/r" } }), workflow(2, { head_branch: "topic" })];
    expect([...(await main()).failing]).toEqual([]);
  });

  it("leaves out other checks where an open pull request has that commit as its head", async () => {
    runs = [other("deploy", "failure")];
    expect([...(await main()).failing]).toEqual(["deploy"]);
    pulls = [{ number: 12, head: { sha: SHA } }];
    expect([...(await main()).failing]).toEqual([]);
  });

  it.each([
    ["the branch for now", "branches/", 500, {}],
    ["the jobs for now", `commits/${SHA}/check-runs`, 500, {}],
    ["the statuses for now", `commits/${SHA}/status`, 502, {}],
    ["the jobs for its rate limit", `commits/${SHA}/check-runs`, 403, { "retry-after": "60" }],
    ["the workflows", "actions/runs", 403, {}],
  ])("is not known where GitHub refuses %s", async (_, match, code, headers) => {
    runs = [job("test", "failure")];
    refused = { match, status: code, headers };
    expect(await branchCi(AT, "main")).toBeNull();
  });

  it.each([403, 404])("is what it can read where GitHub refuses the rest for good: %s", async (code) => {
    runs = [job("test", "failure")];
    refused = { match: `commits/${SHA}/status`, status: code };
    expect([...(await main()).failing]).toEqual(["test"]);
    refused = { match: "branches/", status: code };
    expect((await main()).failing.size).toBe(0);
    expect((await main()).mayReport("test")).toBe(false);
  });

  it("knows what may still report: what runs, and while a workflow runs what is not there yet", async () => {
    const mayReport = async () => ["lint", "test", "CI passed", "coverage"].filter((await main()).mayReport);
    runs = [job("lint", "success"), job("test", null)];
    status = posted(["coverage", "pending"]);
    workflows = [workflow(1, { status: "in_progress" })];
    expect(await mayReport()).toEqual(["test", "CI passed", "coverage"]);
    runs = [job("lint", "success"), job("test", "success")];
    workflows = [workflow(1)];
    expect(await mayReport()).toEqual(["coverage"]);
  });
});
