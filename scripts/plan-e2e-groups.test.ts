import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GROUP_NAMES } from "../e2e/groups";

function plan(env: Record<string, string>): string {
  const output = join(mkdtempSync(join(tmpdir(), "plan-e2e-")), "output");
  execFileSync(
    process.execPath,
    ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", join(import.meta.dirname, "plan-e2e-groups.ts")],
    { env: { ...process.env, GITHUB_EVENT_NAME: "push", GITHUB_REF_NAME: "some-branch", ...env, GITHUB_OUTPUT: output } }
  );
  return readFileSync(output, "utf8");
}

describe("scripts/plan-e2e-groups.ts", () => {
  it("runs every group and the macOS worker jobs on a push to main", () => {
    expect(plan({ GITHUB_REF_NAME: "main" })).toBe(`groups=${JSON.stringify(GROUP_NAMES)}\nworker=true\n`);
  });

  it("runs every group and the macOS worker jobs on workflow_dispatch", () => {
    expect(plan({ GITHUB_EVENT_NAME: "workflow_dispatch" })).toBe(
      `groups=${JSON.stringify(GROUP_NAMES)}\nworker=true\n`
    );
  });
});
