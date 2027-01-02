import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import config from "../../next.config";

const API = join(__dirname, "..", "app", "api");
const { pathToRegexp } = createRequire(import.meta.url)("next/dist/compiled/path-to-regexp") as {
  pathToRegexp: (source: string) => RegExp;
};

async function cacheControlOf(url: string): Promise<string | undefined> {
  const set = (await config.headers!()).filter((rule) => pathToRegexp(rule.source).test(url));
  return set.flatMap((rule) => rule.headers).findLast((header) => header.key === "Cache-Control")?.value;
}

const streaming = readdirSync(API, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith("route.ts") && /text\/event-stream|\b(?:eventStream|boardStream)\(/.test(readFileSync(join(API, file), "utf8")))
  .map((file) => `/api/${dirname(file)}`.replace(/\[\w+\]/g, "x1"));

// What next.config sets replaces a route's own header, so a route that sets its own changes nothing (BP-1322)
describe("an answer sent piece by piece", () => {
  it("is found wherever a route sends one", () => {
    expect(streaming.sort()).toEqual(["/api/projects/x1/pm/chat", "/api/projects/x1/stream", "/api/workers/x1/stream"]);
  });

  it.each(streaming)("%s may not be compressed on its way, which holds a piece until more comes", async (url) => {
    expect(await cacheControlOf(url)).toBe("private, no-store, no-transform");
  });

  it("is the exception: any other API answer only may not be kept", async () => {
    expect(await cacheControlOf("/api/projects/x1/pm/usage")).toBe("private, no-store");
  });
});
