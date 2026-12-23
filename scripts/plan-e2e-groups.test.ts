import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { GROUP_NAMES } from "../e2e/groups";

const ALL = `groups=${JSON.stringify(GROUP_NAMES)}`;

function repoWithBranchChanging(files: string[], { withOriginMain = true } = {}): string {
  const repo = mkdtempSync(join(tmpdir(), "plan-e2e-repo-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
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
  git("commit", "-q", "-m", "change");
  return repo;
}

function plan(repo: string, env: Record<string, string> = {}): string {
  const output = join(mkdtempSync(join(tmpdir(), "plan-e2e-out-")), "output");
  execFileSync(
    process.execPath,
    ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(import.meta.dirname, "plan-e2e-groups.ts")],
    {
      cwd: repo,
      env: { ...process.env, GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "some-branch", ...env, GITHUB_OUTPUT: output },
    }
  );
  return readFileSync(output, "utf8");
}

describe("scripts/plan-e2e-groups.ts", () => {
  const uiOnly = ["src/components/ui/Button.tsx", "src/app/globals.css"];

  it("skips the macOS worker jobs on a branch that changes only UI files", () => {
    expect(plan(repoWithBranchChanging(uiOnly))).toMatch(/^groups=.*\nworker=false\n$/);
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

  it("runs every group and them when the diff cannot be read", () => {
    expect(plan(repoWithBranchChanging(uiOnly, { withOriginMain: false }))).toBe(`${ALL}\nworker=true\n`);
  });
});
