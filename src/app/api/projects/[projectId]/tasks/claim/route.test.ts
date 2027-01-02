import { describe, it, expect, vi, beforeEach } from "vitest";
import { BoardCannotClaim } from "@/lib/claim-refusal";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";

const verifyWorkerCredential = vi.fn();
const verdictFor = vi.fn();
const claimNextTask = vi.fn();
const releaseExpiredTasks = vi.fn();
const resolveProjectId = vi.fn();

const projectFindOne = vi.fn();
const projectSelect = vi.fn();
const workerFindOthers = vi.fn();

const raiseBoardVersion = vi.hoisted(() => vi.fn());
vi.mock("@/lib/board-version", () => ({ raiseBoardVersion }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/models/project", () => ({
  Project: { findOne: () => ({ select: (fields: string) => (projectSelect(fields), { lean: projectFindOne }) }) },
}));
vi.mock("@/models/worker", () => ({
  Worker: { find: () => ({ select: workerFindOthers }) },
}));
const ownerReachableProjectIds = vi.fn();
// Which machines take work now is worker-service.test.ts's subject
const liveMachinesFor = vi.fn();
vi.mock("@/lib/worker-service", () => ({
  verifyWorkerCredential,
  verdictFor,
  ownerReachableProjectIds,
  liveMachinesFor,
  PROTOCOL_VERSION: 1,
}));
const releaseTask = vi.fn();
vi.mock("@/lib/task-service", () => ({ claimNextTask, releaseExpiredTasks, releaseTask }));
// What the last question is, and whose comments answer it, is editor-comments.test.ts's subject
const lastQuestionOf = vi.fn();
const answeredBeforeOf = vi.fn();
const stopsSinceDelivery = vi.fn();
const STOPS = { stops: [], doneAt: null };
vi.mock("@/lib/last-question", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/last-question")>()), lastQuestionOf, answeredBeforeOf, stopsSinceDelivery }));
// Who may read what of it is task-context.test.ts's subject
const taskContextOf = vi.fn();
vi.mock("@/lib/task-context", () => ({ taskContextOf }));
// Which files a task names is task-pictures.test.ts's subject
const filesNamedBy = vi.fn();
vi.mock("@/lib/task-pictures", () => ({ filesNamedBy }));
// Which agent a project resolves to is agent-snapshot.test.ts's subject. What matters here is the
// branch where it resolves to none, which no test reached while this always succeeded.
const snapshotFor = vi.fn(async () => ({ agentId: "a1", name: "Default", sequence: [] as unknown[] }));
vi.mock("@/lib/agent-snapshot", () => ({ snapshotFor }));
// What of it is kept is agent-skills.test.ts's subject
const keepWithheld = vi.fn(async (..._args: unknown[]) => {});
vi.mock("@/lib/agent-skills", () => ({ keepWithheld }));
// Which agents a machine cannot run is agent-providers.test.ts's subject; here it is what the claim is told
const agentsBeyond = vi.fn(async (..._args: unknown[]): Promise<string[]> => []);
vi.mock("@/lib/agent-providers", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/agent-providers")>()), agentsBeyond }));
const agentsWithGates = vi.fn(async (..._args: unknown[]): Promise<string[]> => []);
vi.mock("@/lib/command-gates", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/command-gates")>()), agentsWithGates }));
// What a plan says is task-plan.test.ts's subject
const agentsThatPlan = vi.fn(async (..._args: unknown[]): Promise<string[]> => []);
const claimedPlanOf = vi.fn();
vi.mock("@/lib/task-plan", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/task-plan")>()), agentsThatPlan, claimedPlanOf }));
// What is sent back, and to which pull request, is task-send-back.integration.test.ts's subject
const tasksToContinue = vi.fn(async (..._args: unknown[]): Promise<string[]> => []);
const everSentBack = vi.fn(async (..._args: unknown[]) => false);
vi.mock("@/lib/task-send-back", () => ({ tasksToContinue, everSentBack }));
vi.mock("@/lib/middleware", async () => {
  const { scopedToDefaultOrganisation } = await vi.importActual<typeof import("@/lib/db-scope")>("@/lib/db-scope");
  return {
    resolveProjectId,
    protocolOf: (r: Request) => Number(r.headers.get("x-cp-protocol") ?? NaN),
    withWorker:
      (handler: (req: Request, ctx: unknown) => Promise<Response>) =>
      async (req: Request, ctx: { params: Promise<Record<string, string>> }) => {
        const auth = req.headers.get("authorization") ?? "";
        const id = req.headers.get("x-worker-id") ?? "";
        if (!auth.startsWith("Bearer ") || !id) {
          return new Response(JSON.stringify({ error: "Worker credential required" }), { status: 401 });
        }
        const worker = await verifyWorkerCredential(id, auth.slice(7));
        if (!worker) return new Response("{}", { status: 401 });
        return handler(req, { ...ctx, worker, db: scopedToDefaultOrganisation() });
      },
  };
});

const claimingMachineIds = vi.fn();
vi.mock("@/lib/machine-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/machine-limit")>();
  return { ...actual, claimingMachineIds };
});

const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { POST } = await import("./route");

const OID = "69a52e3b399b27d3cbb2c5a5";
// Deliberately not OID: the machine's id and its owner's are two different people's answers, and a
// fixture sharing one cannot tell "asked on behalf of the owner" from "asked on behalf of itself"
const OWNER = "69a52e3b399b27d3cbb2c5b7";

function request(headers: Record<string, string>, body: unknown = { runId: "run-1" }) {
  return new Request("http://localhost/api/projects/CP/tasks/claim", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

const authed = {
  authorization: "Bearer cpw_secret",
  "x-worker-id": OID,
  "x-cp-protocol": "1",
};

// What claimNextTask actually returns: a hydrated Mongoose document. Its fields are prototype
// getters, so a property read finds them and a spread does not — which is precisely the difference
// that let this route ship a body with every field one level down under `_doc`. A plain object
// here cannot catch that, so this fixture mimics the real shape rather than the convenient one.
function hydrated(fields: Record<string, unknown>) {
  const doc: Record<string, unknown> = {
    $__: {},
    $isNew: false,
    _doc: fields,
    toJSON: () => ({ ...fields }),
  };
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(doc, key, { get: () => value, enumerable: false });
  }
  return doc;
}

beforeEach(() => {
  vi.clearAllMocks();
  projectFindOne.mockResolvedValue({ _id: "p1", githubRepo: "owner/repo", worker: { enabled: true } });
  workerFindOthers.mockResolvedValue([]);
  resolveProjectId.mockResolvedValue(OID);
  verifyWorkerCredential.mockResolvedValue({ _id: OID, assignments: [] });
  verdictFor.mockReturnValue({ ok: true });
  ownerReachableProjectIds.mockResolvedValue(["p1"]);
  liveMachinesFor.mockReturnValue([]);
  claimNextTask.mockResolvedValue(hydrated({ _id: "t1", taskNumber: 1 }));
  snapshotFor.mockResolvedValue({ agentId: "a1", name: "Default", sequence: [] });
  releaseExpiredTasks.mockResolvedValue(0);
  releaseTask.mockResolvedValue(undefined);
  lastQuestionOf.mockResolvedValue(null);
  answeredBeforeOf.mockResolvedValue([]);
  stopsSinceDelivery.mockResolvedValue(STOPS);
  taskContextOf.mockResolvedValue(null);
  filesNamedBy.mockResolvedValue({ files: [], more: false });
  claimingMachineIds.mockResolvedValue(null);
  agentsBeyond.mockResolvedValue([]);
  agentsWithGates.mockResolvedValue([]);
  agentsThatPlan.mockResolvedValue([]);
  tasksToContinue.mockResolvedValue([]);
  everSentBack.mockResolvedValue(false);
  claimedPlanOf.mockResolvedValue({ basis: "b", approved: null, previous: null });
});

// BP-989
describe("POST /tasks/claim on a Free organisation past its one machine", () => {
  const ctx = { params: Promise.resolve({ projectId: "CP" }) };

  // 409 is the refusal a worker says once and shows in the menubar app; a 403 it logs as a broken cycle every poll
  it("refuses a machine the limit leaves out with 409 and what to do, and claims nothing", async () => {
    verifyWorkerCredential.mockResolvedValue({ _id: OID, enabled: true, owner: OWNER });
    claimingMachineIds.mockResolvedValue(new Set(["69a52e3b399b27d3cbb2c5ff"]));

    const response = await POST(request(authed), ctx);

    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe(
      "The Free plan runs one machine per organisation, and another one was connected first. Upgrade to Pro, or have an admin switch the other machine off in Settings → Workers, for this one to take work."
    );
    expect(claimNextTask).not.toHaveBeenCalled();
  });

  it("claims for the first connected machine, as the control", async () => {
    verifyWorkerCredential.mockResolvedValue({ _id: OID, enabled: true, owner: OWNER });
    claimingMachineIds.mockResolvedValue(new Set([OID]));

    expect((await POST(request(authed), ctx)).status).toBe(200);
    expect(claimNextTask).toHaveBeenCalled();
  });
});

describe("POST /tasks/claim", () => {
  it("refuses a request with no worker credential", async () => {
    const response = await POST(request({}), { params: Promise.resolve({ projectId: "CP" }) });

    expect(response.status).toBe(401);
    expect(claimNextTask).not.toHaveBeenCalled();
  });

  // BP-1268
  it("names the owner's other machines that would take the work now, and nobody else's", async () => {
    verifyWorkerCredential.mockResolvedValue({ _id: OID, owner: OWNER, assignments: [] });
    const claiming = new Set([OID, "m-live", "m-stale"]);
    claimingMachineIds.mockResolvedValue(claiming);
    const mine = [{ _id: "m-live", owner: OWNER }, { _id: "m-stale", owner: { _id: OWNER } }];
    workerFindOthers.mockResolvedValue([...mine, { _id: "m-hers", owner: "u2" }, { _id: "m-nobodys" }]);
    liveMachinesFor.mockReturnValue([mine[0]]);

    await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(liveMachinesFor).toHaveBeenCalledWith(mine, expect.objectContaining({ _id: "p1" }), expect.any(Date), claiming);
    expect(claimNextTask.mock.calls[0][7]).toEqual(["m-live"]);
  });

  // The control this whole plan exists for: it must hold on the polling path, with SSE gone
  it("refuses a locked worker even though its credential is valid", async () => {
    verdictFor.mockReturnValue({ ok: false, reason: "this worker is locked by the instance" });

    const response = await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(response.status).toBe(403);
    expect(claimNextTask).not.toHaveBeenCalled();
  });

  it("claims as the worker the credential identifies, not a body field", async () => {
    await POST(request(authed, { runId: "run-1", workerId: "someone-else" }), {
      params: Promise.resolve({ projectId: "CP" }),
    });

    expect(claimNextTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, OID, "run-1", null, null, [], [], []);
  });

  /**
   * The claim and the snapshot must be asked the SAME question. `claimNextTask` matches a task the
   * owner handed themselves, and `snapshotFor` then refuses a personal agent that is not that
   * person's — a defence in depth that holds however the document reached the database, which is
   * what a rule enforced in every writer cannot promise.
   */
  it("resolves the agent on behalf of the machine's owner, not the machine", async () => {
    verifyWorkerCredential.mockResolvedValue({ _id: OID, owner: OWNER, assignments: [] });

    await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(claimNextTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, OID, "run-1", OWNER, null, [], [], []);
    expect(snapshotFor).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, undefined, OWNER, { withSkills: false });
  });

  // The fleet route populates `owner`, and String() on a populated document is its inspect output —
  // which claimNextTask answers by claiming nothing at all, silently, for the whole fleet
  it("reads the id out of a populated owner before either call sees it", async () => {
    verifyWorkerCredential.mockResolvedValue({
      _id: OID,
      owner: { _id: OWNER, username: "kasia" },
      assignments: [],
    });

    await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(claimNextTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, OID, "run-1", OWNER, null, [], [], []);
    expect(snapshotFor).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, undefined, OWNER, { withSkills: false });
  });

  it("resolves a project key before asking the verdict or the claim", async () => {
    await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(resolveProjectId).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "CP");
    // The verdict now decides against the project itself, since assignment is the project being
    // enabled and this machine reporting a checkout of its repository
    expect(verdictFor.mock.calls[0][1]).toMatchObject({ worker: { enabled: true } });
  });

  // Otherwise locking the only worker of a project also stops the queue healing itself
  it("tells open boards of a claim, of a task given back and of expired leases, and of no empty poll (BP-1248)", async () => {
    const claim = async () => {
      raiseBoardVersion.mockClear();
      await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });
      return raiseBoardVersion.mock.calls;
    };
    const raise = [scopedToDefaultOrganisation(), OID];
    expect(await claim()).toEqual([raise]);

    snapshotFor.mockResolvedValue(null as never);
    expect(await claim()).toEqual([raise, raise]);

    claimNextTask.mockResolvedValue(null);
    expect(await claim()).toEqual([]);

    releaseExpiredTasks.mockResolvedValue(2);
    expect(await claim()).toEqual([raise]);

    releaseExpiredTasks.mockRejectedValue(new Error("after the first of two"));
    expect(await claim()).toEqual([raise]);
  });

  it("frees expired leases before the verdict can refuse the caller", async () => {
    verdictFor.mockReturnValue({ ok: false, reason: "locked" });

    await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(releaseExpiredTasks).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID);
  });

  // The worker reads taskNumber, _id and checklist off the top level of this body. Nothing asserted
  // the body's shape, so the route could — and did — nest every field under `_doc` unnoticed.
  it("sends the task's own fields at the top level, beside the agent", async () => {
    const response = await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });
    const body = await response.json();

    expect(body).toMatchObject({ _id: "t1", taskNumber: 1 });
    expect(body.agent).toMatchObject({ agentId: "a1", name: "Default" });
    expect(body._doc).toBeUndefined();
  });

  // BP-289, BP-1266: what stopped the task last, and what people answered, travel with the claim
  describe("what stopped the task last", () => {
    const claimed = async () => (await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) })).json();
    const question = (outcome: "blocked" | "refused", text: string) => ({
      outcome,
      text,
      askedAt: new Date("2027-01-01T10:00:00Z"),
      comments: [{ author: "Anna", username: "anna", body: "Postgres", createdAt: new Date("2027-01-01T11:00:00Z") }],
      olderLeftOut: false,
    });

    it("is absent, and the reason empty, when nothing stopped it", async () => {
      expect(await claimed()).toMatchObject({ previousRejectionReason: "", lastQuestion: null });
    });

    it("carries a question and its answers in a field of its own, never as a rejection", async () => {
      lastQuestionOf.mockResolvedValue(question("blocked", "Which database?"));

      const body = await claimed();

      expect(body.previousRejectionReason).toBe("");
      expect(body.lastQuestion).toEqual(JSON.parse(JSON.stringify(question("blocked", "Which database?"))));
    });

    it("carries a refusal both ways, since the worker compares the bare reason with its next one", async () => {
      lastQuestionOf.mockResolvedValue(question("refused", "the diff touched auth.ts with no accompanying test"));

      expect(await claimed()).toMatchObject({
        previousRejectionReason: "the diff touched auth.ts with no accompanying test",
        lastQuestion: { outcome: "refused", comments: [{ body: "Postgres" }] },
      });
    });

    it("is empty both ways when the last run was not a rejection but a delivery", async () => {
      const actual = await vi.importActual<typeof import("@/lib/last-question")>("@/lib/last-question");
      const lean = async () => [{ outcome: "delivered", detail: "https://example.test/pr/1", finishedAt: new Date() }];
      const AgentRun = { find: () => ({ sort: () => ({ limit: () => ({ lean }) }) }) };
      const Task = { findOne: () => ({ select: () => ({ lean: async () => ({}) }) }) };
      stopsSinceDelivery.mockImplementation((db, ...ids: [string, string]) => actual.stopsSinceDelivery({ ...db, Task, AgentRun } as never, ...ids));
      lastQuestionOf.mockImplementation(actual.lastQuestionOf);

      expect(await claimed()).toMatchObject({ previousRejectionReason: "", lastQuestion: null });
    });

    it("hands the task over without it when it cannot be read, rather than strand a task it already holds", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      lastQuestionOf.mockRejectedValue(new Error("mongo went away"));

      const response = await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ previousRejectionReason: "", lastQuestion: null, agent: { agentId: "a1" } });
      expect(releaseTask).not.toHaveBeenCalled();
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("Could not read the last question"), expect.any(Error));
      logged.mockRestore();
    });

    // BP-1314
    it("carries what was answered before it beside it, leaving the field an older worker reads as it was", async () => {
      const before = [question("blocked", "Which database?")];
      answeredBeforeOf.mockResolvedValue(before);
      lastQuestionOf.mockResolvedValue({ ...question("refused", "no test"), comments: [] });

      const body = await claimed();

      expect(body).toMatchObject({ previousRejectionReason: "no test", lastQuestion: { outcome: "refused", text: "no test", comments: [] } });
      expect(body.answeredBefore).toEqual(JSON.parse(JSON.stringify(before)));
      expect(answeredBeforeOf).toHaveBeenCalledWith(scopedToDefaultOrganisation(), { projectId: OID, taskId: "t1" }, STOPS);
    });

    it("keeps the newest stop when the earlier answers cannot be read", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      answeredBeforeOf.mockRejectedValue(new Error("mongo went away"));
      lastQuestionOf.mockResolvedValue(question("blocked", "Which database?"));

      expect(await claimed()).toMatchObject({ lastQuestion: { text: "Which database?" }, answeredBefore: [] });
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("Could not read the earlier answers"), expect.any(Error));
      logged.mockRestore();
    });

    it("hands the task over when what stopped it cannot be read at all", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      stopsSinceDelivery.mockRejectedValue(new Error("mongo went away"));

      expect(await claimed()).toMatchObject({ lastQuestion: null, answeredBefore: [], agent: { agentId: "a1" } });
      logged.mockRestore();
    });

    it("hands back, spent, a task that was sent back once when to which pull request cannot be read", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      stopsSinceDelivery.mockRejectedValue(new Error("mongo went away"));
      everSentBack.mockResolvedValue(true);

      expect((await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) })).status).toBe(204);
      expect(releaseTask).toHaveBeenCalledWith(expect.anything(), OID, "t1", expect.objectContaining({ refund: false }));
      logged.mockRestore();
    });

    it("asks about the claimed task on its own board", async () => {
      claimNextTask.mockResolvedValue(hydrated({ _id: "t-specific", taskNumber: 1 }));

      await claimed();

      expect(stopsSinceDelivery).toHaveBeenCalledExactlyOnceWith(scopedToDefaultOrganisation(), OID, "t-specific");
      expect(lastQuestionOf).toHaveBeenCalledWith(scopedToDefaultOrganisation(), { projectId: OID, taskId: "t-specific" }, STOPS);
    });
  });

  // BP-1275
  describe("what the board holds around the task", () => {
    const CONTEXT = { fields: [{ name: "Size", value: "M" }], epic: null, links: [{ kind: "relates", key: "OPS-7" }] };
    const claimed = () => POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    it("travels with the claim, as the machine's owner may read it", async () => {
      verifyWorkerCredential.mockResolvedValue({ _id: OID, owner: { _id: OWNER, username: "kasia" } });
      claimNextTask.mockResolvedValue(hydrated({ _id: "t-specific", taskNumber: 1 }));
      taskContextOf.mockResolvedValue(CONTEXT);

      expect((await (await claimed()).json()).taskContext).toEqual(CONTEXT);
      expect(taskContextOf).toHaveBeenCalledWith(scopedToDefaultOrganisation(), { projectId: OID, taskId: "t-specific", readerId: OWNER });
    });

    it("does not hold the task back when it cannot be read", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      taskContextOf.mockRejectedValue(new Error("mongo went away"));

      const response = await claimed();

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ taskContext: null, agent: { agentId: "a1" } });
      expect(releaseTask).not.toHaveBeenCalled();
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("Could not read what surrounds"), expect.any(Error));
      logged.mockRestore();
    });
  });

  // BP-1287
  describe("the files the task names", () => {
    const NAMED = { files: [{ fileId: "6a9d0f0b5d781bded2cb9901", from: "description" }], more: false };
    const claimed = () => POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    it("travel with the claim", async () => {
      claimNextTask.mockResolvedValue(hydrated({ _id: "t-specific", taskNumber: 1 }));
      filesNamedBy.mockResolvedValue(NAMED);

      expect((await (await claimed()).json()).namedFiles).toEqual(NAMED);
      expect(filesNamedBy).toHaveBeenCalledWith(scopedToDefaultOrganisation(), { projectId: OID, taskId: "t-specific" }, expect.any(Promise));
      expect(await filesNamedBy.mock.calls[0][2]).toBe(STOPS);
    });

    it("do not hold the task back when they cannot be read", async () => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      filesNamedBy.mockRejectedValue(new Error("mongo went away"));

      const response = await claimed();

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ namedFiles: null, agent: { agentId: "a1" } });
      expect(releaseTask).not.toHaveBeenCalled();
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("Could not read which files"), expect.any(Error));
      logged.mockRestore();
    });
  });

  // Holding a task no machine can run parks it behind the two-hour lease. 204 rather than an error
  // because the worker's loop treats a failed claim as a cycle failure and retries every poll —
  // nothing here is claimable until somebody fixes the agent, which is what 204 means.
  it("hands the task back and reports an empty queue when no agent resolves", async () => {
    snapshotFor.mockResolvedValue(null as never);

    const response = await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(response.status).toBe(204);
    expect(releaseTask).toHaveBeenCalled();
  });

  /**
   * BP-358: with the attempt refunded this never terminated. The task went back to the head of the
   * approved column, sorted first again thirty seconds later, and attempts never accumulated — so
   * nothing escalated, nothing was logged, and every other claimable task on the project starved
   * behind it. Spending the attempt bounds it: three cycles, then releaseTask parks it in the
   * escalation column.
   */
  describe("a task naming an agent that resolves to nothing", () => {
    beforeEach(() => {
      snapshotFor.mockResolvedValue(null as never);
    });

    it("spends the attempt rather than refunding it", async () => {
      await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

      expect(releaseTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, "t1", {
        refund: false,
        workerId: OID,
        actorId: null,
      });
    });

    // BP-1045: the row the release writes is authored by the machine, like its claim
    it("hands the machine's own user over as the author of the release row", async () => {
      verifyWorkerCredential.mockResolvedValue({ _id: OID, assignments: [], identity: "u-worker", owner: "u-owner" });

      await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

      expect(releaseTask).toHaveBeenCalledWith(
        scopedToDefaultOrganisation(),
        OID,
        "t1",
        expect.objectContaining({ refund: false, actorId: "u-worker" })
      );
    });

    // Naming the holder, or worker A could park worker B's task in escalation mid-run
    it("names itself as the holder it is releasing on behalf of", async () => {
      await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

      expect(releaseTask.mock.calls[0][3].workerId).toBe(OID);
    });

    // The task moves back a column with a History row and no comment, and no run left to attach an
    // error to, so this is the only record of why
    it("logs the task and the agent that could not be resolved", async () => {
      claimNextTask.mockResolvedValue(hydrated({ _id: "t1", taskNumber: 1, agent: "a-empty" }));
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});

      await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

      expect(logged).toHaveBeenCalledWith(expect.stringContaining("t1"));
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("a-empty"));
      logged.mockRestore();
    });

    // A failed release must not turn a 204 into a 500: the worker retries on its next poll either
    // way, and throwing here would read as the server being down
    it("still answers 204 when the release itself fails", async () => {
      releaseTask.mockRejectedValue(new Error("mongo is having a moment"));
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

      expect(response.status).toBe(204);
      logged.mockRestore();
    });
  });

  it("reports an empty queue as 204", async () => {
    claimNextTask.mockResolvedValue(null);

    const response = await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(response.status).toBe(204);
  });

  // The control above is what this is distinct from: a board that cannot claim at all is not an
  // empty queue, and answering 204 for both left the worker looking idle on a board that was broken
  // (BP-512). The reason travels in the body, because the worker's log is the only place a
  // machine's operator will see it.
  it("says why a board cannot claim at all, rather than reporting an empty queue", async () => {
    claimNextTask.mockRejectedValue(new BoardCannotClaim("active"));

    const response = await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/no column meaning In progress/);
  });

  // Anything else claimNextTask throws is a server fault, and dressing it as a board refusal would
  // hide an outage behind a message telling the operator to edit their columns
  it("does not turn an unrelated failure into a board refusal", async () => {
    claimNextTask.mockRejectedValue(new Error("mongo is having a moment"));

    await expect(
      POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) })
    ).rejects.toThrow("mongo is having a moment");
  });

  it("returns 404 when the project key does not resolve, without claiming", async () => {
    resolveProjectId.mockResolvedValue(null);

    const response = await POST(request(authed), { params: Promise.resolve({ projectId: "nope" }) });

    expect(response.status).toBe(404);
    expect(claimNextTask).not.toHaveBeenCalled();
  });

  it("returns 400 when runId is missing, without claiming", async () => {
    const response = await POST(request(authed, {}), { params: Promise.resolve({ projectId: "CP" }) });

    expect(response.status).toBe(400);
    expect(claimNextTask).not.toHaveBeenCalled();
  });

  it("returns 400 when runId is empty or whitespace, without claiming", async () => {
    for (const runId of ["", "   "]) {
      const response = await POST(request(authed, { runId }), {
        params: Promise.resolve({ projectId: "CP" }),
      });
      expect(response.status).toBe(400);
    }

    expect(claimNextTask).not.toHaveBeenCalled();
  });

  // BP-329. The runId lands in an aggregation `$set`, where a leading `$` is a field path rather
  // than text — so a claim carrying one stored an identity that was not the text sent: nothing at
  // all, or, on a task claimed once before, the previous run's workerId. The write wraps it in
  // `$literal` too; this is the half that refuses to carry it at all.
  it("returns 400 for a runId shaped like an aggregation expression, without claiming", async () => {
    for (const runId of ["$$REMOVE", "$execution.workerId", "$$ROOT", "run.1", "a".repeat(65)]) {
      const response = await POST(request(authed, { runId }), {
        params: Promise.resolve({ projectId: "CP" }),
      });
      expect(response.status, runId).toBe(400);
    }

    expect(claimNextTask).not.toHaveBeenCalled();
  });

  // The control: the shape a worker actually mints is `randomUUID()`, and a validator that refuses
  // that refuses every claim there is
  it("carries the uuid a worker mints straight through to the claim", async () => {
    const runId = "0c8cd177-0341-4880-8bea-490d0c9702a4";
    claimNextTask.mockResolvedValueOnce(null);

    const response = await POST(request(authed, { runId }), {
      params: Promise.resolve({ projectId: "CP" }),
    });

    expect(response.status).toBe(204);
    // The runId's position, not the whole call: what the other arguments carry is every other test
    // in this file's subject
    expect(claimNextTask.mock.calls[0][3]).toBe(runId);
  });

  it("returns 400 when the body is not valid JSON, without claiming", async () => {
    const malformed = new Request("http://localhost/api/projects/CP/tasks/claim", {
      method: "POST",
      headers: { "content-type": "application/json", ...authed },
      body: "{not json",
    });

    const response = await POST(malformed, { params: Promise.resolve({ projectId: "CP" }) });

    expect(response.status).toBe(400);
    expect(claimNextTask).not.toHaveBeenCalled();
  });

  // request.json() resolves a literal `null` body instead of rejecting, so a naive
  // `.catch(() => ({}))` lets `null` straight through to the destructure
  it("returns 400 when the body is the JSON literal null, without claiming", async () => {
    const response = await POST(request(authed, null), { params: Promise.resolve({ projectId: "CP" }) });

    expect(response.status).toBe(400);
    expect(claimNextTask).not.toHaveBeenCalled();
  });
});

