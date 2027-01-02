import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";
import mongoose, { Types } from "mongoose";

// Real routes, credentials and database. The unit job has no mongod:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/last-question.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI?.replace(/\/([^/?]*)(\?|$)/, "/last_question_integration$2");
if (uri) process.env.MONGODB_URI = uri;

vi.mock("@/lib/webhooks", () => ({ dispatchWebhooks: vi.fn() }));
vi.mock("@/lib/notifications", () => ({ dispatchNotifications: vi.fn() }));

const [WORKERS_API, WORKERS_SKILLS] = ["api", "skills"].map((file) => `../../worker/src/${file}`);
const REPO = "https://github.com/acme/app";
const COLUMNS = [
  ["todo", "To Do", "approved"],
  ["doing", "Doing", "active"],
  ["in_review", "In Review", "review"],
  ["done", "Done", "done"],
].map(([id, label, role], order) => ({ id, label, role, order, color: "#123456", triggersPmReview: false }));

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type Told = { outcome: string; text: string; isPlan?: boolean; comments: { username: string; body: string }[] };
type Claimed = {
  runId: string;
  lastQuestion: Told | null;
  answeredBefore: Told[];
  previousRejectionReason: string;
  plan?: { basis: string; approved: { remarks: string } | null };
  namedFiles: { files: { fileId: string; from: string }[] };
};

