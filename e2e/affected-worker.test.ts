import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { workerAffected } from "./affected-worker";

describe("workerAffected", () => {
  it("is false when every file is UI the worker never reaches", () => {
    expect(
      workerAffected([
        "src/components/ui/Button.tsx",
        "src/components/kanban/TaskCard.test.tsx",
        "src/app/(app)/projects/[key]/page.tsx",
        "src/app/layout.tsx",
        "src/app/(app)/settings/page.test.tsx",
        "src/app/globals.css",
        ".claude/skills/bp-task/SKILL.md",
        "README.md",
      ])
    ).toBe(false);
  });

  it("is true when any one file is outside the UI-only set", () => {
    for (const file of [
      "worker/src/pipeline.ts",
      "src/lib/auth.ts",
      "src/models/task.ts",
      "src/hooks/use-api.ts",
      "src/app/api/tasks/route.ts",
      "src/app/(app)/projects/[key]/actions.ts",
      "package.json",
      "package-lock.json",
      ".github/workflows/ci.yml",
      "e2e/smoke/worker.smoke.ts",
      "scripts/start.mjs",
      "playwright.smoke.config.ts",
    ]) {
      expect(workerAffected(["src/components/ui/Button.tsx", file]), file).toBe(true);
    }
  });

  it("is true for a .tsx under src/app that is not a page, layout or test", () => {
    expect(workerAffected(["src/app/(app)/settings/profile/YourData.tsx"])).toBe(true);
    expect(workerAffected(["src/app/opengraph-image.tsx"])).toBe(true);
  });

  it("is true for a page, layout or test under src/app/api", () => {
    expect(workerAffected(["src/app/api/tasks/page.tsx"])).toBe(true);
    expect(workerAffected(["src/app/api/tasks/route.test.ts"])).toBe(true);
  });

  it("is true for Markdown or CSS inside the worker package, whose tests read its README", () => {
    expect(workerAffected(["worker/README.md"])).toBe(true);
    expect(workerAffected(["worker/assets/style.css"])).toBe(true);
  });

  it("is true for an empty list, which says nothing about the change", () => {
    expect(workerAffected([])).toBe(true);
  });
});

describe("the macOS worker jobs in ci.yml", () => {
  const workflow = readFileSync(join(import.meta.dirname, "../.github/workflows/ci.yml"), "utf8");
  const job = (id: string) => workflow.match(new RegExp(`^  ${id}:\\n((?:(?: {4}.*)?\\n)*?)(?=^  \\S)`, "m"))?.[1] ?? "";

  it("are skipped only on plan_e2e's explicit worker=false, and run when it failed", () => {
    for (const id of ["worker", "smoke_worker"]) {
      expect(job(id)).toContain("    needs: plan_e2e\n");
      expect(job(id)).toContain(
        "    if: ${{ !cancelled() && (needs.plan_e2e.result != 'success' || needs.plan_e2e.outputs.worker != 'false') }}\n"
      );
    }
  });

  it("get that answer from plan_e2e's outputs", () => {
    expect(job("plan_e2e")).toContain("      worker: ${{ steps.plan.outputs.worker }}\n");
    expect(job("plan_e2e")).toContain(`echo 'worker=true' >> "$GITHUB_OUTPUT"`);
  });

  it("leave page rendering to e2e_production_csp, which no plan may skip", () => {
    expect(job("e2e_production_csp")).toContain("    runs-on: ubuntu-latest\n");
    expect(job("e2e_production_csp")).not.toMatch(/^ {4}(if|needs):/m);
  });
});