// The claim matched on the owner alone since BP-358, so the machine's own identity has no place
// in it: a task assigned to a `worker-<id>` account used to be claimable with no assignedBy check
// at all, and anyone able to reach the API can name that account.
describe("the worker's identity does not decide what is claimed", () => {
  it("claims on the owner, and hands the identity over only as the author of the row", async () => {
    verifyWorkerCredential.mockResolvedValue({
      _id: OID,
      assignments: [],
      identity: "u-worker",
      owner: "u-owner",
    });
    claimNextTask.mockResolvedValue(hydrated({ _id: "t1" }));

    await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    // The owner is what is claimed on. The identity is the sixth argument, who the History row is
    // written as, and nothing in the claim's filter reads it (BP-1045)
    expect(claimNextTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, OID, "run-1", "u-owner", "u-worker", [], [], []);
  });
});

// BP-358: a machine claims its owner's work, so the owner set at enrolment has to reach
// task-service too — without it every claim is refused, owner or not.
describe("the worker's owner travels with the claim", () => {
  // The verdict decides whether this machine may serve the project at all, and since BP-358 that
  // answer comes from the owner's own grants rather than a list stored on the worker. Asserted on
  // the argument, because verdictFor is mocked here and would say ok either way.
  it("hands the verdict what its owner can reach", async () => {
    verifyWorkerCredential.mockResolvedValue({ _id: OID, assignments: [], owner: "u-owner" });
    ownerReachableProjectIds.mockResolvedValue(["p1", "p2"]);

    await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(ownerReachableProjectIds).toHaveBeenCalledWith(
      scopedToDefaultOrganisation(),
      expect.objectContaining({ owner: "u-owner" })
    );
    expect(verdictFor.mock.calls[0][5]).toEqual(["p1", "p2"]);
  });

  // IWorker["owner"] admits a populated document since the fleet route populates it, and
  // String(<document>) yields something that is not an id — which claimNextTask answers by
  // claiming nothing, silently, for every project the fleet serves
  it("reads the id off a populated owner rather than stringifying the document", async () => {
    verifyWorkerCredential.mockResolvedValue({
      _id: OID,
      assignments: [],
      owner: { _id: "u-owner", username: "owner", toString: () => "[object Object]" },
    });

    await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(claimNextTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, OID, "run-1", "u-owner", null, [], [], []);
  });

  it("passes the owner set at enrolment", async () => {
    verifyWorkerCredential.mockResolvedValue({ _id: OID, assignments: [], owner: "u-owner" });
    claimNextTask.mockResolvedValue(hydrated({ _id: "t1" }));

    await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(claimNextTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, OID, "run-1", "u-owner", null, [], [], []);
  });
});