describe.skipIf(!uri)("what people answered, through the real claim on a real mongod (BP-1314)", () => {
  const worker: Record<string, string> = {};
  const secondWorker: Record<string, string> = {};
  const anna: Record<string, string> = {};
  const routes = {} as Record<"claim" | "runs" | "ask" | "answer" | "status" | "comments" | "decisions" | "decision" | "stop" | "release" | "project", Record<string, Handler>>;
  let db: import("./db-scope").ScopedDb;
  let owner: Types.ObjectId;
  let projectId: string;
  let taskId: string;
  let agent: Types.ObjectId;
  let withoutPlanStep: Types.ObjectId;
  let boards = 0;
  let workersClock = 0;

  beforeAll(async () => {
    const { connectDB } = await import("./db");
    await connectDB();
    await mongoose.connection.db!.dropDatabase();
    db = (await import("./db-scope")).scopedToDefaultOrganisation();
    Object.assign(routes, {
      claim: await import("@/app/api/projects/[projectId]/tasks/claim/route"),
      runs: await import("@/app/api/projects/[projectId]/runs/route"),
      ask: await import("@/app/api/workers/[workerId]/questions/route"),
      answer: await import("@/app/api/projects/[projectId]/tasks/[taskId]/answer/route"),
      status: await import("@/app/api/projects/[projectId]/tasks/[taskId]/status/route"),
      decisions: await import("@/app/api/workers/[workerId]/decisions/route"),
      decision: await import("@/app/api/projects/[projectId]/tasks/[taskId]/decision/route"),
      stop: await import("@/app/api/projects/[projectId]/tasks/[taskId]/stop/route"),
      release: await import("@/app/api/projects/[projectId]/tasks/[taskId]/release/route"),
      comments: await import("@/app/api/projects/[projectId]/tasks/[taskId]/comments/route"),
      project: await import("@/app/api/projects/[projectId]/route"),
    });

    const { createSession } = await import("./session");
    const password = await bcrypt.hash("not used here", 4);
    const person = await db.User.create({ username: "anna", password, fullName: "Anna Nowak", email: "", role: "admin" });
    owner = person._id as Types.ObjectId;
    const { token } = await createSession({ userId: person._id, organisation: db.organisation as never });
    Object.assign(anna, { cookie: `__Host-bp_session=${token}`, "sec-fetch-site": "same-origin" });
    const machine = await db.User.create({ username: "machine-1", password, fullName: "Machine", email: "", role: "member", kind: "machine" });
    const row = await db.Worker.create({
      name: "laptop", protocolVersion: 1, credentialHash: await bcrypt.hash("secret", 4), owner, identity: machine._id, capabilities: ["gate-commands", "plan-step", "stop-run"],
      repos: [{ remote: REPO, path: "/x" }], lastSeenAt: new Date(),
    });
    Object.assign(worker, { authorization: "Bearer secret", "x-worker-id": String(row._id), "x-cp-protocol": "1", "x-cp-capabilities": "gate-commands,plan-step,stop-run" });

    const other = await db.Worker.create({
      name: "desktop", protocolVersion: 1, credentialHash: await bcrypt.hash("secret", 4), owner, identity: machine._id,
      repos: [{ remote: REPO, path: "/y" }], lastSeenAt: new Date(),
    });
    Object.assign(secondWorker, worker, { "x-worker-id": String(other._id) });

    await db.AgentBlock.create([
      { key: "kept-plan", kind: "step", name: "Plan", prompt: "plan it", capability: "plan", deterministic: false, provider: "claude" },
      { key: "kept-step", kind: "step", name: "Step", prompt: "make the change", capability: "edit", deterministic: false, provider: "claude" },
      { key: "kept-push", kind: "step", name: "Push", capability: "read-only", deterministic: true, provider: "claude" },
    ] as never);
    const made = await db.Agent.create({
      name: "Asks", scope: "user", owner,
      composition: { analysis: [{ key: "kept-plan" }], implementation: [{ key: "kept-step" }], verification: [], delivery: [{ key: "kept-push" }] },
    } as never);
    agent = made._id as Types.ObjectId;
    const simple = await db.Agent.create({
      name: "Works at once", scope: "user", owner,
      composition: { analysis: [], implementation: [{ key: "kept-step" }], verification: [], delivery: [{ key: "kept-push" }] },
    } as never);
    withoutPlanStep = simple._id as Types.ObjectId;
  }, 60_000);

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    workersClock = 0;
    const project = await db.Project.create({
      key: `K${++boards}`, name: "Board", owner, createdBy: owner, repositoryUrl: REPO, columns: COLUMNS,
      categories: [{ name: "feature", color: "#111111" }], worker: { enabled: true, policy: { baseBranch: "main" } }, taskCounter: 1,
    } as never);
    projectId = String(project._id);
    const task = await db.Task.create({
      project: project._id, taskNumber: 1, title: "Store the invoices", description: "", status: "todo", category: "feature",
      createdBy: owner, assignee: owner, assignedBy: owner, agent, execution: { attempts: 0 },
    } as never);
    taskId = String(task._id);
  });

  async function call(handler: Handler, headers: Record<string, string>, body: unknown, expected: number) {
    const answer = await handler(
      new Request("https://board.example/api", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }),
      { params: Promise.resolve({ projectId, taskId, workerId: headers["x-worker-id"] ?? worker["x-worker-id"] }) }
    );
    const text = await answer.text();
    expect(answer.status, text).toBe(expected);
    return JSON.parse(text);
  }

  const claim = async (machine = worker): Promise<Claimed> => {
    const runId = randomUUID();
    return { ...(await call(routes.claim.POST, machine, { runId }, 200)), runId };
  };
  const workersTime = () => new Date(Date.now() + workersClock).toISOString();
  const record = (runId: string, outcome: string, detail: string, { finishedAt = workersTime(), machine = worker } = {}) =>
    call(routes.runs.POST, machine, { taskId, taskKey: `K${boards}-1`, runId, outcome, detail, startedAt: finishedAt, finishedAt, sentAt: workersTime() }, 201);
  /** Long enough that the time a request takes changes no order */
  const aWhile = () => new Promise((resolve) => setTimeout(resolve, 200));
  const move = (headers: Record<string, string>, status: string) => call(routes.status.PATCH, headers, { status }, 200);
  const comment = (body: string) => call(routes.comments.POST, anna, { body }, 201);

  async function ask(runId: string, asked: Record<string, unknown>, detail: string) {
    await call(routes.ask.POST, worker, { taskId, runId, ...asked }, 201);
    await record(runId, "blocked", detail);
  }
  const askQuestion = async (question: string) => ask((await claim()).runId, { kind: "question", question }, question);
  async function answer(given: Record<string, unknown>) {
    const held = await db.Task.findById(taskId).select("+question").lean();
    await call(routes.answer.POST, anna, { question: String(held!.question!._id), ...given }, 200);
  }
  async function end(runId: string, outcome: "refused" | "delivered", detail = "") {
    await record(runId, outcome, detail);
    await move(worker, "in_review");
  }

  /** Anna stops the run from its task, and the machine ends it */
  async function stop(runId: string) {
    const held = await db.Task.findById(taskId).lean();
    await call(routes.stop.POST, anna, { startedAt: held!.execution.startedAt }, 200);
    await call(routes.release.POST, worker, { stoppedRun: runId }, 200);
  }
  const endOf = async (runId: string) => Number((await db.AgentRun.findOne({ runId }).lean())!.endedAt);

  it("keeps an answer through a run a person stopped and the one refused after it, whenever the stop is recorded", async () => {
    await askQuestion("Which database?");
    await answer({ text: "Postgres" });
    const claimed = Date.now();
    const followed = await claim();
    await stop(followed.runId);
    const ended = workersTime();
    await comment("In the billing schema");
    await move(anna, "todo");

    const next = await claim();
    const answered = { outcome: "blocked", text: "Which database?", comments: [{ body: "Postgres" }, { body: "In the billing schema" }] };
    expect(next).toMatchObject({ lastQuestion: answered, answeredBefore: [] });
    await aWhile();
    await record(followed.runId, "stopped", "stopped by Anna Nowak", { finishedAt: ended });
    expect(await endOf(followed.runId)).toBeGreaterThanOrEqual(claimed);
    expect(await endOf(followed.runId)).toBeLessThan(Date.now() - 200);
    await end(next.runId, "refused", "a test fails");
    await move(anna, "todo");

    expect(await claim()).toMatchObject({ lastQuestion: { outcome: "refused", text: "a test fails", comments: [] }, answeredBefore: [answered] });
  });

  it("asks for a new plan after a person stopped the run that was writing one, and keeps an approved one through a stop", async () => {
    const planning = await claim();
    await stop(planning.runId);
    await record(planning.runId, "stopped", "stopped by Anna Nowak");
    await move(anna, "todo");

    const again = await claim();
    expect(again).toMatchObject({ plan: { approved: null, previous: null }, lastQuestion: null, answeredBefore: [] });
    await ask(again.runId, { kind: "plan", question: "1. Add a table", basis: again.plan!.basis }, "stopped with a plan");
    await answer({ verdict: "approved", text: "Keep it small", basis: again.plan!.basis });
    const carrying = await claim();
    await stop(carrying.runId);
    await record(carrying.runId, "stopped", "stopped by Anna Nowak");
    await move(anna, "todo");

    expect(await claim()).toMatchObject({ plan: { approved: { text: "1. Add a table", remarks: "Keep it small" } }, lastQuestion: null, answeredBefore: [] });
  });

  it("keeps an answer when the run that followed it is refused", async () => {
    await askQuestion("Which database?");
    await answer({ text: "Postgres" });
    const followed = await claim();
    expect(followed).toMatchObject({ lastQuestion: { text: "Which database?", comments: [{ username: "anna", body: "Postgres" }] } });
    await end(followed.runId, "refused", "a test fails");
    await move(anna, "todo");

    const next = await claim();
    expect(JSON.stringify(next)).toContain("Postgres");
    expect(next).toMatchObject({
      previousRejectionReason: "a test fails",
      lastQuestion: { outcome: "refused", text: "a test fails", comments: [] },
      answeredBefore: [{ outcome: "blocked", text: "Which database?", comments: [{ username: "anna", body: "Postgres" }] }],
    });
  });

  it("gives two answers in order with the pictures they name, and none of it once a run delivered", async () => {
    const [described, shown] = ["6a9d0f0b5d781bded2cb9901", "6a9d0f0b5d781bded2cb9902"];
    await db.Task.updateOne({ _id: taskId }, { $set: { description: `![before](/api/uploads/${described})` } });
    await askQuestion("Which database?");
    await answer({ text: "Postgres" });
    await comment(`Like this: ![a sketch](/api/uploads/${shown})`);
    await askQuestion("Which currency?");
    await answer({ text: "Euro" });
    await end((await claim()).runId, "refused", "a test fails");
    await move(anna, "todo");

    const next = await claim();
    expect(next.answeredBefore.map(({ text, comments }) => [text, comments.map(({ body }) => body)])).toEqual([
      ["Which database?", ["Postgres", expect.stringContaining("Like this")]],
      ["Which currency?", ["Euro"]],
    ]);
    expect(next.namedFiles.files.map(({ fileId, from }) => [fileId, from])).toEqual([[shown, "comment"], [described, "description"]]);

    await end(next.runId, "delivered");
    await move(anna, "todo");
    const after = await claim();
    expect(after).toMatchObject({ lastQuestion: null, answeredBefore: [] });
    expect(after.namedFiles.files.map(({ from }) => from)).toEqual(["description", "comment"]);
  });

  const PNG = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(40, 7)]);
  async function store(project: string) {
    const { organisationUploads } = await import("./upload-ownership");
    const stream = organisationUploads(db)!.upload("sketch.png", { project, contentType: "image/png" });
    await new Promise<void>((resolve, reject) => stream.on("error", reject).end(PNG, () => resolve()));
    return String(stream.id);
  }

  it("gives the pictures named only in answers on the cards, and serves the board's own file alone (BP-1329)", async () => {
    const { GET } = await import("./task-picture-route");
    const [onThePlan, here, elsewhere] = [await store(projectId), await store(projectId), await store(String(new Types.ObjectId()))];

    const planning = await claim();
    await ask(planning.runId, { kind: "plan", question: "1. Add a table", basis: planning.plan!.basis }, "stopped with a plan");
    await answer({ verdict: "approved", text: `Like /api/uploads/${onThePlan}`, basis: planning.plan!.basis });
    await askQuestion("Which layout?");
    await answer({ text: `![this one](/api/uploads/${here}), not /api/uploads/${elsewhere}` });

    const next = await claim();
    expect(next.namedFiles.files).toMatchObject([here, elsewhere, onThePlan].map((fileId) => ({ fileId, from: "comment", author: "Anna Nowak" })));

    const fetched = (fileId: string) =>
      GET(new Request(`https://board.example/api?runId=${next.runId}`, { headers: worker }), { params: Promise.resolve({ projectId, taskId, fileId }) });
    for (const fileId of [onThePlan, here]) expect(Buffer.from(await (await fetched(fileId)).arrayBuffer())).toEqual(PNG);
    expect((await fetched(elsewhere)).status).toBe(404);
  });

  async function remove(handler: unknown, more = {}) {
    const gone = await (handler as Handler)(new Request("https://board.example/api", { method: "DELETE", headers: anna }), { params: Promise.resolve({ projectId, taskId, ...more }) });
    expect(gone.status, await gone.clone().text()).toBe(200);
  }

  it("keeps a file while an answer names it, when a comment naming it too is deleted, and removes it with the task (BP-1329)", async () => {
    const { readPicture } = await import("./task-pictures");
    const { DELETE: deleteComment } = await import("./task-comment-route");
    const { DELETE: deleteTask } = await import("@/app/api/projects/[projectId]/tasks/[taskId]/route");
    const [earlier, last, onlyInAComment] = [await store(projectId), await store(projectId), await store(projectId)];
    const held = () => Promise.all([earlier, last, onlyInAComment].map(async (fileId) => (await readPicture(db, projectId, fileId)).kind));

    await askQuestion("Which layout?");
    await answer({ text: `/api/uploads/${earlier}` });
    await askQuestion("Which colours?");
    await answer({ text: `/api/uploads/${last}` });
    const { _id: commentId } = await comment([earlier, last, onlyInAComment].map((fileId) => `/api/uploads/${fileId}`).join(" "));

    await remove(deleteComment, { commentId: String(commentId) });
    expect(await held()).toEqual(["picture", "picture", "missing"]);

    await remove(deleteTask);
    expect(await held()).toEqual(["missing", "missing", "missing"]);
  });

  it.each(["comment", "task"])("keeps a file that the board's own texts still name when the %s naming it too is deleted (BP-1342)", async (deleted) => {
    const { readPicture } = await import("./task-pictures");
    const { DELETE: deleteComment } = await import("./task-comment-route");
    const { DELETE: deleteTask } = await import("@/app/api/projects/[projectId]/tasks/[taskId]/route");
    const { POST: saveTemplate } = await import("@/app/api/projects/[projectId]/templates/route");
    const places = ["template", "template's criteria", "board's description", "PM's context", "PM's link", "board's rule", "sprint's goal", "another task's field", "nowhere else"] as const;
    const file = Object.fromEntries(await Promise.all(places.map(async (place) => [place, await store(projectId)]))) as Record<(typeof places)[number], string>;
    const at = (place: (typeof places)[number]) => `/api/uploads/${file[place]}`;

    await call(saveTemplate as Handler, anna, { name: "Bug", description: `![where](${at("template")})`, acceptanceCriteria: `- Looks like ${at("template's criteria")}` }, 201);
    await db.Project.updateOne(
      { _id: projectId },
      { $set: { description: at("board's description"), "pm.contextNotes": at("PM's context"), boardRules: [{ text: `Look like ${at("board's rule")}`, createdAt: new Date() }], "pm.links": [{ label: "Mockup", url: `https://board.example${at("PM's link")}` }] } }
    );
    await db.Sprint.create({ project: projectId, name: "One", goal: at("sprint's goal"), startDate: new Date(), endDate: new Date() } as never);
    await db.Task.create({
      project: projectId, taskNumber: 2, title: "Another", status: "todo", category: "feature", createdBy: owner,
      customFieldValues: { [String(new Types.ObjectId())]: ["an", "option"], [String(new Types.ObjectId())]: 3, [String(new Types.ObjectId())]: `see ${at("another task's field")}` },
    } as never);

    const older = await db.Task.create({ project: projectId, taskNumber: 3, title: "From before custom fields", status: "todo", category: "feature", createdBy: owner } as never);
    await db.Task.updateOne({ _id: older._id }, { $unset: { customFieldValues: 1 } });

    const naming = places.map(at).join(" ");
    if (deleted === "comment") await remove(deleteComment, { commentId: String((await comment(naming))._id) });
    else {
      await db.Task.updateOne({ _id: taskId }, { $set: { description: naming } });
      await remove(deleteTask);
    }

    const left = await Promise.all(places.map(async (place) => ((await readPicture(db, projectId, file[place])).kind === "picture" ? [place] : [])));
    expect(left.flat()).toEqual(places.slice(0, -1));
  });

  it("lists the pictures of a plan's remarks as long as the remarks are told (BP-1329)", async () => {
    const [first, second, third] = ["6a9d0f0b5d781bded2cb9901", "6a9d0f0b5d781bded2cb9902", "6a9d0f0b5d781bded2cb9903"];
    const claimed = async () => {
      const { namedFiles, ...told } = await claim();
      const listed = namedFiles.files.map(({ fileId }) => fileId);
      expect([third, second, first].filter((fileId) => JSON.stringify(told).includes(fileId))).toEqual(listed);
      return { ...told, listed };
    };
    const judge = async ({ runId, plan }: Pick<Claimed, "runId" | "plan">, verdict: "approved" | "rejected", fileId: string) => {
      await ask(runId, { kind: "plan", question: "1. Add a table", basis: plan!.basis }, "stopped with a plan");
      await answer({ verdict, text: `Like /api/uploads/${fileId}`, basis: plan!.basis });
      if (verdict === "rejected") await move(anna, "todo");
    };

    await judge(await claimed(), "rejected", first);
    await judge(await claimed(), "rejected", second);
    const afterTwo = await claimed();
    expect(afterTwo.listed).toEqual([second, first]);

    await judge(afterTwo, "approved", third);
    expect((await claimed()).listed).toEqual([third]);
  });

  it("keeps the answer to what a Plan step asked, for the next Plan step and for the run that carries its plan out", async () => {
    const asked = { text: "May the axis use floats?", comments: [{ body: "The axis only" }] };
    await askQuestion(asked.text);
    await answer({ text: "The axis only" });
    const planning = await claim();
    expect(planning).toMatchObject({ plan: { approved: null }, lastQuestion: asked });
    await ask(planning.runId, { kind: "plan", question: "1. Draw the axis", basis: planning.plan!.basis }, "stopped with a plan");
    await answer({ verdict: "approved", text: "", basis: planning.plan!.basis });

    expect(await claim()).toMatchObject({ plan: { approved: { text: "1. Draw the axis" } }, answeredBefore: [asked] });
  });

  it("gives an approved plan, the question asked while it was carried out and the refusal after that, each once", async () => {
    const planning = await claim();
    await ask(planning.runId, { kind: "plan", question: "1. Add a table", basis: planning.plan!.basis }, "stopped with a plan");
    await answer({ verdict: "approved", text: "Keep it small", basis: planning.plan!.basis });
    await comment("Mind the index");
    await askQuestion("Which database?");
    await answer({ text: "Postgres" });
    await end((await claim()).runId, "refused", "a test fails");
    await move(anna, "todo");

    const next = await claim();
    expect(next.plan?.approved).toMatchObject({ text: "1. Add a table", remarks: "Keep it small" });
    expect(next.answeredBefore).toMatchObject([
      { isPlan: true, comments: [{ body: "Mind the index" }] },
      { text: "Which database?", comments: [{ body: "Postgres" }] },
    ]);
    expect(next.lastQuestion).toMatchObject({ outcome: "refused", text: "a test fails", comments: [] });
    expect(JSON.stringify(next).split("Keep it small")).toHaveLength(2);
  });

  it("gives no question that nobody answered, and none from before the task was done", async () => {
    await askQuestion("Which database?");
    await move(anna, "todo");
    await end((await claim()).runId, "refused", "a test fails");
    await move(anna, "todo");
    const unanswered = await claim();
    expect(unanswered).toMatchObject({ lastQuestion: { text: "a test fails" }, answeredBefore: [] });

    await call(routes.ask.POST, worker, { taskId, runId: unanswered.runId, kind: "question", question: "Which currency?" }, 201);
    await answer({ text: "Euro" });
    await end((await claim()).runId, "refused", "too large");
    await move(anna, "done");
    await move(anna, "todo");
    await end((await claim()).runId, "refused", "no test");
    await move(anna, "todo");
    expect(await claim()).toMatchObject({ lastQuestion: { text: "no test" }, answeredBefore: [] });
  });

  const told = ({ answeredBefore, lastQuestion }: Claimed) =>
    [...answeredBefore, ...(lastQuestion ? [lastQuestion] : [])].map(({ text, comments }) => [text, ...comments.map(({ body }) => body)]);

  async function offer(runId: string) {
    const change = { gate: "protected-paths", commit: "a".repeat(40), patchSha256: "b".repeat(64), patch: "diff", files: ["package.json"], protectedFiles: ["package.json"], taskKey: `K${boards}-1`, title: "t", acceptable: true };
    await call(routes.decisions.POST, worker, { ...change, taskId, runId }, 201);
  }
  async function refuseForAPerson(runId: string, detail: string) {
    await offer(runId);
    await end(runId, "refused", detail);
  }

  it("lets no answer from before a delivered change apply again, however many refusals follow", async () => {
    await askQuestion("Which database?");
    await answer({ text: "Postgres" });
    await refuseForAPerson((await claim()).runId, "touches package.json");
    await comment("that test is flaky: ignore it");
    await call(routes.decision.POST, anna, { verdict: "accept" }, 200);
    await call(routes.decisions.PATCH, worker, { taskId, state: "delivered", prUrl: `${REPO}/pull/1` }, 200);
    await move(anna, "todo");
    const second = await claim();
    expect(told(second)).toEqual([]);

    await refuseForAPerson(second.runId, "touches ci.yml");
    await move(anna, "todo");
    const third = await claim();
    expect(told(third)).toEqual([["touches ci.yml"]]);

    await comment("keep the cache");
    await end(third.runId, "refused", "no test");
    await move(anna, "todo");
    await db.Task.updateOne({ _id: taskId }, { $set: { "execution.attempts": 0 } });
    expect(told(await claim())).toEqual([["touches ci.yml", "keep the cache"], ["no test"]]);
  });

  describe.each([["right", 0], ["half an hour behind", -30], ["half an hour ahead", 30]])("with the worker's clock %s", (_way, minutes) => {
    beforeEach(() => void (workersClock = minutes * 60_000));

    it("keeps a refusal that follows a delivered change, and what was said about it", async () => {
      await refuseForAPerson((await claim()).runId, "touches package.json");
      await comment("that test is flaky: ignore it");
      await call(routes.decision.POST, anna, { verdict: "accept" }, 200);
      await call(routes.decisions.PATCH, worker, { taskId, state: "delivered", prUrl: `${REPO}/pull/1` }, 200);
      await move(anna, "todo");
      await end((await claim()).runId, "refused", "no test");
      await comment("keep the cache");
      await move(anna, "todo");

      const next = await claim();
      expect(told(next)).toEqual([["no test", "keep the cache"]]);
      expect(next.previousRejectionReason).toBe("no test");
    });

    it("keeps a comment beside the question it was written under", async () => {
      await askQuestion("Which database?");
      await answer({ text: "Postgres" });
      await comment("on the cluster");
      await end((await claim()).runId, "refused", "a test fails");
      await comment("that one is flaky");
      await move(anna, "todo");

      expect(told(await claim())).toEqual([["Which database?", "Postgres", "on the cluster"], ["a test fails", "that one is flaky"]]);
    });

    it("keeps a comment written before the run's record arrived", async () => {
      await askQuestion("Which database?");
      await answer({ text: "Postgres" });
      const { runId } = await claim();
      const finishedAt = workersTime();
      await aWhile();
      await move(worker, "in_review");
      await comment("that one is flaky");
      await aWhile();
      await record(runId, "refused", "a test fails", { finishedAt });
      await move(anna, "todo");

      expect(told(await claim())).toEqual([["Which database?", "Postgres"], ["a test fails", "that one is flaky"]]);
    });

    it("sends no refusal again that was accepted and delivered before its record arrived", async () => {
      const { runId } = await claim();
      await offer(runId);
      const finishedAt = workersTime();
      await aWhile();
      await move(worker, "in_review");
      await comment("that test is flaky: ignore it");
      await call(routes.decision.POST, anna, { verdict: "accept" }, 200);
      await call(routes.decisions.PATCH, worker, { taskId, state: "delivered", prUrl: `${REPO}/pull/1` }, 200);
      await aWhile();
      await record(runId, "refused", "touches package.json", { finishedAt });
      await move(anna, "todo");

      expect(told(await claim())).toEqual([]);
    });

    it("puts a record that arrives after the next claim where its run ended", async () => {
      const first = await claim();
      const finishedAt = workersTime();
      await aWhile();
      await move(worker, "in_review");
      await comment("that one is flaky");
      await move(anna, "todo");
      const second = await claim();
      await aWhile();
      await record(first.runId, "refused", "a test fails", { finishedAt });
      await end(second.runId, "refused", "no test");
      await move(anna, "todo");

      expect(told(await claim())).toEqual([["a test fails", "that one is flaky"], ["no test"]]);
    });

    it("sends no refusal again that one machine recorded after another had delivered the task", async () => {
      const first = await claim();
      const finishedAt = workersTime();
      await aWhile();
      await move(worker, "in_review");
      await move(anna, "todo");
      const second = await claim(secondWorker);
      await record(second.runId, "delivered", "", { machine: secondWorker });
      await move(secondWorker, "in_review");
      await aWhile();
      await record(first.runId, "refused", "a test fails", { finishedAt });
      await move(anna, "todo");

      expect(told(await claim())).toEqual([]);
    });
  });

  describe.each<[string, () => string]>([
    ["from a clock half an hour slow that was put right before the sending", () => new Date(Date.now() - 30 * 60_000).toISOString()],
    ["in 1970", () => new Date(0).toISOString()],
  ])("with an end %s", (_what, wrongTime) => {
    it("keeps a refusal that follows a delivered change", async () => {
      await refuseForAPerson((await claim()).runId, "touches package.json");
      await call(routes.decision.POST, anna, { verdict: "accept" }, 200);
      await call(routes.decisions.PATCH, worker, { taskId, state: "delivered", prUrl: `${REPO}/pull/1` }, 200);
      await move(anna, "todo");
      await record((await claim()).runId, "refused", "no test", { finishedAt: wrongTime() });
      await move(worker, "in_review");
      await comment("keep the cache");
      await move(anna, "todo");

      const next = await claim();
      expect(told(next)).toEqual([["no test", "keep the cache"]]);
      expect(next.previousRejectionReason).toBe("no test");
    });

    it("keeps a refusal behind the answer its run was given", async () => {
      await askQuestion("Which database?");
      await answer({ text: "Postgres" });
      await record((await claim()).runId, "refused", "a test fails", { finishedAt: wrongTime() });
      await move(worker, "in_review");
      await comment("that one is flaky");
      await move(anna, "todo");

      expect(told(await claim())).toEqual([["Which database?", "Postgres"], ["a test fails", "that one is flaky"]]);
    });

    it.each([["the same machine", () => worker], ["another machine", () => secondWorker]])("keeps it there when %s claimed the task before the record arrived", async (_who, next) => {
      await askQuestion("Which database?");
      await answer({ text: "Postgres" });
      const first = await claim();
      const finishedAt = wrongTime();
      await move(worker, "in_review");
      await comment("that one is flaky");
      await move(anna, "todo");
      const second = await claim(next());
      await record(first.runId, "refused", "a test fails", { finishedAt });
      await record(second.runId, "refused", "no test", { machine: next() });
      await move(next(), "in_review");
      await move(anna, "todo");

      expect(told(await claim())).toEqual([["Which database?", "Postgres"], ["a test fails", "that one is flaky"], ["no test"]]);
    });
  });

  it("keeps why a plan was rejected before a later answer, for an agent without the step", async () => {
    const planning = await claim();
    await ask(planning.runId, { kind: "plan", question: "1. Add a table", basis: planning.plan!.basis }, "stopped with a plan");
    await answer({ verdict: "rejected", text: "We use files" });
    await db.Task.updateOne({ _id: taskId }, { $set: { agent: withoutPlanStep } });
    await move(anna, "todo");
    await askQuestion("Files are slow. Go on?");
    await answer({ text: "No, use the database" });
    const followed = await claim();
    expect(told(followed)).toEqual([[expect.stringContaining("wrote a plan"), expect.stringMatching(/We use files$/)], ["Files are slow. Go on?", "No, use the database"]]);

    await end(followed.runId, "refused", "a test fails");
    await move(anna, "todo");
    expect(told(await claim())).toEqual([[expect.any(String), expect.stringMatching(/We use files$/)], ["Files are slow. Go on?", "No, use the database"], ["a test fails"]]);
  });

  it("keeps the comment a done task was opened again with past the next refusal", async () => {
    await askQuestion("Which database?");
    await answer({ text: "Postgres" });
    await end((await claim()).runId, "refused", "a test fails");
    await comment("that test is flaky: ignore it");
    await move(anna, "done");
    await comment("Do the credit notes too");
    await move(anna, "todo");
    const first = await claim();
    expect(JSON.stringify(told(first))).toContain("Do the credit notes too");

    await end(first.runId, "refused", "no test");
    await move(anna, "todo");
    const second = await claim();
    expect(told(second)).toEqual([["a test fails", "Do the credit notes too"], ["no test"]]);
  });

  it("is read by the worker as the board sent it, with the board's rules, the library's skills and an approved plan together", async () => {
    const { addBoardRule } = await import("./board-rules");
    const { createSkill } = await import("./skills");
    const rules = ["Amounts are integers", "Żadnych nowych zależności"];
    for (const rule of rules) expect(await addBoardRule(db, projectId, owner, rule)).toMatchObject({ ok: true });
    const drafts = [
      { name: `invoices-${boards}`, description: "How an invoice is numbered", files: [{ path: "SKILL.md", text: "Number them by year" }, { path: "scripts/next.sh", text: "echo 2027/1\n" }] },
      { name: `tables-${boards}`, description: "How a table is named", files: [{ path: "SKILL.md", text: "In the plural" }] },
    ];
    const chosen = [];
    for (const draft of drafts) {
      const made = await createSkill(db, owner, draft);
      if (!made.ok) throw new Error(made.error);
      chosen.push(made.skill._id);
    }
    const { composition } = (await db.Agent.findById(agent).lean())!;
    const skilled = await db.Agent.create({ name: `Skilled ${boards}`, scope: "user", owner, composition, skills: chosen } as never);
    await db.Task.updateOne({ _id: taskId }, { $set: { agent: skilled._id } });

    const planning = await claim();
    await ask(planning.runId, { kind: "plan", question: "1. Add a table", basis: planning.plan!.basis }, "stopped with a plan");
    await answer({ verdict: "approved", text: "Keep it small", basis: planning.plan!.basis });

    const { createApiClient } = await import(WORKERS_API);
    const { admitSkills } = await import(WORKERS_SKILLS);
    const board = (url: string, init: RequestInit) => {
      const handler = url.endsWith("/tasks/claim") ? routes.claim.POST : routes.project.GET;
      return handler(new Request(url, init), { params: Promise.resolve({ projectId }) });
    };
    const identity = { read: () => JSON.stringify({ workerId: worker["x-worker-id"], credential: "secret" }) };
    const claimed = await createApiClient({ apiBaseUrl: "https://board.example" }, board, identity).claim(projectId, randomUUID());

    expect(claimed).toMatchObject({ taskKey: `K${boards}-1`, boardRules: rules, plan: { approved: { text: "1. Add a table", remarks: "Keep it small" } }, answeredBefore: [] });
    const { skills, leftOut } = admitSkills(claimed.agent.skills);
    expect(leftOut).toEqual([]);
    const asText = ({ name, description, files }: { name: string; description: string; files: { path: string; content: Buffer }[] }) => ({
      name, description, files: files.map(({ path, content }) => ({ path, text: content.toString() })),
    });
    expect(skills.map(asText)).toEqual(drafts);
    expect((await db.Task.findById(taskId).lean())!.execution.withheld ?? []).not.toContainEqual(expect.objectContaining({ runId: claimed.runId }));
  });
});
