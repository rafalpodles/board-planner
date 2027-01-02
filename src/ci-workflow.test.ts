import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const CI = readFileSync(join(__dirname, "..", ".github", "workflows", "ci.yml"), "utf8");
const smokeJob = CI.slice(CI.indexOf("\n  smoke_worker:\n"), CI.indexOf("\n  smoke_licence:\n"));

describe("a push while an earlier run of the same branch is in progress", () => {
  // Most merges to main used to end with a cancelled run (BP-1332)
  it("cancels that run on a branch, and leaves it to finish on main", () => {
    const concurrency = CI.match(/^concurrency:\n((?: {2}.*\n)+)/m)?.[1] ?? "";
    const expression = concurrency.match(/cancel-in-progress: \$\{\{(.*)\}\}/)?.[1];
    const cancels = (ref: string) => new Function("github", `return ${expression}`)({ ref });

    expect(cancels("refs/heads/bp-1/some-branch")).toBe(true);
    expect(cancels("refs/heads/main")).toBe(false);
  });

  it("queues pushes to one branch together, and a run started by hand on main with nothing", () => {
    const expression = CI.match(/^ {2}group: ci-\$\{\{ github\.ref \}\}\$\{\{(.*)\}\}$/m)?.[1];
    const suffix = (github: { event_name: string; ref: string; run_id: number }) =>
      new Function("github", "format", `return ${expression}`)(github, (template: string, value: unknown) =>
        template.replace("{0}", String(value))
      );
    const ref = "refs/heads/main";

    expect(suffix({ event_name: "push", ref, run_id: 1 })).toBe("");
    expect(suffix({ event_name: "workflow_dispatch", ref, run_id: 1 })).toBe("-by-hand-1");
    expect(suffix({ event_name: "workflow_dispatch", ref, run_id: 2 })).toBe("-by-hand-2");
    expect(suffix({ event_name: "workflow_dispatch", ref: "refs/heads/bp-1/x", run_id: 1 })).toBe("");
  });
});

it("no job may hang for GitHub's own six hours, which on main would hold up every later merge", () => {
  const jobs = [...CI.slice(CI.indexOf("\njobs:\n")).matchAll(/^ {2}([\w-]+):\n((?:(?: {4}.*)?\n)*)/gm)];
  expect(jobs.length).toBeGreaterThan(10);
  expect(jobs.filter(([, , body]) => !/^ {4}timeout-minutes: \d+$/m.test(body)).map(([, id]) => id)).toEqual([]);
});

describe("the worker smoke job", () => {
  // In one run under `next dev` the worker's comment, status and release calls answered 404 while claim
  // and runs succeeded; the cause was not established (BP-1050)
  it("runs the app as a production build", () => {
    const smokeStep = smokeJob.slice(smokeJob.indexOf("      - name: Smoke\n"), smokeJob.indexOf("      # The worker creates"));

    expect(smokeStep).toContain('E2E_PROD: "1"');
    expect(smokeStep).toContain("--project=worker");
  });

  // worker.lock is created write-only, so the archiver fails on it and a failed smoke leaves nothing (BP-1049)
  it("makes the artifacts readable before it uploads them, when it failed", () => {
    const smoke = smokeJob.indexOf("      - name: Smoke\n");
    const chmod = smokeJob.indexOf("name: Make the artifacts readable");
    const upload = smokeJob.indexOf("actions/upload-artifact");

    expect(chmod).toBeGreaterThan(smoke);
    expect(chmod).toBeLessThan(upload);
    expect(smokeJob.slice(chmod, upload)).toContain("if: failure()");
    expect(smokeJob.slice(chmod, upload)).toContain("chmod -R u+rX e2e/.artifacts");
    expect(smokeJob.slice(upload)).toContain("if: failure()");
  });
});

describe("the tests that need a real database", () => {
  const root = join(__dirname, "..");
  const job = CI.slice(CI.indexOf("\n  db-integration:\n"), CI.indexOf("\n  worker:\n"));

  it("all run in the job that has one, which finds them by name", { timeout: 60_000 }, () => {
    const script: string = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts["test:integration"];
    const [command, mode, ...filters] = script.split(" ");
    const listed = execFileSync("npx", ["vitest", "list", "--filesOnly", ...filters], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const onDisk = ["src", "e2e", "scripts", "mcp-apps"]
      .flatMap((dir) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" }).map((file) => `${dir}/${file}`))
      .filter((file) => file.includes(".integration.test.") && !file.includes("node_modules/"));

    expect([command, mode]).toEqual(["vitest", "run"]);
    expect(onDisk.length).toBeGreaterThan(4);
    expect(listed.split("\n").filter((line) => line.includes(".test.")).sort()).toEqual(onDisk.sort());
    expect(job).toMatch(/^ {8}run: npm run test:integration$/m);
    expect(job).toMatch(/^ {10}MONGODB_INTEGRATION_URI: mongodb:/m);
  });
});

describe("the issue about a red main", () => {
  const job = CI.slice(CI.indexOf("\n  main-issue:\n"));

  it("is kept by every run on main that was not cancelled, and by no other", () => {
    const expression = job.match(/^ {4}if: \$\{\{(.*)\}\}$/m)?.[1];
    const starts = (ref: string, cancelled = false) => new Function("github", "cancelled", `return ${expression}`)({ ref }, () => cancelled);

    expect([starts("refs/heads/main"), starts("refs/heads/bp-1/x"), starts("refs/tags/main"), starts("refs/heads/main", true)]).toEqual([true, false, false, false]);
    expect(job).toMatch(/^ {4}needs: ci-passed$/m);
    expect(job).toContain("RESULT: ${{ needs.ci-passed.result }}\n");
    expect(job).toMatch(/^ {6}issues: write$/m);
    expect(job).toMatch(/^ {4}concurrency:\n {6}group: main-issue\n {6}cancel-in-progress: false$/m);
  });
});