// BP-1070. A project that lists several repositories is claimed only by a worker that says it can run
// them together, and the verdict has to hear that from the request that is claiming.
describe("the capabilities the claiming request names", () => {
  it("hands the verdict what the request said, and nothing when it said nothing", async () => {
    verifyWorkerCredential.mockResolvedValue({ _id: OID, assignments: [], owner: "u-owner" });
    claimNextTask.mockResolvedValue(null);

    await POST(request({ ...authed, "x-cp-capabilities": "multi-repository" }), { params: Promise.resolve({ projectId: "CP" }) });
    await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(verdictFor.mock.calls[0][6]).toEqual(["multi-repository"]);
    expect(verdictFor.mock.calls[1][6]).toEqual([]);
  });

  it("reads the project's repositories, or a board with several is judged as having one", async () => {
    verifyWorkerCredential.mockResolvedValue({ _id: OID, assignments: [], owner: "u-owner" });
    claimNextTask.mockResolvedValue(null);

    await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(projectSelect.mock.calls[0][0].split(/\s+/)).toContain("repositories");
  });
});

// BP-987. A task is only claimed by a machine that can run every coding CLI its agent names
describe("claiming a task whose agent runs on a coding CLI", () => {
  const claim = (headers: Record<string, string> = {}) =>
    POST(request({ ...authed, ...headers }), { params: Promise.resolve({ projectId: "CP" }) });
  const codexStep = { key: "implement", kind: "step", name: "Implement", provider: "codex" };

  it("asks which agents the claiming request's machine cannot run, from that request's own capabilities", async () => {
    await claim({ "x-cp-capabilities": "multi-repository,agent-codex" });

    expect(agentsBeyond).toHaveBeenCalledWith(scopedToDefaultOrganisation(), ["multi-repository", "agent-codex"]);
  });

  it("steps over those agents in the claim", async () => {
    agentsBeyond.mockResolvedValue(["agent-on-codex"]);

    await claim();

    expect(claimNextTask.mock.calls[0][6]).toEqual(["agent-on-codex"]);
  });

  // BP-1117
  describe("with agents a settings fault holds", () => {
    const AGENT = "69a52e3b399b27d3cbb2c5c9";
    const claimHolding = (heldAgents: unknown) =>
      POST(request(authed, { runId: "run-1", heldAgents }), { params: Promise.resolve({ projectId: "CP" }) });

    it("steps over a held agent as well as those the machine cannot run", async () => {
      agentsBeyond.mockResolvedValue(["agent-on-codex"]);
      snapshotFor.mockResolvedValue({ agentId: AGENT, name: "Held", sequence: [{ key: "build", kind: "gate", name: "Builds", gateKind: "build" }] });

      await claimHolding([{ agentId: AGENT, gates: ["build"] }]);

      expect(claimNextTask.mock.calls[0][6]).toEqual(["agent-on-codex", AGENT]);
    });

    it("offers it again when the agent's gates are not what the machine held", async () => {
      snapshotFor.mockResolvedValue({ agentId: AGENT, name: "Edited", sequence: [] });

      await claimHolding([{ agentId: AGENT, gates: ["build"] }]);

      expect(claimNextTask.mock.calls[0][6]).toEqual([]);
    });

    it("tells the machine which of its holds still stand, with the queue empty or not", async () => {
      const OTHER = "69a52e3b399b27d3cbb2c5ca";
      snapshotFor.mockImplementation((async (_db: unknown, _project: unknown, agentId: unknown) =>
        agentId === AGENT
          ? { agentId: AGENT, name: "Held", sequence: [{ key: "build", kind: "gate", name: "Builds", gateKind: "build" }] }
          : { agentId: String(agentId), name: "Edited", sequence: [] }) as never
      );
      const holds = [{ agentId: AGENT, gates: ["build"] }, { agentId: OTHER, gates: ["build"] }];

      const claimed = await claimHolding(holds);
      claimNextTask.mockResolvedValueOnce(null);
      const empty = await claimHolding(holds);

      expect(claimed.status).toBe(200);
      expect(claimed.headers.get("x-agents-held")).toBe(JSON.stringify([AGENT]));
      expect(empty.status).toBe(204);
      expect(empty.headers.get("x-agents-held")).toBe(JSON.stringify([AGENT]));
    });

    it("says nothing about holds to a machine that has none", async () => {
      expect((await claim()).headers.get("x-agents-held")).toBeNull();
    });

    it("refuses a list it cannot read, and claims nothing", async () => {
      const response = await claimHolding([{ agentId: { $ne: null }, gates: [] }]);

      expect(response.status).toBe(400);
      expect(claimNextTask).not.toHaveBeenCalled();
    });
  });

  it("hands back, refunded, a task whose agent was edited onto a CLI this machine does not report", async () => {
    snapshotFor.mockResolvedValue({ agentId: "a1", name: "Edited", sequence: [codexStep] });

    const response = await claim();

    expect(response.status).toBe(204);
    expect(raiseBoardVersion, "once for the claim, once for the give-back").toHaveBeenCalledTimes(2);
    expect(releaseTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, "t1", expect.objectContaining({ refund: true }));
  });

  it("runs the same task on a machine that does report it", async () => {
    snapshotFor.mockResolvedValue({ agentId: "a1", name: "Edited", sequence: [codexStep] });

    const response = await claim({ "x-cp-capabilities": "agent-codex" });

    expect(response.status).toBe(200);
    expect(releaseTask).not.toHaveBeenCalled();
  });

  it("needs no report for Claude Code, which every worker runs, one built before BP-987 included", async () => {
    snapshotFor.mockResolvedValue({ agentId: "a1", name: "Old", sequence: [{ ...codexStep, provider: "claude" }, { key: "review", kind: "gate", name: "Reviewed", gateKind: "review", params: {} }] });

    expect((await claim()).status).toBe(200);
  });

  it("holds a review gate on Codex to the same rule", async () => {
    snapshotFor.mockResolvedValue({ agentId: "a1", name: "Reviewed on Codex", sequence: [{ key: "review", kind: "gate", name: "Reviewed", gateKind: "review", params: { provider: "codex", model: "gpt-5" } }] });

    expect((await claim()).status).toBe(204);
    expect((await claim({ "x-cp-capabilities": "agent-codex" })).status).toBe(200);
  });
});

