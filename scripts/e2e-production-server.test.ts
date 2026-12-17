import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runnerEnvironment } from "./e2e-production-server.mjs";

const DOCKERFILE = readFileSync(join(__dirname, "..", "Dockerfile"), "utf8");

describe("the environment the e2e production server takes from the Dockerfile", () => {
  it("is the image's own runtime environment", () => {
    expect(runnerEnvironment(DOCKERFILE)).toMatchObject({
      NODE_ENV: "production",
      HOSTNAME: "0.0.0.0",
      KEEP_ALIVE_TIMEOUT: "65000",
    });
  });

  it("leaves out what only the build stages set, and what a build argument fills in", () => {
    const env = runnerEnvironment(DOCKERFILE);

    expect(env).not.toHaveProperty("BUILD_STANDALONE");
    expect(env).not.toHaveProperty("MONGODB_URI");
    expect(env).not.toHaveProperty("GIT_SHA");
  });

  it("reads only the last stage", () => {
    const dockerfile = ["FROM a AS build", "ENV ONLY_IN_BUILD=1", "FROM b", "ENV IN_RUNNER=2"].join("\n");

    expect(runnerEnvironment(dockerfile)).toEqual({ IN_RUNNER: "2" });
  });
});
