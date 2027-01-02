import { configDefaults, defineConfig } from "vitest/config";
import path from "path";
import { NoSkippedTests } from "./scripts/no-skipped-tests";

export default defineConfig({
  test: {
    environment: "node",
    // Component specs opt into a DOM with `// @vitest-environment happy-dom`,
    // so pure-logic specs keep running in the faster node environment
    // e2e/*.test.ts is the group guard, not a Playwright spec — those end in .spec.ts
    include: ["src/**/*.test.ts", "src/**/*.test.tsx", "e2e/*.test.ts", "scripts/**/*.test.ts", "mcp-apps/**/*.test.ts"],
    setupFiles: ["./vitest.setup.ts"],
    reporters: [...configDefaults.reporters, new NoSkippedTests()],
    // ICU reads the locale once at process start, so this reaches Intl only as a forked worker's spawn environment
    pool: "forks",
    env: { LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" },
  },
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
});