// BP-1164
describe("claiming for a checkout that cannot run the command gates", () => {
  const claimWithout = (cannotRunGates: unknown) =>
    POST(request(authed, { runId: "run-1", cannotRunGates }), { params: Promise.resolve({ projectId: "CP" }) });
  const buildGate = { key: "build", kind: "gate", name: "Builds", gateKind: "build", params: {} };

  it("steps over the agents carrying those gates, beside those the machine cannot run", async () => {
    agentsBeyond.mockResolvedValue(["agent-on-codex"]);
    agentsWithGates.mockResolvedValue(["agent-with-build"]);

    await claimWithout(["build", "test-run"]);

    expect(agentsWithGates).toHaveBeenCalledWith(scopedToDefaultOrganisation(), ["build", "test-run"]);
    expect(claimNextTask.mock.calls[0][6]).toEqual(["agent-on-codex", "agent-with-build"]);
  });

  it("asks about no gate for a machine that sent none", async () => {
    await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(agentsWithGates).toHaveBeenCalledWith(scopedToDefaultOrganisation(), []);
  });

  it("hands back, refunded, a task whose agent was edited onto such a gate after the filter", async () => {
    snapshotFor.mockResolvedValue({ agentId: "a1", name: "Edited", sequence: [buildGate] });

    const response = await claimWithout(["build", "test-run"]);

    expect(response.status).toBe(204);
    expect(releaseTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, "t1", expect.objectContaining({ refund: true }));
  });

  it("runs that task on a machine whose checkout can", async () => {
    snapshotFor.mockResolvedValue({ agentId: "a1", name: "Edited", sequence: [buildGate] });

    expect((await claimWithout([])).status).toBe(200);
    expect(releaseTask).not.toHaveBeenCalled();
  });

  it("says it stepped over them, with the queue empty or not, and says nothing to a machine that named none", async () => {
    const claimed = await claimWithout(["build", "test-run", "review"]);
    claimNextTask.mockResolvedValueOnce(null);
    const empty = await claimWithout(["build", "test-run"]);
    const silent = await POST(request(authed), { params: Promise.resolve({ projectId: "CP" }) });

    expect(claimed.headers.get("x-gates-stepped-over")).toBe(JSON.stringify(["build", "test-run"]));
    expect(empty.status).toBe(204);
    expect(empty.headers.get("x-gates-stepped-over")).toBe(JSON.stringify(["build", "test-run"]));
    expect(silent.headers.get("x-gates-stepped-over")).toBeNull();
  });

  it("says it knows the field even when it kept none of the gates named, so a machine can tell what it skipped", async () => {
    expect((await claimWithout(["lint"])).headers.get("x-gates-stepped-over")).toBe("[]");
  });

  it("refuses a value it cannot read, and claims nothing", async () => {
    const response = await claimWithout("build");

    expect(response.status).toBe(400);
    expect(claimNextTask).not.toHaveBeenCalled();
  });
});

