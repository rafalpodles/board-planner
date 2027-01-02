import { describe, it, expect, vi, beforeEach } from "vitest";

const getAuthUser = vi.fn();
const check = vi.fn();
const decideProposal = vi.fn();

vi.mock("@/lib/board-version", () => ({ raiseBoardVersion: vi.fn() }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser, RateLimitError: class extends Error {} }));
vi.mock("@/lib/grants", () => ({ check }));
vi.mock("@/lib/pm/proposals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pm/proposals")>()),
  decideProposal,
}));

const { POST } = await import("./route");

const PROJECT_ID = "507f1f77bcf86cd799439011";
const MESSAGE_ID = "507f1f77bcf86cd799439022";

function post(body: unknown) {
  return POST(
    new Request(`http://localhost/api/projects/${PROJECT_ID}/pm/proposals/${MESSAGE_ID}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId: PROJECT_ID, messageId: MESSAGE_ID }) }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue({ _id: "u1", role: "member", viaMachineCredential: false });
  check.mockResolvedValue(true);
  decideProposal.mockResolvedValue({ ok: true, data: { status: "applied" } });
});

describe("POST /api/projects/:projectId/pm/proposals/:messageId", () => {
  it("applies a proposal for a person in the app", async () => {
    const response = await post({ decision: "apply" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "applied" });
    expect(decideProposal).toHaveBeenCalledWith(expect.anything(), PROJECT_ID, MESSAGE_ID, expect.objectContaining({ _id: "u1" }), "apply");
  });

  it("refuses a machine credential, so a token or an MCP connection cannot apply what the PM proposed", async () => {
    getAuthUser.mockResolvedValue({ _id: "u1", role: "member", viaMachineCredential: true });

    const response = await post({ decision: "apply" });

    expect(response.status).toBe(403);
    expect(decideProposal).not.toHaveBeenCalled();
  });

  it("refuses a decision it does not know", async () => {
    const response = await post({ decision: "force" });

    expect(response.status).toBe(400);
    expect(decideProposal).not.toHaveBeenCalled();
  });

  it("answers the refusal the decision returned", async () => {
    decideProposal.mockResolvedValue({ ok: false, status: 409, error: "This proposal was already applied" });

    const response = await post({ decision: "apply" });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "This proposal was already applied" });
  });
});
