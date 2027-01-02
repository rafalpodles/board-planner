import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const on = async (production: boolean) => {
  vi.stubEnv("E2E_PROD", production ? "1" : "");
  vi.resetModules();
  return import("./dev-only");
};

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllEnvs());

describe("on the dev server", () => {
  it("a test route and a stub's address are what they name", async () => {
    const { e2eRoute, devOnlyAddress } = await on(false);
    expect(e2eRoute("/api/e2e/licence")).toBe("/api/e2e/licence");
    expect(e2eRoute("/api/e2e/licence", "http://127.0.0.1:1")).toBe("http://127.0.0.1:1/api/e2e/licence");
    expect(devOnlyAddress("A GitHub", "http://127.0.0.1:2")).toBe("http://127.0.0.1:2");
  });
});

describe("on a production build", () => {
  const message = /works on the dev server only.*DEV_SERVER_SPECS \(e2e\/servers\.ts\)/;

  it("a test route fails at once and says where the spec belongs", async () => {
    const { e2eRoute } = await on(true);
    expect(() => e2eRoute("/api/e2e/licence")).toThrow(message);
    expect(() => e2eRoute("/api/e2e/licence")).toThrow("/api/e2e/licence");
  });

  it("an import of a stub's address is harmless, and any use of it fails the same way", async () => {
    const { devOnlyAddress } = await on(true);
    const url = devOnlyAddress("A GitHub on this machine", "http://127.0.0.1:2");
    expect(() => `${url}/control`).toThrow(message);
    expect(() => url + "/control").toThrow(message);
    expect(() => JSON.stringify({ url })).toThrow(message);
    expect(() => new URL("/control", url)).toThrow(message);
    expect(() => encodeURIComponent(url)).toThrow("A GitHub on this machine");
  });

  it("a method of a string is refused too", async () => {
    const { devOnlyAddress } = await on(true);
    const url = devOnlyAddress("A GitHub on this machine", "http://127.0.0.1:2");
    expect(() => url.replace("http", "https")).toThrow(message);
  });
});
