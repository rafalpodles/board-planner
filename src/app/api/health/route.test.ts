import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/db", () => {
  throw new Error("the healthcheck must not reach the database");
});
vi.mock("@/lib/auth", () => {
  throw new Error("the healthcheck must not ask for credentials");
});

const { GET } = await import("./route");

describe("GET /api/health", () => {
  it("answers 200 to anybody, uncached, so Railway can take it as the end of boot", async () => {
    const res = GET();

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: true });
  });
});