// BP-1276
describe("claiming a task whose agent has a Plan step", () => {
  const planStep = { key: "plan-for-approval", kind: "step", name: "Plan", capability: "plan", provider: "claude" };
  const claim = (headers: Record<string, string> = {}) => POST(request({ ...authed, ...headers }), { params: Promise.resolve({ projectId: "CP" }) });
  const KNOWS = { "x-cp-capabilities": "gate-commands,plan-step" };

  it("steps over those agents for a worker that does not know the step, and only for one", async () => {
    agentsThatPlan.mockResolvedValue(["planner"]);

    await claim({ "x-cp-capabilities": "gate-commands,multi-repository" });
    expect(claimNextTask.mock.calls[0][6]).toEqual(["planner"]);

    await claim(KNOWS);
    expect(claimNextTask.mock.calls[1][6]).toEqual([]);
  });

  it("hands back, refunded, a task whose agent was given the step after the filter", async () => {
    snapshotFor.mockResolvedValue({ agentId: "a1", name: "Edited", sequence: [planStep] });

    expect((await claim()).status).toBe(204);
    expect(releaseTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, "t1", expect.objectContaining({ refund: true }));
    expect(claimedPlanOf).not.toHaveBeenCalled();
  });

  it("carries the plan, judged against the task it hands over, and only for such an agent", async () => {
    claimedPlanOf.mockResolvedValue({ basis: "b", approved: null, previous: null });
    expect(await (await claim(KNOWS)).json()).not.toHaveProperty("plan");

    snapshotFor.mockResolvedValue({ agentId: "a1", name: "Plans first", sequence: [planStep] });
    expect(await (await claim(KNOWS)).json()).toMatchObject({ plan: { basis: "b", approved: null, previous: null } });
    expect(claimedPlanOf.mock.calls[0][2]).toMatchObject({ _id: "t1", taskNumber: 1 });
  });

  it("hands the task back rather than have it planned again when the plan cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    snapshotFor.mockResolvedValue({ agentId: "a1", name: "Plans first", sequence: [planStep] });
    claimedPlanOf.mockRejectedValue(new Error("down"));

    expect((await claim(KNOWS)).status).toBe(204);
    // Refunded, it would be claimed first again and again, and every task behind it would wait
    expect(releaseTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, "t1", expect.objectContaining({ refund: false }));
  });

  it("gives the attempt back when the agent would not have read the plan as its step", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    claimedPlanOf.mockRejectedValue(new Error("down"));

    expect((await claim(KNOWS)).status).toBe(204);
    expect(releaseTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), OID, "t1", expect.objectContaining({ refund: true }));
  });

  describe("rejected, and then given to an agent without the step", () => {
    const previous = { text: "1. Add a table", why: "rejected", remarks: "We use files", by: "Anna", username: "anna", at: new Date("2027-01-02T10:00:00Z") };
    beforeEach(() => claimedPlanOf.mockResolvedValue({ basis: "b", approved: null, previous }));

    it.each([["knows plans", KNOWS], ["knows none", {}]])("tells a worker that %s why, and not what was rejected", async (_, headers) => {
      const told = await (await claim(headers)).json();
      expect(told.lastQuestion.comments).toEqual([expect.objectContaining({ username: "anna", body: expect.stringMatching(/I rejected the plan[^]*We use files$/) })]);
      expect(JSON.stringify(told)).not.toContain("Add a table");
    });

    it("stands before a later answer for a worker that reads the earlier stops, and with the newest stop for one that does not", async () => {
      const at = (hour: number) => new Date(Date.UTC(2027, 0, 2, hour));
      const asked = { outcome: "blocked", text: "Files?", askedAt: at(11), comments: [{ author: "Jan", username: "jan", body: "Use the database after all", createdAt: at(12) }], olderLeftOut: false };
      const refused = { outcome: "refused", text: "a test fails", askedAt: at(13), comments: [], olderLeftOut: false };
      answeredBeforeOf.mockResolvedValue([asked]);
      lastQuestionOf.mockResolvedValue(refused);

      const told = await (await claim(KNOWS)).json();
      expect(told.answeredBefore.map(({ comments }: typeof asked) => comments.map(({ body }) => body))).toEqual([[expect.stringMatching(/We use files$/)], ["Use the database after all"]]);
      expect(told.lastQuestion.comments).toEqual([]);

      expect((await (await claim()).json()).lastQuestion.comments).toMatchObject([{ username: "anna" }]);
    });

    it("says it once to an agent that plans, in the plan itself", async () => {
      snapshotFor.mockResolvedValue({ agentId: "a1", name: "Plans first", sequence: [planStep] });
      expect(await (await claim(KNOWS)).json()).toMatchObject({ plan: { previous: { remarks: "We use files" } }, lastQuestion: null });
    });
  });

  describe("approved for an agent that has lost the step since", () => {
    const approved = { text: "1. Add a table", remarks: "Keep it small", by: "Anna", username: "anna", at: new Date("2027-01-02T10:00:00Z") };
    beforeEach(() => claimedPlanOf.mockResolvedValue({ basis: "b", approved, previous: null }));

    it("travels all the same", async () => {
      expect(await (await claim(KNOWS)).json()).toMatchObject({ plan: { approved: { text: "1. Add a table", remarks: "Keep it small" } }, lastQuestion: null });
    });

    it("reaches a worker that knows no plans as the question it can read", async () => {
      expect((await (await claim()).json()).lastQuestion).toMatchObject({
        outcome: "blocked",
        comments: [{ username: "anna", body: expect.stringMatching(/1\. Add a table[^]*Keep it small/) }],
      });
    });
  });
});

