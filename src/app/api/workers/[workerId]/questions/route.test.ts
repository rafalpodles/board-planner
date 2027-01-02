import { beforeEach, describe, expect, it, vi } from "vitest";

const verifyWorkerCredential = vi.fn();
const askQuestion = vi.fn();

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/task-questions", () => ({ askQuestion }));
vi.mock("@/lib/worker-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/worker-service")>()),
  verifyWorkerCredential,
}));

const { POST } = await import("./route");

const WORKER_ID = "69a52e3b399b27d3cbb2c5a5";
const IDENTITY = "69a52e3b399b27d3cbb2c5a6";
const TASK_ID = "69a52e3b399b27d3cbb2c5b7";
const ASKED = {
  kind: "question", taskId: TASK_ID, runId: "r1", question: "Which database?", reason: "It decides the schema",
  options: ["Postgres", "Mongo"], recommended: "Postgres", step: "implement", stepName: "Implement", stepIndex: 1,
};

const post = (body: unknown, headers: Record<string, string> = { authorization: "Bearer cpw_secret", "x-worker-id": WORKER_ID }) =>
  POST(new Request("http://localhost/x", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), {
    params: Promise.resolve({ workerId: WORKER_ID }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  verifyWorkerCredential.mockResolvedValue({ _id: WORKER_ID, credentialHash: "h", enabled: true, identity: IDENTITY });
  askQuestion.mockResolvedValue({ ok: true });
});

describe("POST /api/workers/:workerId/questions", () => {
  it("stores what the run asks, as the machine whose credential it is", async () => {
    expect((await post(ASKED)).status).toBe(201);

    const { kind, question: text, reason, options, recommended, step, stepName, stepIndex } = ASKED;
    expect(askQuestion).toHaveBeenCalledWith(
      expect.anything(),
      { taskId: TASK_ID, runId: "r1", workerId: WORKER_ID, actorId: IDENTITY },
      { kind, text, reason, options, recommended, step, stepName, stepIndex, workKept: false }
    );
  });

  it.each([[true, true], ["yes", false], [undefined, false]])("takes that the machine kept the work only from a plain true (%j)", async (workKept, stored) => {
    await post({ ...ASKED, workKept });
    expect(askQuestion.mock.calls[0][2]).toMatchObject({ workKept: stored });
  });

  it("is a machine's only", async () => {
    expect((await post(ASKED, {})).status).toBe(401);
    verifyWorkerCredential.mockResolvedValue({ _id: WORKER_ID, enabled: false, identity: IDENTITY });
    expect((await post(ASKED)).status).toBe(403);
    verifyWorkerCredential.mockResolvedValue({ _id: WORKER_ID, enabled: true, identity: null });
    expect((await post(ASKED)).status).toBe(403);
    expect(askQuestion).not.toHaveBeenCalled();
  });

  it.each([
    ["no question", { question: " " }],
    ["a question that is not text", { question: { text: "x" } }],
    ["five options", { options: ["1", "2", "3", "4", "5"] }],
    ["options that are no list", { options: "Postgres" }],
    ["a kind it does not take", { kind: "verdict" }],
    ["no task", { taskId: { $ne: null } }],
    ["no run", { runId: "" }],
  ])("refuses %s with 400, which a worker answers with its plain move", async (_, over) => {
    expect((await post({ ...ASKED, ...over })).status).toBe(400);
    expect(askQuestion).not.toHaveBeenCalled();
  });

  it("bounds every text, and recommends only an option it lists", async () => {
    await post({ ...ASKED, question: "q".repeat(9_000), reason: "r".repeat(9_000), options: ["o".repeat(9_000), "B", "B"], recommended: "C", step: 7, stepIndex: -1 });

    const sent = askQuestion.mock.calls[0][2];
    expect([sent.text.length, sent.reason.length, sent.options[0].length]).toEqual([2_000, 1_000, 200]);
    expect(sent).toMatchObject({ recommended: "", step: "", stepIndex: null });
    expect(sent.options).toHaveLength(2);
  });

  it("passes on that the run no longer holds the task", async () => {
    askQuestion.mockResolvedValue({ ok: false, error: "gone", status: 412 });

    expect((await post(ASKED)).status).toBe(412);
  });
});

// BP-1276
describe("a plan a run leaves for a person", () => {
  const BASIS = "ab".repeat(32);
  const PLAN = { kind: "plan", taskId: TASK_ID, runId: "r1", question: "1. Add a table", basis: BASIS, step: "plan-for-approval", stepName: "Plan", stepIndex: 0 };

  it("is stored with the text it was written for", async () => {
    expect((await post(PLAN)).status).toBe(201);
    expect(askQuestion.mock.calls[0][2]).toEqual({
      kind: "plan", text: "1. Add a table", basis: BASIS, reason: "", options: [], recommended: "", step: "plan-for-approval", stepName: "Plan", stepIndex: 0, workKept: false,
    });
  });

  it("may be longer than a question, and is still bounded", async () => {
    await post({ ...PLAN, question: "p".repeat(20_000) });
    expect(askQuestion.mock.calls[0][2].text).toHaveLength(10_000);
  });

  it.each([
    ["no fingerprint", { basis: undefined }],
    ["one that is no fingerprint", { basis: { $ne: null } }],
    ["text that is no fingerprint", { basis: "today's" }],
    ["options", { options: ["A"] }],
    ["no text", { question: " " }],
  ])("is refused with %s", async (_, over) => {
    expect((await post({ ...PLAN, ...over })).status).toBe(400);
    expect(askQuestion).not.toHaveBeenCalled();
  });
});
