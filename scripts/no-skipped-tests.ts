import type { Reporter, TestModule, TestRunEndReason, TestSpecification, Vitest } from "vitest/node";

const NEEDS_A_DATABASE = ".integration.test.";

const focused = (module: TestModule) => (module as unknown as { task: { containsOnly?: boolean } }).task.containsOnly === true;

/**
 * Turns a green run red when a test skipped itself. Only the `*.integration.test.ts` files may, and only
 * without a database: one that skips in CI's database job, or under another name, would run in no job
 * (BP-1339). A run narrowed by a name, by a line or by `.only` leaves tests out on purpose.
 */
export class NoSkippedTests implements Reporter {
  private byName = false;
  private byLine = false;

  onInit({ config }: Vitest) {
    this.byName = config.testNamePattern !== undefined;
  }

  onTestRunStart(specifications: readonly TestSpecification[]) {
    this.byLine = specifications.some(({ testLines }) => testLines !== undefined);
  }

  onTestRunEnd(modules: readonly TestModule[], _errors: unknown, reason: TestRunEndReason) {
    if (reason !== "passed" || this.byName || this.byLine || (!process.env.CI && modules.some(focused))) return;
    const skipped = modules
      .filter(({ moduleId }) => process.env.MONGODB_INTEGRATION_URI || !moduleId.includes(NEEDS_A_DATABASE))
      .flatMap((module) => [...module.children.allTests("skipped")].map((test) => `${module.relativeModuleId} > ${test.fullName}`));
    if (skipped.length === 0) return;
    console.error(`\nSkipped, and so run by no CI job:\n${skipped.map((name) => `  ${name}`).join("\n")}`);
    process.exitCode = 1;
  }
}