describe("the skills of the task's agent", () => {
  const claim = (capabilities?: string) =>
    POST(request(capabilities ? { ...authed, "x-cp-capabilities": capabilities } : authed), { params: Promise.resolve({ projectId: "CP" }) });

  it("are asked for only when the worker says it can use them, and a worker that cannot still gets its task", async () => {
    for (const [capabilities, withSkills] of [["gate-commands,skills", true], ["gate-commands", false], [undefined, false]] as const) {
      expect((await claim(capabilities)).status).toBe(200);
      expect((snapshotFor.mock.calls as unknown[][]).at(-1)?.[4]).toEqual({ withSkills });
    }
  });

  it("reach the worker inside the agent", async () => {
    const skills = [{ id: "s1", name: "review", description: "d", source: { kind: "manual", address: "", commit: "" }, revision: 2, files: [{ path: "SKILL.md", text: "x" }] }];
    snapshotFor.mockResolvedValueOnce({ agentId: "a1", name: "Default", sequence: [], skills } as never);
    expect((await (await claim("skills")).json()).agent.skills).toEqual(skills);
  });

  it("that the run goes without are kept with its claim, and a claim stands when they could not be", async () => {
    const snapshot = { agentId: "a1", name: "Default", sequence: [], skills: [], skillsLeftOut: ["beta"] };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    keepWithheld.mockRejectedValueOnce(new Error("down"));
    snapshotFor.mockResolvedValueOnce(snapshot as never);
    const response = await claim("skills");
    expect(response.status).toBe(200);
    const task = await response.json();
    expect(task.agent.skillsLeftOut).toEqual(["beta"]);
    expect(keepWithheld).toHaveBeenLastCalledWith(scopedToDefaultOrganisation(), String(task._id), "run-1", expect.objectContaining(snapshot));
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });
});

