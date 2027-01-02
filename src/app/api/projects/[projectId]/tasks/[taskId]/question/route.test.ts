import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  askPerson: vi.fn(),
  questionOf: vi.fn(),
  guards: [] as string[],
  user: {} as Record<string, unknown>,
}));

vi.mock("@/lib/session-questions", () => ({ askPerson: m.askPerson, questionOf: m.questionOf }));
vi.mock("@/lib/middleware", () => {
  const guard = (needs: string, handler: (req: Request, ctx: unknown) => Promise<Response>) => {
    m.guards.push(needs);
    return (req: Request, ctx: object) => handler(req, { ...ctx, user: m.user, db: {} });
  };
  return { withTaskPermission: guard, withProjectPermission: guard };
});

const { ASKING_NEEDS_AN_AGENT, GET, POST } = await import("./route");

const TASK = "507f1f77bcf86cd799439011";
const AGENT = { _id: "u1", viaMachineCredential: true, agentCredential: "cred", agentSession: "sess" };
const ctx = (taskId = TASK) => ({ params: Promise.resolve({ projectId: "p1", taskId }) }) as never;
const url = `https://app.example.com/api/projects/p1/tasks/${TASK}/question`;
const post = (body: unknown, taskId?: string) =>
  POST(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), ctx(taskId));
const question = (over: object = {}) => ({
  _id: "q1", kind: "question", askedBy: { kind: "session", stepName: "" }, text: "Which?", reason: "", options: ["A", "B"], recommended: "",
  state: "open", askedIn: "doing", askedAt: new Date(0), ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.user = AGENT;
  m.askPerson.mockResolvedValue({ ok: true, question: question() });
  m.questionOf.mockResolvedValue({ question: question(), holding: true });
});

describe("a question asked on a task", () => {
  it("needs the right to move the task, and reading it the right to read the board", () => {
    expect(m.guards).toEqual(["move", "project.read"]);
  });

  it("is asked as the connection that asks", async () => {
    const res = await post({ question: " Which? ", reason: "R", options: ["A", "B", "A"], recommended: "B" });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ question: { id: "q1", state: "open", canAnswer: false } });
    expect(m.askPerson).toHaveBeenCalledWith({}, { projectId: "p1", taskId: TASK }, expect.objectContaining({ kind: "connection", credential: "cred", session: "sess" }), {
      text: "Which?", reason: "R", options: ["A", "B"], recommended: "B",
    });
  });

  it("is not for a person in the app, nor for a worker machine", async () => {
    for (const user of [{ _id: "u1" }, { _id: "w1", viaMachineCredential: true }]) {
      m.user = user;
      const res = await post({ question: "Which?" });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: ASKING_NEEDS_AN_AGENT });
    }
    expect(m.askPerson).not.toHaveBeenCalled();
  });

  it.each([
    ["no question", {}, "question is required"],
    ["a blank one", { question: "  " }, "question is required"],
    ["one that is not text", { question: 4 }, "question must be text"],
    ["one too long to show whole", { question: "x".repeat(2001) }, "question can be at most 2000 characters"],
    ["a reason too long", { question: "q", reason: "x".repeat(1001) }, "reason can be at most 1000 characters"],
    ["five options", { question: "q", options: ["1", "2", "3", "4", "5"] }, "options must be a list of at most 4"],
    ["an empty option", { question: "q", options: ["1", " "] }, "an option cannot be empty"],
    ["an option too long", { question: "q", options: ["x".repeat(201)] }, "an option can be at most 200 characters"],
    ["a recommendation that is no option", { question: "q", options: ["1"], recommended: "2" }, "recommended must be one of the options, word for word"],
  ])("refuses %s, and cuts nothing", async (_name, body, error) => {
    const res = await post(body);
    expect([res.status, await res.json()]).toEqual([400, { error }]);
    expect(m.askPerson).not.toHaveBeenCalled();
  });

  it("answers a refusal with who holds the task", async () => {
    m.askPerson.mockResolvedValue({ ok: false, status: 409, error: "held", holdConflict: { client: "Codex" } });
    const res = await post({ question: "q" });
    expect([res.status, await res.json()]).toEqual([409, { error: "held", holdConflict: { client: "Codex" } }]);
  });

  it("is read by its id or as the newest, with who answered", async () => {
    const by = { _id: "u2", username: "ola", fullName: "Ola Reed" };
    m.questionOf.mockResolvedValue({ question: question({ state: "answered", answer: { option: "A", text: "", by, at: new Date(0) } }), holding: false });
    const res = await GET(new Request(`${url}?id=q1`), ctx());
    expect(await res.json()).toMatchObject({ question: { state: "answered", answer: { option: "A", by } }, holding: false });
    expect(m.questionOf).toHaveBeenCalledWith({}, { projectId: "p1", taskId: TASK, questionId: "q1" }, expect.objectContaining({ kind: "connection", credential: "cred", session: "sess" }));
    await GET(new Request(url), ctx());
    expect(m.questionOf).toHaveBeenLastCalledWith({}, { projectId: "p1", taskId: TASK, questionId: undefined }, expect.anything());
  });

  it("is read with how an approved plan stands now", async () => {
    const plan = { basis: "b", edited: true, finished: false, ranSince: true, agentPlans: true };
    m.questionOf.mockResolvedValue({ question: question({ kind: "plan" }), plan, holding: false });
    expect((await (await GET(new Request(url), ctx())).json()).question).toMatchObject({ kind: "plan", plan: { edited: true } });
  });

  it("says so when there is none, and refuses a bad task id", async () => {
    m.questionOf.mockResolvedValue(null);
    expect((await GET(new Request(url), ctx())).status).toBe(404);
    expect((await GET(new Request(url), ctx("nope"))).status).toBe(400);
    expect((await post({ question: "q" }, "nope")).status).toBe(400);
  });
});
