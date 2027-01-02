import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { GROUP_NAMES, type GroupName } from "../e2e/groups";
import { planShards } from "../e2e/shards";
import TIMES from "../e2e/spec-times.json";

const jobsOf = (groups: GroupName[]) => `e2e=${JSON.stringify(planShards(groups, TIMES))}`;
const ALL = jobsOf(GROUP_NAMES);

const scratch: string[] = [];
const scratchDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
afterAll(() => scratch.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const isolatedGitEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) delete env[name];
  return env;
};

function repoWithBranchChanging(files: string[], { withOriginMain = true } = {}): string {
  const repo = scratchDir("plan-e2e-repo-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: repo,
      env: isolatedGitEnv(),
    });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git("add", ".");
  git("commit", "-q", "-m", "base");
  if (withOriginMain) git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const file of files) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), "changed\n");
  }
  git("add", ".");
  git("commit", "-q", "--allow-empty", "-m", "change");
  return repo;
}

function plan(repo: string, env: Record<string, string> = {}): string {
  const output = join(scratchDir("plan-e2e-out-"), "output");
  execFileSync(
    process.execPath,
    ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(import.meta.dirname, "plan-e2e-groups.ts")],
    {
      cwd: repo,
      stdio: "pipe",
      env: { ...isolatedGitEnv(), GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "some-branch", ...env, GITHUB_OUTPUT: output },
    }
  );
  return readFileSync(output, "utf8");
}

describe("scripts/plan-e2e-groups.ts", () => {
  const uiOnly = ["src/components/ui/Button.tsx", "src/app/globals.css"];

  it("skips the macOS worker jobs on a branch that changes only UI files", () => {
    expect(plan(repoWithBranchChanging(uiOnly))).toMatch(/^e2e=.*\nworker=false\n$/);
  });

  it("runs them on a branch that changes anything else too", () => {
    expect(plan(repoWithBranchChanging([...uiOnly, "src/lib/auth.ts"]))).toMatch(/\nworker=true\n$/);
  });

  it("runs every group and them on a push to main, even when only UI changed", () => {
    expect(plan(repoWithBranchChanging(uiOnly), { GITHUB_REF_NAME: "main" })).toBe(`${ALL}\nworker=true\n`);
  });

  it("runs every group and them on workflow_dispatch, even when only UI changed", () => {
    expect(plan(repoWithBranchChanging(uiOnly), { GITHUB_EVENT_NAME: "workflow_dispatch" })).toBe(
      `${ALL}\nworker=true\n`
    );
  });

  it("gives jobs only to the groups the change can affect", () => {
    expect(plan(repoWithBranchChanging(["src/components/kanban/Board.tsx"]))).toBe(
      `${jobsOf(["board", "a11y"])}\nworker=false\n`
    );
  });

  it("runs every group and them when the diff names no file", () => {
    expect(plan(repoWithBranchChanging([]))).toBe(`${ALL}\nworker=true\n`);
  });

  it("runs every group and them when the diff cannot be read", () => {
    expect(plan(repoWithBranchChanging(uiOnly, { withOriginMain: false }))).toBe(`${ALL}\nworker=true\n`);
  });
});

describe("the plan step in ci.yml", () => {
  const workflow = readFileSync(join(import.meta.dirname, "../.github/workflows/ci.yml"), "utf8");
  const script = (workflow.match(/id: plan\n {8}run: \|\n((?: {10}.*\n)+)/)?.[1] ?? "").replace(/^ {10}/gm, "");

  // `node` stands for the planning script: what it writes, and how it ends
  function step(node: string): Record<string, string> {
    const dir = scratchDir("plan-e2e-step-");
    const output = join(dir, "output");
    writeFileSync(output, "");
    writeFileSync(join(dir, "node"), `#!/bin/bash\n${node}\n`, { mode: 0o755 });
    execFileSync("bash", ["-e", "-c", script], {
      stdio: "pipe",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output },
    });
    return Object.fromEntries(
      readFileSync(output, "utf8").split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])
    );
  }

  it("passes the script's answer on", () => {
    expect(step(`printf 'e2e=[1]\\nworker=false\\n' >> "$GITHUB_OUTPUT"`)).toEqual({ e2e: "[1]", worker: "false" });
  });

  it.each([
    ["fails", "exit 1"],
    ["fails after it answered", `printf 'e2e=[1]\\nworker=false\\n' >> "$GITHUB_OUTPUT"; exit 1`],
    ["answers nothing", "exit 0"],
  ])("answers no plan, which runs everything, when the script %s", (_, node) => {
    expect(step(node)).toEqual({ e2e: "", worker: "true" });
  });
});
