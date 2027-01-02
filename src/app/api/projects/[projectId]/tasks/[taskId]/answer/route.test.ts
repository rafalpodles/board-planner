import { beforeEach, describe, expect, it, vi } from "vitest";

const answerQuestion = vi.fn();
const taskVerdict = vi.fn();
const gate = vi.hoisted(() => ({ seen: [] as unknown[] }));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/task-questions", () => ({ answerQuestion }));
vi.mock("@/lib/task-permission", () => ({ taskVerdict }));
vi.mock("@/lib/task-execution-view", () => ({ withApiExecution: async (_db: unknown, task: object) => ({ ...task }) }));
let user: Record<string, unknown>;
let heldAsAssignee: boolean;
vi.mock("@/lib/middleware", () => ({
  withProjectAccessOrWorker: (permission: string, handler: (req: Request, ctx: unknown) => Promise<Response>, options: unknown) => {
    gate.seen.push([permission, options]);
    return (req: Request, ctx: object) => handler(req, { ...ctx, user, heldAsAssignee, db: {} });
  },
}));

const { POST } = await import("./route");
const { ANSWER_NEEDS_A_PERSON, MAX_ANSWER_CHARS } = await import("@/lib/task-question-record");

const ANNA = { _id: "u1", username: "anna", fullName: "Anna", kind: "human" };
const post = (body: unknown) =>
  POST(new Request("https://app.example.com/x", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), {
    params: Promise.resolve({ projectId: "p1", taskId: "t1" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  user = ANNA;
  heldAsAssignee = false;
  taskVerdict.mockResolvedValue({ kind: "allowed", asAssignee: false });
  answerQuestion.mockResolvedValue({
    ok: true,
    task: { _id: "t1", status: "todo" },
    question: {
      _id: "q1", kind: "question", askedBy: { kind: "worker", stepName: "Implement", workerId: "w1", runId: "r1" }, text: "Which?", reason: "", options: ["A"],
      recommended: "", state: "answered", askedAt: new Date(0), answer: { option: "A", text: "", by: "u1", at: new Date(0) },
    },
  });
});

describe("POST .../tasks/:taskId/answer", () => {
  it("asks for the right to move the task at the door and to edit it inside", async () => {
    expect(gate.seen).toEqual([["task.move", { onTask: "move" }]]);

    expect((await post({ question: "q1", text: "yes" })).status).toBe(200);
    expect(taskVerdict).toHaveBeenCalledWith({}, ANNA, "p1", "t1", "edit");

    taskVerdict.mockResolvedValue({ kind: "refused", message: "no edit" });
    answerQuestion.mockClear();
    expect((await post({ question: "q1", text: "yes" })).status).toBe(403);
    expect(answerQuestion).not.toHaveBeenCalled();
  });

  it.each([
    ["an API token, MCP or a connected app", { ...ANNA, viaMachineCredential: true }],
    ["a worker", { _id: "u2", username: "worker-1", kind: "machine", viaMachineCredential: true }],
    ["the PM", { _id: "u3", username: "pm", kind: "human" }],
  ])("refuses %s with 403 before it reads anything", async (_, machine) => {
    user = machine;

    const response = await post({ question: "q1", text: "yes" });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: ANSWER_NEEDS_A_PERSON });
    expect(taskVerdict).not.toHaveBeenCalled();
    expect(answerQuestion).not.toHaveBeenCalled();
  });

  it("pins the write to the assignee for somebody who may act only on their own tasks", async () => {
    await post({ question: "q1", text: "yes" });
    expect(answerQuestion.mock.calls[0][3]).toEqual({ whileAssignedTo: null, holdActor: { kind: "person" } });

    heldAsAssignee = true;
    await post({ question: "q1", text: "yes" });
    expect(answerQuestion.mock.calls[1][3]).toMatchObject({ whileAssignedTo: "u1" });

    heldAsAssignee = false;
    taskVerdict.mockResolvedValue({ kind: "allowed", asAssignee: true });
    await post({ question: "q1", text: "yes" });
    expect(answerQuestion.mock.calls[2][3]).toMatchObject({ whileAssignedTo: "u1" });
  });

  it("needs the question it answers, and an option or a text", async () => {
    for (const body of [{ text: "yes" }, { question: { $ne: null }, text: "yes" }, { question: "q1" }, { question: "q1", text: " \u200b " }, { question: "q1", text: "x".repeat(MAX_ANSWER_CHARS + 1) }]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(answerQuestion).not.toHaveBeenCalled();
  });

  it("answers with the task and the question, without what identifies the run", async () => {
    const body = await (await post({ question: "q1", option: "A" })).json();

    expect(body).toMatchObject({ status: "todo", question: { id: "q1", state: "answered", answer: { option: "A", by: { username: "anna" } } } });
    expect(body.question.askedBy).toEqual({ kind: "worker", stepName: "Implement" });
  });

  it("says beside the refusal which agent session holds the task", async () => {
    answerQuestion.mockResolvedValue({ ok: false, error: "AA-7 is held by Ben", status: 409, holdConflict: { client: "Claude Code" } });

    const response = await post({ question: "q1", text: "yes" });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "AA-7 is held by Ben", holdConflict: { client: "Claude Code" } });
  });

  it("passes a lost race on as 409", async () => {
    answerQuestion.mockResolvedValue({ ok: false, error: "Somebody has already answered that question.", status: 409 });

    expect((await post({ question: "q1", text: "yes" })).status).toBe(409);
  });
});

// BP-1276
describe("a verdict on a plan", () => {
  it("passes an approval with its remarks and the text it was read against, and a rejection without either", async () => {
    expect((await post({ question: "q1", verdict: "approved", text: " Keep it small ", basis: "b" })).status).toBe(200);
    expect(answerQuestion.mock.calls[0][2]).toEqual({ option: "", text: "Keep it small", verdict: "approved", basis: "b" });

    expect((await post({ question: "q1", verdict: "rejected" })).status).toBe(200);
    expect(answerQuestion.mock.calls[1][2]).toEqual({ option: "", text: "", verdict: "rejected", basis: "" });
  });

  it.each([
    ["a verdict it does not know", { verdict: "maybe" }],
    ["an approval that does not say what was read", { verdict: "approved" }],
    ["an option beside it", { verdict: "approved", basis: "b", option: "A" }],
    ["remarks past the limit", { verdict: "approved", basis: "b", text: "x".repeat(MAX_ANSWER_CHARS + 1) }],
  ])("refuses %s", async (_, body) => {
    expect((await post({ question: "q1", ...body })).status).toBe(400);
    expect(answerQuestion).not.toHaveBeenCalled();
  });

  it.each([
    ["an API token, MCP or a connected app", { ...ANNA, viaMachineCredential: true }],
    ["a worker", { _id: "u2", username: "worker-1", kind: "machine", viaMachineCredential: true }],
    ["the PM", { _id: "u3", username: "pm", kind: "human" }],
  ])("is not %s's to give", async (_, machine) => {
    user = machine;
    for (const verdict of ["approved", "rejected"]) {
      expect((await post({ question: "q1", verdict, basis: "b" })).status).toBe(403);
    }
    expect(answerQuestion).not.toHaveBeenCalled();
  });
});
