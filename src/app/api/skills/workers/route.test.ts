import { beforeEach, describe, expect, it, vi } from "vitest";

const workersWithout = vi.fn();
const user = { _id: "anna", role: "member", viaMachineCredential: false };
vi.mock("@/lib/outdated-workers", () => ({ workersWithout }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/middleware", () => ({
  withAuth: (handler: (req: Request, ctx: unknown) => Promise<Response>) => (req: Request) => handler(req, { user, db: "the organisation's" }),
}));

const { GET } = await import("./route");
const ask = (query = "") => (GET as unknown as (req: Request) => Promise<Response>)(new Request(`https://app.example.com/api/skills/workers${query}`));

beforeEach(() => {
  Object.assign(user, { role: "member", viaMachineCredential: false });
  workersWithout.mockReset().mockResolvedValue("some");
});

describe("whether workers are too old to use skills", () => {
  it("is said of the reader's own machines, and of everybody's only to an admin", async () => {
    expect(await (await ask()).json()).toEqual({ outdatedWorkers: "some" });
    user.role = "admin";
    await ask();
    expect(workersWithout.mock.calls).toEqual([
      ["the organisation's", "skills", { owner: "anna" }],
      ["the organisation's", "skills", {}],
    ]);
  });

  it("is said of the admin's own machines for a personal agent", async () => {
    user.role = "admin";
    await ask("?own=1");
    expect(workersWithout).toHaveBeenCalledWith("the organisation's", "skills", { owner: "anna" });
  });

  it("is not said to a token, which is told of no machine", async () => {
    Object.assign(user, { role: "admin", viaMachineCredential: true });
    expect((await ask()).status).toBe(403);
    expect(workersWithout).not.toHaveBeenCalled();
  });
});