describe("the board's rules", () => {
  const claim = (capabilities: string) => POST(request({ ...authed, "x-cp-capabilities": capabilities }), { params: Promise.resolve({ projectId: "CP" }) });
  const withheld = () => keepWithheld.mock.calls.at(-1)?.[3];
  const board = async (texts: string[]) => {
    const usual = await projectFindOne();
    projectFindOne.mockResolvedValue({ ...usual, boardRules: texts.map((text) => ({ text })) });
  };

  it("come with a task, in their order, for a worker that tells its agents them", async () => {
    await board(["One.", "Two."]);
    expect((await (await claim("board-rules")).json()).boardRules).toEqual(["One.", "Two."]);
    expect(projectSelect.mock.lastCall?.[0]).toContain("boardRules");
    expect(withheld()).toMatchObject({ rulesLeftOut: 0 });
    expect(withheld()).not.toHaveProperty("rulesUnsupported");
  });

  it("are an empty list on a board without any, which no run goes without", async () => {
    expect((await (await claim("board-rules")).json()).boardRules).toEqual([]);
    await claim("skills");
    expect(withheld()).toMatchObject({ rulesUnsupported: false });
  });

  it("are not sent to an older worker, which gets its task and is marked", async () => {
    await board(["One."]);
    const response = await claim("skills");
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("boardRules");
    expect(withheld()).toMatchObject({ rulesUnsupported: true });
  });

  it("are counted when one breaks a check made after it was saved", async () => {
    await board(["One.", "Two\u202E."]);
    expect((await (await claim("board-rules")).json()).boardRules).toEqual(["One."]);
    expect(withheld()).toMatchObject({ rulesLeftOut: 1 });
  });
});
