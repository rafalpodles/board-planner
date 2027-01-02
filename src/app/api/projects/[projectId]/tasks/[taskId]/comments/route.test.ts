import { beforeEach, describe, expect, it, vi } from "vitest";

const addComment = vi.fn();
let user: { _id: string; username: string; kind: string };
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/task-service", () => ({ addComment }));
vi.mock("@/lib/middleware", () => {
  const through = (_permission: string, handler: (req: Request, ctx: object) => Promise<Response>) => (req: Request, ctx: object) =>
    handler(req, { ...ctx, user, db: {}, ...(user.kind === "machine" ? { workerId: "w1" } : {}) });
  return { withProjectPermission: through, withProjectAccessOrWorker: through };
});

const { POST } = await import("./route");

beforeEach(() => {
  addComment.mockReset();
  addComment.mockResolvedValue({ ok: true, data: { _id: "c1" } });
});

async function silenced(kind: string, body: object) {
  user = { _id: "u1", username: "somebody", kind };
  const request = new Request("https://app.example.com/c", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const res = await POST(request as never, { params: Promise.resolve({ projectId: "p1", taskId: "t1" }) } as never);
  expect(res.status).toBe(201);
  return addComment.mock.calls[0][5];
}

describe("POST a comment that says it repeats the run's question (BP-1285)", () => {
  it("is passed on with the machine that says it", async () => {
    expect(await silenced("machine", { body: "x", repeatsQuestion: true })).toEqual({ repeatsQuestionOf: "w1" });
  });

  it.each([
    ["a person", "person", { body: "x", repeatsQuestion: true }],
    ["a machine that does not say so", "machine", { body: "x" }],
    ["a machine that says something else", "machine", { body: "x", repeatsQuestion: "yes" }],
  ])("is not taken from %s", async (_name, kind, body) => {
    expect((await silenced(kind, body)).repeatsQuestionOf).toBeUndefined();
  });
});
