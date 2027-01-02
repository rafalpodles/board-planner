import { expect, it, vi } from "vitest";

const workersWithout = vi.fn(async () => "some");
vi.mock("@/lib/outdated-workers", () => ({ workersWithout }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/middleware", () => ({ withAuth: (handler: (req: Request, ctx: unknown) => Promise<Response>) => (req: Request) => handler(req, { db: "the organisation's" }) }));

const { GET } = await import("./route");

it("says whether the workers in use can use skills, and names none of them", async () => {
  const answer = await (GET as unknown as (req: Request) => Promise<Response>)(new Request("https://app.example.com/api/skills/workers"));
  expect(await answer.json()).toEqual({ outdatedWorkers: "some" });
  expect(workersWithout).toHaveBeenCalledWith("the organisation's", "skills");
});
