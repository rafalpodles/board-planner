import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { TITLE } from "./main-issue";

interface Asked {
  method: string;
  path: string;
  body?: unknown;
}

const mine = { number: 7, title: TITLE, user: { login: "github-actions[bot]" } };
const JOBS = [
  { name: "App", conclusion: "success" },
  { name: "End to end — dev 1 (board)", conclusion: "failure" },
  { name: "Licence", conclusion: "skipped" },
  { name: "CI passed", conclusion: "failure" },
  { name: "This one", conclusion: null },
];

/** A newer run on main, of which one job has just ended or not */
const newer = (run_number: number, name: string, conclusion: string | null) => ({ id: 100 + run_number, run_number, conclusion: null, jobs: [{ name, conclusion }] });

/** What run 10 of main wrote to GitHub, when its gate ended as `result` */
async function wrote(result: string, { issues = [], runs = [], fails }: { issues?: object[]; runs?: ReturnType<typeof newer>[]; fails?: (asked: Asked) => boolean } = {}) {
  const writes: Asked[] = [];
  const api = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const asked = { method: request.method ?? "", path: (request.url ?? "").replace("/repos/acme/board", ""), body: text ? JSON.parse(text) : undefined };
    if (asked.method !== "GET") writes.push(asked);
    if (fails?.(asked)) response.statusCode = 403;
    const of = runs.find(({ id }) => asked.path.startsWith(`/actions/runs/${id}/jobs`));
    const answer = asked.path.includes("/jobs") ? { jobs: of?.jobs ?? JOBS } : asked.path.includes("/workflows/") ? { workflow_runs: asked.path.includes("status=completed") ? [] : runs } : asked.method === "GET" ? issues : {};
    response.end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const { port } = api.address() as { port: number };
  try {
    await promisify(execFile)(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(import.meta.dirname, "main-issue.ts")], {
      env: {
        ...process.env,
        RESULT: result,
        GITHUB_API_URL: `http://127.0.0.1:${port}`,
        GITHUB_SERVER_URL: "https://github.test",
        GITHUB_REPOSITORY: "acme/board",
        GITHUB_REPOSITORY_OWNER: "acme",
        GITHUB_TOKEN: "t",
        GITHUB_RUN_ID: "5",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_RUN_NUMBER: "10",
        GITHUB_SHA: "abc",
      },
    });
    return writes;
  } finally {
    api.close();
  }
}

describe("the issue about a red main", () => {
  it("opens with the failed jobs, assigned to the owner", async () => {
    const [issue, ...more] = await wrote("failure");
    expect(more).toEqual([]);
    expect(issue).toMatchObject({ method: "POST", path: "/issues", body: { title: TITLE, assignees: ["acme"] } });
    const { body } = issue.body as { body: string };
    expect(body).toContain("https://github.test/acme/board/actions/runs/5");
    expect(body.split("\n").filter((line) => line.startsWith("- "))).toEqual(["- End to end — dev 1 (board): failure"]);
  });

  it("gets a comment from the next red run, not a second issue", async () => {
    expect(await wrote("failure", { issues: [mine] })).toEqual([expect.objectContaining({ method: "POST", path: "/issues/7/comments" })]);
  });

  it("closes on the first green run, and a green run opens none", async () => {
    expect(await wrote("success", { issues: [mine] })).toEqual([
      expect.objectContaining({ path: "/issues/7/comments" }),
      { method: "PATCH", path: "/issues/7", body: { state: "closed" } },
    ]);
    expect(await wrote("success")).toEqual([]);
  });

  it.each(["cancelled", "skipped", ""])("is left alone when the gate ended as '%s'", async (result) => {
    expect(await wrote(result, { issues: [mine] })).toEqual([]);
    expect(await wrote(result)).toEqual([]);
  });

  it.each(["success", "failure"])("is left alone by an old run that ends in %s once a newer one has passed or failed, though that run goes on", async (result) => {
    for (const ended of ["success", "failure"]) {
      expect(await wrote(result, { issues: [mine], runs: [newer(12, "CI passed", null), newer(11, "CI passed", ended)] })).toEqual([]);
    }
  });

  it.each([
    ["has not got that far", newer(11, "CI passed", null)],
    ["was cancelled", newer(11, "CI passed", "cancelled")],
    ["has a job that failed, its gate not", newer(11, "App", "failure")],
    ["is older", newer(9, "CI passed", "success")],
  ])("is written to when the other run %s", async (_what, other) => {
    expect(await wrote("failure", { issues: [mine], runs: [other] })).toEqual([expect.objectContaining({ path: "/issues/7/comments" })]);
  });

  it("is told from a person's issue or a pull request of the same name", async () => {
    const issues = [{ ...mine, user: { login: "someone" } }, { ...mine, pull_request: {} }, { ...mine, title: "Something else" }, { ...mine, user: null }];
    expect(await wrote("success", { issues })).toEqual([]);
    expect(await wrote("failure", { issues })).toEqual([expect.objectContaining({ path: "/issues" })]);
  });

  it("opens even when the list of jobs cannot be read", async () => {
    const [issue] = await wrote("failure", { fails: ({ path }) => path.includes("/jobs") });
    expect(issue).toMatchObject({ path: "/issues", body: { body: expect.stringContaining("could not be read") } });
  });

  it("fails its job when GitHub does not take it", async () => {
    await expect(wrote("failure", { fails: ({ method }) => method === "POST" })).rejects.toThrow("403");
  });
});
