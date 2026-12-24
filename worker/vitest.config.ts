import { configDefaults, defineConfig } from "vitest/config";

const integrationFiles = "src/**/*.integration.test.ts";

export default defineConfig({
  test: {
    environment: "node",
    projects: [
      {
        test: {
          name: "unit",
          include: ["src/**/*.test.ts"],
          exclude: [...configDefaults.exclude, integrationFiles],
        },
      },
      {
        test: {
          name: "integration",
          include: [integrationFiles],
          // macos-15-intel, the fallback runner (BP-1202), runs these up to five times slower than arm64
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
