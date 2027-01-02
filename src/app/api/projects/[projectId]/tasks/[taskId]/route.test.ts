import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";

const updateTask = vi.fn();
const heldRunRefusal = vi.fn();
const taskFindOne = vi.fn();
const taskFind = vi.fn(() => ({ populate: () => Promise.resolve([]) }));
const workerFindOne = vi.fn();
const mayDecide = vi.fn(async () => true);
const taskDeleteOne = vi.fn();
const projectFindOne = vi.fn();
const commentDeleteMany = vi.fn();
const activityDeleteMany = vi.fn();
const runJournalDeleteMany = vi.fn();
const lastRunJournal = vi.fn(async (..._args: unknown[]): Promise<{ startedAt: Date; reported: boolean } | null> => null);
const notificationDeleteMany = vi.fn();
const taskUpdateMany = vi.fn();
const severLinksToDeletedTask = vi.fn();
const check = vi.fn();
const taskVerdict = vi.fn();
const epicProgressFor = vi.fn(async () => new Map());
const parentsOf = vi.fn(async () => new Map());
const taskProofs = vi.fn(async () => new Map());
const handoverVerdict = vi.fn(async () => ({ willRun: false, why: "it waits for @bartek to accept it in the app" }));
const planStanding = vi.fn();
const releaseUploads = vi.fn();

const runStopView = vi.fn(async (..._args: unknown[]) => ({ allowed: false, machineSilent: false, leaseOver: false }));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
// Who may stop a run is run-stop's job; here the route only has to say who is asking
vi.mock("@/lib/run-stop", () => ({ runStopView }));
vi.mock("@/lib/run-journal", () => ({ lastRunJournal }));
vi.mock("@/lib/grants", () => ({ check }));
vi.mock("@/lib/task-service", () => ({
  updateTask,
  heldRunRefusal,
  stillAssignable: async (_db: unknown, _project: string, assignment: unknown) => assignment,
  toApiExecution: (e: unknown) => e,
  taskPopulateFields: [],
  LINKED_TASK_ASSIGNEE: { path: "assignee", select: "username fullName" },
  MAX_EXECUTION_ATTEMPTS: 3,
}));
// The severance itself — what it reads, pulls, and announces — is task-links.test.ts's job; this
// file only has to prove the route hands it the right deleted-task identity.
vi.mock("@/lib/task-links", () => ({ severLinksToDeletedTask }));
// What it reads and how it counts is epics.test.ts's job; here the route only has to hand it this task
vi.mock("@/lib/epics", () => ({ epicProgressFor }));
// What is proven is task-proof.test.ts's job; here the route only has to hand it this task
vi.mock("@/lib/task-proof", () => ({ taskProofs }));
// Which task is whose parent is task-parents.test.ts's job; here the route only has to ask for this one
vi.mock("@/lib/task-parents", () => ({ parentsOf }));
// What is removed is upload-cleanup.test.ts's job; here the route only has to hand it what the task named
vi.mock("@/lib/upload-cleanup", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/upload-cleanup")>()), releaseUploads }));
// How a plan stands is task-plan.test.ts's job
vi.mock("@/lib/task-plan", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/task-plan")>()), planStanding }));
// What the sentence says is handover-verdict.test.ts's job; here the route only decides when to ask
vi.mock("@/lib/handover-verdict", () => ({ handoverVerdict }));
vi.mock("@/models/task", () => ({
  Task: { findOne: taskFindOne, find: taskFind, updateMany: taskUpdateMany, deleteOne: taskDeleteOne, findOneAndDelete: vi.fn() },
}));
vi.mock("@/models/project", () => ({ Project: { findOne: projectFindOne } }));
vi.mock("@/models/comment", () => ({
  Comment: { deleteMany: commentDeleteMany, find: () => ({ select: () => ({ lean: () => Promise.resolve([]) }) }) },
}));
vi.mock("@/models/activityLog", () => ({ ActivityLog: { deleteMany: activityDeleteMany } }));
vi.mock("@/models/runJournal", () => ({ RunJournal: { deleteMany: runJournalDeleteMany } }));
vi.mock("@/models/notification", () => ({ Notification: { deleteMany: notificationDeleteMany } }));
vi.mock("@/models/user", () => ({ User: { findOne: () => ({ lean: async () => ({ username: "maya", fullName: "Maya Stone" }) }) } }));
vi.mock("@/models/worker", () => ({ Worker: { find: vi.fn(), findOne: workerFindOne } }));
// `importOriginal`, so the projection constant the route selects with is the real string and this
// file cannot pass by agreeing with its own copy of it.
vi.mock("@/lib/task-decisions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/task-decisions")>()),
  mayDecide,
  toApiDecision: (decision: unknown) => decision,
}));
vi.mock("@/lib/task-permission", () => ({ taskVerdict }));
vi.mock("@/lib/middleware", async () => {
  const { scopedToDefaultOrganisation } = await vi.importActual<typeof import("@/lib/db-scope")>("@/lib/db-scope");
  const withUser =
    (handler: (req: Request, ctx: unknown) => Promise<Response>) =>
    (req: Request, ctx: unknown) =>
      handler(req, {
        ...(ctx as object),
        user: {
          _id: "u1",
          // The role the *request's* principal carries. getAuthUser degrades a scoped token's role
          // to member in memory, so this is where that degradation has to be visible.
          role: req.headers.get("x-role") ?? "member",
          viaMachineCredential: req.headers.get("x-machine") !== null,
        },
        db: scopedToDefaultOrganisation(),
      });
  return {
    withProjectPermission: (_permission: string, handler: (req: Request, ctx: unknown) => Promise<Response>) => withUser(handler),
    withTaskPermission: (action: string, handler: (req: Request, ctx: unknown) => Promise<Response>) =>
      withUser(async (req, ctx) => {
        const { db, user, params } = ctx as { db: unknown; user: unknown; params: Promise<{ projectId: string; taskId: string }> };
        const { projectId, taskId } = await params;
        const verdict = await taskVerdict(db, user, projectId, taskId, action);
        if (verdict.kind === "refused") return Response.json({ error: verdict.message }, { status: 403 });
        return handler(req, { ...(ctx as object), heldAsAssignee: verdict.asAssignee });
      }),
  };
});

const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { PERSON, UNATTENDED } = await import("@/lib/task-hold");
const { GET, PUT, DELETE } = await import("./route");

const TASK = "507f1f77bcf86cd799439011";

function request(body: unknown, asMachine = false) {
  return new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...(asMachine ? { "x-machine": "1" } : {}) },
    body: JSON.stringify(body),
  });
}

const ctx = () => ({ params: Promise.resolve({ projectId: "p1", taskId: TASK }) });

function deleteRequest(body?: unknown, asMachine = false) {
  return new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`, {
    method: "DELETE",
    headers: { "content-type": "application/json", ...(asMachine ? { "x-machine": "1" } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const HELD = {
  ok: false as const,
  error: "TP-7 is being executed by mac (phase agent). Stop the worker, or move it anyway.",
  status: 409,
  runConflict: { workerId: "w1", workerName: "mac", phase: "agent", phaseAt: null },
};

beforeEach(() => {
  vi.clearAllMocks();
  updateTask.mockResolvedValue({ ok: true, data: { _id: TASK } });
  // The route reads the hold check's two fields plus what a deletion announces the severed
  // link with, so the chain is select().lean()
  taskFindOne.mockReturnValue({
    select: () => ({
      lean: () =>
        Promise.resolve({
          _id: TASK,
          taskNumber: 7,
          title: "Flaky test",
          status: "in_progress",
          execution: {},
        }),
    }),
  });
  taskDeleteOne.mockResolvedValue({ deletedCount: 1 });
  projectFindOne.mockReturnValue({ lean: () => Promise.resolve({ key: "TP" }) });
  heldRunRefusal.mockResolvedValue(null);
  check.mockResolvedValue(true);
  taskVerdict.mockResolvedValue({ kind: "allowed" });
});

// BP-802: a throw here is logged as an unhandled error, and a client hanging up mid-body is one
describe("PUT .../tasks/:taskId and a body it cannot read", () => {
  function unreadable(body: BodyInit) {
    return new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body,
      duplex: "half",
    } as RequestInit);
  }

  it("answers 400 for a body that is not JSON", async () => {
    const res = await PUT(unreadable("{not json"), ctx());

    expect(res.status).toBe(400);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("answers 400 rather than throwing when the client hangs up mid-body", async () => {
    const hungUp = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"title":"half'));
        controller.error(Object.assign(new Error("aborted"), { code: "ECONNRESET" }));
      },
    });

    const res = await PUT(unreadable(hungUp), ctx());

    expect(res.status).toBe(400);
    expect(updateTask).not.toHaveBeenCalled();
  });
});

// BP-320: PATCH .../status refused force from a machine credential; PUT .../tasks/:id reaches the
// identical code path with the identical flag and did not. Same outcome, one door locked.
describe("PUT .../tasks/:taskId and an agent's start (BP-1246)", () => {
  it("answers beside the task what the session holds, or why it holds nothing", async () => {
    updateTask.mockResolvedValueOnce({ ok: true, data: { _id: TASK }, hold: { client: "Codex", since: "x" } });
    expect(await (await PUT(request({ status: "doing" }, true), ctx())).json()).toMatchObject({ _id: TASK, hold: { since: "x" } });
    updateTask.mockResolvedValueOnce({ ok: true, data: { _id: TASK }, notice: "not taken" });
    expect(await (await PUT(request({ status: "doing" }, true), ctx())).json()).toMatchObject({ _id: TASK, notice: "not taken" });
  });
});

describe("PUT .../tasks/:taskId and force", () => {
  it("refuses force from a machine credential", async () => {
    const res = await PUT(request({ status: "done", force: true }, true), ctx());

    expect(res.status).toBe(403);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("lets a person force, which is how the board takes a task back", async () => {
    const res = await PUT(request({ status: "done", force: true }), ctx());

    expect(res.status).toBe(200);
    expect(updateTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", TASK, { status: "done" }, "u1", true, null, { whileAssignedTo: null, holdActor: PERSON });
  });

  it("still lets a machine credential make an ordinary edit", async () => {
    const res = await PUT(request({ title: "renamed" }, true), ctx());

    expect(res.status).toBe(200);
    expect(updateTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", TASK, { title: "renamed" }, "u1", false, null, { whileAssignedTo: null, holdActor: UNATTENDED });
  });

  it("does not treat a non-true force as a force", async () => {
    const res = await PUT(request({ status: "done", force: "yes" }, true), ctx());

    expect(res.status).toBe(200);
    expect(updateTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", TASK, { status: "done" }, "u1", false, null, { whileAssignedTo: null, holdActor: UNATTENDED });
  });
});

describe("PUT .../tasks/:taskId by the task's assignee (BP-1185)", () => {
  function allowed(asAssignee: { edit: boolean; move: boolean }) {
    taskVerdict.mockImplementation(async (_db: unknown, _user: unknown, _project: string, _task: string, action: "edit" | "move") => ({
      kind: "allowed",
      asAssignee: asAssignee[action],
    }));
  }

  it("writes only while the task is still in the hands of a person who may edit it for that reason alone", async () => {
    allowed({ edit: true, move: true });

    const res = await PUT(request({ assignee: "bartek" }), ctx());

    expect(res.status).toBe(200);
    expect(updateTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", TASK, { assignee: "bartek" }, "u1", false, null, {
      whileAssignedTo: "u1",
      holdActor: PERSON,
    });
  });

  it("holds a move to the same condition when only the moving rests on being the assignee", async () => {
    allowed({ edit: false, move: true });

    await PUT(request({ status: "done" }), ctx());

    expect(updateTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", TASK, { status: "done" }, "u1", false, null, {
      whileAssignedTo: "u1",
      holdActor: PERSON,
    });
  });

  it("puts no condition on somebody who may edit every task", async () => {
    allowed({ edit: false, move: false });

    await PUT(request({ assignee: "bartek", status: "done" }), ctx());

    expect(updateTask).toHaveBeenCalledWith(expect.anything(), "p1", TASK, expect.anything(), "u1", false, null, {
      whileAssignedTo: null,
      holdActor: PERSON,
    });
  });

  it("answers the refusal the write found, once somebody else has taken the task", async () => {
    allowed({ edit: true, move: true });
    updateTask.mockResolvedValueOnce({ ok: false, error: "This task is no longer assigned to you", status: 403 });

    const res = await PUT(request({ title: "late" }), ctx());

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/no longer assigned to you/);
  });
});

// BP-1180: this route takes a status and an order too, so task.edit alone must not move a task
describe("PUT .../tasks/:taskId and moving the task", () => {
  function heldOnlyEdit() {
    taskVerdict.mockImplementation(async (_db: unknown, _user: unknown, _project: string, _task: string, action: string) =>
      action === "move" ? { kind: "refused", message: "Your role on this board does not let you move this task." } : { kind: "allowed" }
    );
  }

  it("refuses a new status from a role that may edit but not move", async () => {
    heldOnlyEdit();

    const res = await PUT(request({ status: "done" }), ctx());

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/does not let you move this task/);
    expect(taskVerdict).toHaveBeenCalledWith(scopedToDefaultOrganisation(), expect.objectContaining({ _id: "u1" }), "p1", TASK, "move");
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("refuses a new place in the column from the same role", async () => {
    heldOnlyEdit();

    const res = await PUT(request({ order: 3 }), ctx());

    expect(res.status).toBe(403);
    expect(updateTask).not.toHaveBeenCalled();
  });

  it("takes back the status the task already has, as a GET-edit-PUT client sends it", async () => {
    heldOnlyEdit();

    const res = await PUT(request({ title: "renamed", status: "in_progress" }), ctx());

    expect(res.status).toBe(200);
    expect(updateTask).toHaveBeenCalled();
  });

  it("asks nothing more of an edit that names no status or order", async () => {
    heldOnlyEdit();

    const res = await PUT(request({ title: "renamed" }), ctx());

    expect(res.status).toBe(200);
    expect(taskVerdict).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), "p1", TASK, "move");
  });

  it("lets a role that may move the task move it", async () => {
    const res = await PUT(request({ status: "done" }), ctx());

    expect(res.status).toBe(200);
    expect(updateTask).toHaveBeenCalled();
  });
});

/**
 * BP-345 had this route work out whether the caller could choose a task's agent and pass the answer
 * down, because choosing one could then arm a machine belonging to somebody else. BP-358 moved that
 * boundary into the claim — a machine takes only what its own owner assigned to themselves — and
 * the choice went back to whoever may edit the task, which `withProjectPermission("task.edit")` already answers.
 *
 * Asserted on the whole argument list rather than on a role: what changed is that the route stopped
 * having an opinion, and a test naming one index could not tell "false" from "gone".
 */
describe("PUT .../tasks/:taskId and the agent", () => {
  const AGENT = "69a52e3b399b27d3cbb2c5a5";

  beforeEach(() => {
    vi.clearAllMocks();
    updateTask.mockResolvedValue({ ok: true, data: { _id: TASK } });
  });

  function roleOf(role: string) {
    return new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-role": role },
      body: JSON.stringify({ agent: AGENT }),
    });
  }

  it.each(["member", "admin"])("passes a %s's choice straight through", async (role) => {
    const res = await PUT(roleOf(role), ctx());

    expect(res.status).toBe(200);
    expect(updateTask).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", TASK, { agent: AGENT }, "u1", false, null, { whileAssignedTo: null, holdActor: PERSON });
  });

  // A scoped token's role is degraded to member in memory by getAuthUser, and the route no longer
  // reads it at all — so the two requests above have to be indistinguishable here, not merely both
  // permitted
  it("says the same thing whoever asks", async () => {
    await PUT(roleOf("member"), ctx());
    await PUT(roleOf("admin"), ctx());

    expect(updateTask.mock.calls[0]).toEqual(updateTask.mock.calls[1]);
  });

  // BP-420. A client handing a task over is told whether it will run, rather than handed back a task
  // that only looks handed over
  it("answers with the hand-over verdict when the write names the agent or the assignee", async () => {
    for (const body of [{ agent: AGENT }, { assignee: "bartek" }]) {
      handoverVerdict.mockClear();
      const res = await PUT(
        new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        ctx()
      );

      expect((await res.json()).handover).toEqual({ willRun: false, why: "it waits for @bartek to accept it in the app" });
      expect(handoverVerdict).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", { _id: TASK });
    }
  });

  it("does not read the board for a write that cannot change the hand-over", async () => {
    const res = await PUT(
      new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "renamed" }),
      }),
      ctx()
    );

    expect((await res.json()).handover).toBeUndefined();
    expect(handoverVerdict).not.toHaveBeenCalled();
  });
});

/**
 * BP-337. Three writers refuse to take a task off a running worker and demand `force`; DELETE was
 * the fourth and asked nothing, while reaching a stronger outcome than any of them — the task is
 * not moved, it is gone, with the comments the run was writing into it.
 */
describe("DELETE .../tasks/:taskId and the run hold", () => {
  it("refuses a task a run holds, with the 409 shape the other writers give", async () => {
    heldRunRefusal.mockResolvedValue(HELD);

    const res = await DELETE(deleteRequest(), ctx());

    expect(res.status).toBe(409);
    expect((await res.json()).runConflict).toMatchObject({ workerName: "mac", phase: "agent" });
    expect(taskDeleteOne).not.toHaveBeenCalled();
  });

  it("deletes when a person forces, which is what the dialog resends", async () => {
    heldRunRefusal.mockResolvedValue(HELD);

    const res = await DELETE(deleteRequest({ force: true }), ctx());

    expect(res.status).toBe(200);
    expect(taskDeleteOne).toHaveBeenCalled();
    // Not even asked: forcing is the answer to the question, so the refusal is not computed
    expect(heldRunRefusal).not.toHaveBeenCalled();
  });

  it("refuses force from a machine credential, and does not read the task at all", async () => {
    const res = await DELETE(deleteRequest({ force: true }, true), ctx());

    expect(res.status).toBe(403);
    expect(taskFindOne).not.toHaveBeenCalled();
    expect(taskDeleteOne).not.toHaveBeenCalled();
  });

  /**
   * The control. Without it "refuses held tasks" and "delete is broken" are the same observation,
   * and the ordinary case is the one every board click takes.
   */
  it("still deletes an unheld task, with no body at all on the request", async () => {
    const res = await DELETE(deleteRequest(), ctx());

    expect(res.status).toBe(200);
    expect(taskDeleteOne).toHaveBeenCalledWith({ _id: TASK, project: "p1", organisation: DEFAULT_ORGANISATION_ID });
  });

  /**
   * PUT has this assertion and DELETE did not, which is the BP-320 shape again: `!force` would let
   * `{ force: "yes" }` past the hold check AND past machineMayNotForce, which tests `=== true`.
   */
  it("treats a force that is not literally true as no force at all", async () => {
    heldRunRefusal.mockResolvedValue(HELD);

    const res = await DELETE(deleteRequest({ force: "yes" }), ctx());

    expect(res.status).toBe(409);
    expect(taskDeleteOne).not.toHaveBeenCalled();
  });

  // The ticket's own premise is that the task goes "with the comments the run was writing into
  // it", and nothing asserted that half — before this change or after it
  it("takes the comments, activity, run journals, notifications and inbound links with it", async () => {
    await DELETE(deleteRequest(), ctx());

    expect(commentDeleteMany).toHaveBeenCalledWith({ task: TASK, organisation: DEFAULT_ORGANISATION_ID });
    expect(activityDeleteMany).toHaveBeenCalledWith({ task: TASK, organisation: DEFAULT_ORGANISATION_ID });
    expect(runJournalDeleteMany).toHaveBeenCalledWith({ task: TASK, organisation: DEFAULT_ORGANISATION_ID });
    expect(notificationDeleteMany).toHaveBeenCalledWith({ task: TASK, organisation: DEFAULT_ORGANISATION_ID });
    // BP-690: severing what the rest of the board held onto this task used to be two bare
    // `updateMany` pulls here, with nothing to say why a blocker or a child had vanished.
    expect(severLinksToDeletedTask).toHaveBeenCalledWith(
      scopedToDefaultOrganisation(),
      "p1",
      TASK,
      { taskNumber: 7, title: "Flaky test", status: "in_progress" },
      "u1"
    );
  });

  it("releases the files the task named, also those named only in an answer on a question's card (BP-1329)", async () => {
    const file = (n: number) => `6a9d0f0b5d781bded2cb990${n}`;
    const named: Record<string, object> = {
      description: { description: `/api/uploads/${file(1)}` },
      "checklist.text": { checklist: [{ text: `/api/uploads/${file(2)}` }] },
      "question.answer.text": { question: { answer: { text: `/api/uploads/${file(3)}` } } },
      "earlierQuestions.answer.text": { earlierQuestions: [{}, { answer: { text: `/api/uploads/${file(4)}` } }] },
      customFieldValues: { customFieldValues: { f1: 3, f2: ["a", "b"], f3: `/api/uploads/${file(5)}` } },
    };
    taskFindOne.mockReturnValue({
      select: (paths: string) => ({ lean: async () => Object.assign({ _id: TASK, taskNumber: 7, execution: {} }, ...paths.split(" ").map((path) => named[path])) }),
    });

    await DELETE(deleteRequest(), ctx());

    expect(releaseUploads).toHaveBeenCalledWith(scopedToDefaultOrganisation(), "p1", [1, 2, 3, 4, 5].map(file));
  });

  it("still answers 404 for a task that is not there, rather than reading it as held", async () => {
    taskFindOne.mockReturnValue({ select: () => ({ lean: () => Promise.resolve(null) }) });

    const res = await DELETE(deleteRequest(), ctx());

    expect(res.status).toBe(404);
    expect(taskDeleteOne).not.toHaveBeenCalled();
  });
});

function refuseDelete() {
  taskVerdict.mockImplementation(async (_db: unknown, _user: unknown, _project: string, _task: string, action: string) =>
    action === "delete"
      ? { kind: "refused", message: "Your role on this board does not let you delete this task. Archive it instead." }
      : { kind: "allowed" }
  );
}

describe("DELETE .../tasks/:taskId is the board owner's", () => {
  it("refuses a member who is not the owner, pointing at archive, and touches nothing", async () => {
    refuseDelete();

    const res = await DELETE(deleteRequest(), ctx());

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/archive/i);
    expect(taskVerdict).toHaveBeenCalledWith(scopedToDefaultOrganisation(), expect.objectContaining({ _id: "u1" }), "p1", TASK, "delete");
    expect(taskFindOne).not.toHaveBeenCalled();
    expect(taskDeleteOne).not.toHaveBeenCalled();
    expect(commentDeleteMany).not.toHaveBeenCalled();
  });

  it("refuses a member's force as well", async () => {
    refuseDelete();

    const res = await DELETE(deleteRequest({ force: true }), ctx());

    expect(res.status).toBe(403);
    expect(taskDeleteOne).not.toHaveBeenCalled();
  });

  it("deletes for the owner", async () => {
    const res = await DELETE(deleteRequest(), ctx());

    expect(res.status).toBe(200);
    expect(taskDeleteOne).toHaveBeenCalled();
    expect(commentDeleteMany).toHaveBeenCalled();
  });
});

/**
 * BP-381. `decision.patch` and `decision.protectedFiles` are both `select: false` on the schema, so
 * that no other reader ships them by accident — and this is the read the panel is served by. The
 * day the gate's hits were given the same protection as the patch, this route kept asking for the
 * patch alone: the panel's "What tripped the gate" is rendered from a list that arrived empty, so
 * it rendered nothing at all, and every unit suite stayed green because none of them reads a real
 * document. The e2e catches it on the screen; this catches it in a second.
 */
describe("GET: what the decision panel is served", () => {
  function taskServed(execution?: { attempts: number }) {
    const task = {
      execution,
      decision: { workerId: "507f1f77bcf86cd799439099", gate: "protected-paths" },
      relations: [],
      toObject: () => ({ taskNumber: 1 }),
    };
    const select = vi.fn((_fields: string) => ({
      populate: vi.fn(() => ({ populate: () => Promise.resolve(task) })),
    }));
    taskFindOne.mockReturnValue({ select });
    workerFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    return select;
  }

  it("asks for the patch AND the gate's hits, the two fields it is the only reader of", async () => {
    const select = taskServed();

    const res = await GET(
      new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`),
      ctx()
    );

    expect(res.status).toBe(200);
    const named = String(select.mock.calls[0][0]).split(/\s+/).filter(Boolean);
    expect(named).toContain("+decision.patch");
    expect(named).toContain("+decision.protectedFiles");
    // Not the subdocument: `.select("decision")` is a parent INCLUSION, which overrides every
    // `select: false` under it and would bring `files` and `patchSha256` along unasked.
    expect(named).not.toContain("decision");
  });
});

/**
 * BP-727 review. A task out of attempts is never claimed again, and nothing resets its count; the
 * task screen has to say so rather than "waiting for your machine".
 */
describe("GET: whether machines have given up on the task", () => {
  async function served(execution?: { attempts: number }) {
    const task = {
      execution,
      decision: null,
      relations: [],
      toObject: () => ({ taskNumber: 1 }),
    };
    taskFindOne.mockReturnValue({
      select: () => ({ populate: () => ({ populate: () => Promise.resolve(task) }) }),
    });
    workerFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    const res = await GET(new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`), ctx());
    return (await res.json()).attemptsExhausted;
  }

  it.each([
    [undefined, false],
    [{ attempts: 0 }, false],
    [{ attempts: 2 }, false],
    [{ attempts: 3 }, true],
    [{ attempts: 4 }, true],
  ])("with execution %o answers %s", async (execution, expected) => {
    expect(await served(execution)).toBe(expected);
  });
});

describe("GET: who holds the task (BP-1246)", () => {
  it("answers who, through what and until when, and none of the keys", async () => {
    const at = new Date("2027-01-01T10:00:00.000Z");
    const hold = { user: TASK, client: "Codex", sessionHash: "s-key", credentialHash: "c-key", takenAt: at, renewedAt: at, from: { status: "ready", assignee: TASK } };
    projectFindOne.mockReturnValue({ lean: async () => ({ columns: [{ id: "ready", label: "Ready", role: "approved", order: 0 }] }) });
    const task = { assignee: TASK, hold, decision: null, relations: [], toObject: () => ({ taskNumber: 1, hold }) };
    const select = vi.fn(() => ({ populate: () => ({ populate: () => Promise.resolve(task) }) }));
    taskFindOne.mockReturnValue({ select });
    const res = await GET(new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`), ctx());
    const body = await res.json();
    expect(select).toHaveBeenCalledWith(expect.stringMatching(/\+hold \+hold\.sessionHash$/));
    expect(body.hold).toMatchObject({ client: "Codex", session: "s-ke", since: "2027-01-01T10:00:00.000Z", expiresAt: "2027-01-01T12:00:00.000Z", back: { column: "Ready", assignee: { username: "maya", fullName: "Maya Stone" } } });
    expect(JSON.stringify(body)).not.toMatch(/-key|Hash/);
  });
});

describe("GET: whether the last run left a journal (BP-1288)", () => {
  const startedAt = new Date("2027-01-01T10:00:00.000Z");
  const served = async (execution: Record<string, unknown>) => {
    const task = { _id: TASK, execution, decision: null, relations: [], toObject: () => ({ taskNumber: 1 }) };
    taskFindOne.mockReturnValue({ select: () => ({ populate: () => ({ populate: () => Promise.resolve(task) }) }) });
    workerFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    return (await GET(new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`), ctx())).json();
  };

  it("says when that run began, and looks only where a run has been and is over", async () => {
    lastRunJournal.mockClear().mockResolvedValue({ startedAt, reported: true });

    expect((await served({ attempts: 0 })).lastRunJournal).toBeUndefined();
    expect((await served({ runId: "r1", startedAt })).lastRunJournal).toBeUndefined();
    expect(lastRunJournal).not.toHaveBeenCalled();
    expect((await served({ startedAt })).lastRunJournal).toBe(startedAt.toISOString());
    lastRunJournal.mockResolvedValue(null);
    expect((await served({ startedAt })).lastRunJournal).toBeUndefined();
  });

  it("says how a run ended only beside the journal of the same run, or where there is none", async () => {
    const result = { outcome: "refused" };
    taskProofs.mockResolvedValue(new Map([[TASK, { pullRequests: [], lastRunWithoutPullRequest: result }]]));
    const ended = async (journal: { startedAt: Date; reported: boolean } | null) => {
      lastRunJournal.mockResolvedValue(journal);
      return (await served({ startedAt })).proof.lastRunWithoutPullRequest;
    };
    expect(await ended({ startedAt, reported: true })).toEqual(result);
    expect(await ended({ startedAt, reported: false })).toBeNull();
    expect(await ended(null)).toEqual(result);
    taskProofs.mockResolvedValue(new Map());
    lastRunJournal.mockResolvedValue(null);
  });
});

describe("GET: whether the run can be stopped", () => {
  it.each([true, false])("says whether it is a machine credential asking: %s", async (asMachine) => {
    const task = { execution: { runId: "r1" }, decision: null, relations: [], toObject: () => ({ taskNumber: 1 }) };
    taskFindOne.mockReturnValue({
      select: () => ({ populate: () => ({ populate: () => Promise.resolve(task) }) }),
    });
    workerFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });

    const headers: HeadersInit = asMachine ? { "x-machine": "1" } : {};
    await GET(new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`, { headers }), ctx());

    expect(runStopView).toHaveBeenCalledWith(expect.anything(), task, expect.objectContaining({ userId: "u1", viaMachineCredential: asMachine }));
  });
});

describe("GET: a child's parent", () => {
  const parent = { _id: "t-epic", taskNumber: 1, title: "Ship the docs", status: "todo" };

  async function served(parents: Map<string, unknown>) {
    const task = {
      _id: "t-child",
      decision: null,
      relations: [],
      toObject: () => ({ taskNumber: 2 }),
    };
    taskFindOne.mockReturnValue({
      select: () => ({ populate: () => ({ populate: () => Promise.resolve(task) }) }),
    });
    workerFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    parentsOf.mockResolvedValueOnce(parents);
    const res = await GET(new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`), ctx());
    return res.json();
  }

  it("is served with the task, as the list serves it", async () => {
    const body = await served(new Map([["t-child", parent]]));

    expect(body.parent).toEqual(parent);
    expect(parentsOf).toHaveBeenCalledWith(expect.anything(), "p1", ["t-child"]);
  });

  it("is null for a task that has none", async () => {
    const body = await served(new Map());

    expect(body.parent).toBeNull();
  });
});

describe("GET: who has each task linked to this one from the other end", () => {
  it("asks both reverse lookups for the assignee, and serves it on every incoming link", async () => {
    const task = { _id: TASK, decision: null, relations: [], toObject: () => ({ taskNumber: 7 }) };
    taskFindOne.mockReturnValue({
      select: () => ({ populate: () => ({ populate: () => Promise.resolve(task) }) }),
    });
    workerFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    const ola = { _id: "u2", username: "ola", fullName: "Ola Nowak" };
    const blocked = { _id: "t-b", taskNumber: 3, title: "Waits on this", status: "todo", assignee: ola };
    const holder = {
      _id: "t-p",
      taskNumber: 1,
      title: "The epic",
      status: "todo",
      assignee: ola,
      relations: [{ task: TASK, type: "parent_of" }],
    };
    const populate = vi.fn();
    populate.mockResolvedValueOnce([blocked]).mockResolvedValueOnce([holder]);
    taskFind.mockReturnValueOnce({ populate }).mockReturnValueOnce({ populate });

    const res = await GET(new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`), ctx());
    const body = await res.json();

    expect(taskFind.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      expect.stringMatching(/\bassignee\b/),
      expect.stringMatching(/\bassignee\b/),
    ]);
    expect(populate.mock.calls).toEqual([
      [{ path: "assignee", select: "username fullName" }],
      [{ path: "assignee", select: "username fullName" }],
    ]);
    expect(body.blocking[0].assignee).toEqual(ola);
    expect(body.relatedFrom).toEqual([{ type: "parent_of", task: expect.objectContaining({ assignee: ola }) }]);
  });

  it("serves each incoming link's archive date and creator, which decide whether its row can be edited (BP-1187)", async () => {
    const task = { _id: TASK, decision: null, relations: [], toObject: () => ({ taskNumber: 7 }) };
    taskFindOne.mockReturnValue({
      select: () => ({ populate: () => ({ populate: () => Promise.resolve(task) }) }),
    });
    workerFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    const holder = {
      _id: "t-p",
      taskNumber: 1,
      title: "The epic",
      status: "todo",
      archivedAt: "2026-12-01T00:00:00.000Z",
      createdBy: "u9",
      relations: [{ task: TASK, type: "parent_of" }],
    };
    const populate = vi.fn();
    populate.mockResolvedValueOnce([]).mockResolvedValueOnce([holder]);
    taskFind.mockReturnValueOnce({ populate }).mockReturnValueOnce({ populate });

    const res = await GET(new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`), ctx());
    const body = await res.json();

    expect(taskFind.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      expect.stringMatching(/\barchivedAt\b.*\bcreatedBy\b/),
      expect.stringMatching(/\barchivedAt\b.*\bcreatedBy\b/),
    ]);
    expect(body.relatedFrom[0].task).toEqual(
      expect.objectContaining({ archivedAt: "2026-12-01T00:00:00.000Z", createdBy: "u9" })
    );
  });
});

describe("GET: an epic's progress", () => {
  const progress = { total: 3, done: 1, byStatus: { done: 1, todo: 2 } };

  async function served(counted: Map<string, unknown>) {
    const task = {
      _id: "t-epic",
      decision: null,
      relations: [],
      toObject: () => ({ taskNumber: 1 }),
    };
    taskFindOne.mockReturnValue({
      select: () => ({ populate: () => ({ populate: () => Promise.resolve(task) }) }),
    });
    workerFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    epicProgressFor.mockResolvedValueOnce(counted);
    const res = await GET(new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`), ctx());
    return res.json();
  }

  it("is served with the task when it has children", async () => {
    const body = await served(new Map([["t-epic", progress]]));

    expect(body.progress).toEqual(progress);
    expect(epicProgressFor).toHaveBeenCalledWith(expect.anything(), "p1", [TASK]);
  });

  it("is left out of a task with none, which is not a task at 0 of 0", async () => {
    const body = await served(new Map());

    expect(body).not.toHaveProperty("progress");
  });
});

describe("GET: what is proven about the task", () => {
  const proof = { pullRequests: [], lastRunWithoutPullRequest: null };
  const task = { _id: TASK, decision: null, relations: [], linkedPRs: [], toObject: () => ({ taskNumber: 1 }) };

  async function served(proofs: Map<string, unknown>) {
    taskFindOne.mockReturnValue({
      select: () => ({ populate: () => ({ populate: () => Promise.resolve(task) }) }),
    });
    workerFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    taskProofs.mockResolvedValueOnce(proofs);
    const res = await GET(new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`), ctx());
    return res.json();
  }

  it("is served with the task, asked of its own board", async () => {
    expect((await served(new Map([[TASK, proof]]))).proof).toEqual(proof);
    expect(taskProofs).toHaveBeenCalledWith(expect.anything(), "p1", [task]);
  });

  it("is left out of a task with neither a pull request nor a run", async () => {
    expect(await served(new Map())).not.toHaveProperty("proof");
  });
});

describe("DELETE .../tasks/:taskId and an agent session's hold (BP-1246)", () => {
  const now = () => new Date();
  const hold = () => ({ user: "u2", client: "Claude Code", sessionHash: "s", credentialHash: "c", takenAt: now(), renewedAt: now() });
  const reads = (...tasks: unknown[]) => {
    const next = () => Promise.resolve(tasks.length > 1 ? tasks.shift() : tasks[0]);
    taskFindOne.mockImplementation(() => ({ select: () => ({ lean: next }), lean: next }));
  };
  const free = { _id: TASK, taskNumber: 7, title: "a", status: "doing", execution: {} };

  beforeEach(() => {
    heldRunRefusal.mockResolvedValue(null);
    projectFindOne.mockReturnValue({ lean: () => Promise.resolve({ key: "TP" }) });
  });

  it("refuses a machine credential and deletes nothing", async () => {
    reads({ ...free, hold: hold() });
    const res = await DELETE(deleteRequest(undefined, true), ctx());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: expect.stringMatching(/^TP-7 is held by .* so it was not deleted/), holdConflict: { client: "Claude Code" } });
    expect(taskDeleteOne).not.toHaveBeenCalled();
  });

  it("refuses when a session takes the task between the read and the delete", async () => {
    reads(free, { ...free, hold: hold() });
    taskDeleteOne.mockResolvedValue({ deletedCount: 0 });
    expect((await DELETE(deleteRequest(undefined, true), ctx())).status).toBe(409);
    expect(taskDeleteOne).toHaveBeenCalledWith(expect.objectContaining({ $nor: [{ "hold.renewedAt": { $gte: expect.any(Date) } }, { "hold.question": { $ne: null } }] }));
    expect(commentDeleteMany).not.toHaveBeenCalled();
  });

  it("lets a person in the app delete it", async () => {
    reads({ ...free, hold: hold() });
    taskDeleteOne.mockResolvedValue({ deletedCount: 1 });
    expect((await DELETE(deleteRequest(), ctx())).status).toBe(200);
  });
});

describe("GET: an agent's question (BP-1267)", () => {
  const ANNA = { _id: "u9", username: "anna", fullName: "Anna", password: "never" };
  const question = (over: object = {}) => ({
    _id: "q2",
    kind: "question",
    askedBy: { kind: "worker", workerId: "w1", runId: "r1", step: "implement", stepName: "Implement", stepIndex: 0 },
    text: "Which database?",
    reason: "It decides the schema",
    options: ["Postgres", "Mongo"],
    recommended: "Postgres",
    state: "open",
    askedIn: "review",
    returnTo: "todo",
    askedAt: new Date("2027-01-01T10:00:00Z"),
    ...over,
  });

  async function served(over: object, { allow = ["edit", "move"], machine = false } = {}) {
    const task = {
      _id: TASK,
      status: "review",
      execution: { lastRunId: "r1" },
      decision: null,
      relations: [],
      toObject: () => ({ taskNumber: 1, question: { leaked: true }, earlierQuestions: [{ leaked: true }] }),
      ...over,
    };
    const select = vi.fn(() => ({ populate: () => ({ populate: () => Promise.resolve(task) }) }));
    taskFindOne.mockReturnValue({ select });
    workerFindOne.mockReturnValue({ select: () => ({ lean: async () => null }) });
    taskVerdict.mockImplementation(async (_db, _user, _project, _task, action) => ({ kind: allow.includes(action) ? "allowed" : "refused" }));
    const res = await GET(
      new Request(`https://app.example.com/api/projects/p1/tasks/${TASK}`, { headers: machine ? { "x-machine": "1" } : {} }),
      ctx()
    );
    expect(select).toHaveBeenCalledWith(expect.stringContaining("+question +earlierQuestions"));
    return res.json();
  }

  it("is served whole to whoever reads the task, without what identifies the run", async () => {
    expect((await served({ question: question() })).question).toEqual({
      id: "q2",
      askedIn: "review",
      returnTo: "todo",
      kind: "question",
      askedBy: { kind: "worker", stepName: "Implement" },
      text: "Which database?",
      reason: "It decides the schema",
      options: ["Postgres", "Mongo"],
      recommended: "Postgres",
      state: "open",
      canAnswer: true,
      askedAt: "2027-01-01T10:00:00.000Z",
      answer: null,
    });
  });

  it.each([
    ["somebody who may not edit", {}, { allow: ["move"] }],
    ["somebody who may not move", {}, { allow: ["edit"] }],
    ["a machine credential", {}, { machine: true }],
    ["a task moved since", { status: "done" }, {}],
  ])("offers no answer to %s", async (_, over, who) => {
    expect((await served({ question: question(), ...over }, who)).question).toMatchObject({ text: "Which database?", canAnswer: false });
  });

  it("shows a session's question as open only while its hold waits on it", async () => {
    const asked = question({ askedBy: { kind: "session", stepName: "", workerId: "", runId: "" }, askedIn: "in_progress" });
    const hold = { user: ANNA, client: "Claude Code", takenAt: new Date(), renewedAt: new Date(), from: { status: "todo" } };
    const over = { status: "in_progress", execution: {} };
    expect((await served({ ...over, question: asked, hold: { ...hold, question: asked._id } })).question).toMatchObject({ state: "open", canAnswer: true });
    expect((await served({ ...over, question: asked, hold })).question).toMatchObject({ state: "closed", canAnswer: false });
    expect((await served({ ...over, question: asked })).question).toMatchObject({ state: "closed", canAnswer: false });
  });

  it("keeps who answered, and the questions before it", async () => {
    const answer = { option: "Postgres", text: "", by: ANNA, at: new Date("2027-01-01T11:00:00Z") };
    const body = await served({
      question: question({ state: "answered", answer }),
      earlierQuestions: [question({ _id: "q1", state: "answered", answer })],
    });

    const by = { _id: "u9", username: "anna", fullName: "Anna" };
    expect(body.question).toMatchObject({ canAnswer: false, answer: { option: "Postgres", by } });
    expect(body.question.answer.by).toEqual(by);
    expect(body.earlierQuestions).toMatchObject([{ id: "q1", canAnswer: false }]);
  });

  describe("what happens next, once it is answered (BP-1285)", () => {
    const answered = question({ state: "answered", answer: { option: "Postgres", text: "", by: ANNA, at: new Date() } });
    const back = { status: "todo", question: answered };
    beforeEach(() =>
      projectFindOne.mockReturnValue({ lean: async () => ({ columns: [{ id: "todo", label: "To Do", role: "approved", order: 0 }, { id: "review", label: "Review", role: "review", order: 1 }] }) })
    );

    it("is the verdict of whether anything will run, while the task waits for the run that reads the answer", async () => {
      expect((await served(back)).handover).toEqual({ willRun: false, why: "it waits for @bartek to accept it in the app" });
    });

    describe("for an approved plan, which every run carries out (BP-1276)", () => {
      const standing = { basis: "b", edited: false, agentPlans: true, ranSince: true, finished: false };
      const decided = (verdict: string) => question({ kind: "plan", state: "answered", answer: { option: "", text: "", verdict, by: ANNA, at: new Date() } });
      const stopped = { status: "todo", question: decided("approved"), execution: { lastRunId: "r2" } };

      it("is said again once a run stopped and the task was put back", async () => {
        planStanding.mockResolvedValue(standing);
        expect((await served(stopped)).handover).toMatchObject({ willRun: false });
        expect(await served({ ...stopped, execution: { runId: "r3", lastRunId: "r3" } })).not.toHaveProperty("handover");
      });

      it.each([{ edited: true }, { finished: true }])("is not said of one that no longer counts: %j", async (over) => {
        planStanding.mockResolvedValue({ ...standing, ...over });
        expect(await served(stopped)).not.toHaveProperty("handover");
      });

      it.each([["answered", { option: "A", text: "", by: ANNA, at: new Date() }], ["closed", undefined]])(
        "is said also where a session asked something since, which is %s",
        async (state, answer) => {
          planStanding.mockResolvedValue(standing);
          const asked = question({ _id: "q3", state, answer, askedBy: { kind: "session", stepName: "", workerId: "", runId: "" } });
          const since = { ...stopped, question: asked, earlierQuestions: [decided("approved")] };
          expect((await served(since)).handover).toMatchObject({ willRun: false });
          planStanding.mockResolvedValue({ ...standing, edited: true });
          expect(await served(since)).not.toHaveProperty("handover");
        }
      );

      it("is not said of a rejected one", async () => {
        planStanding.mockResolvedValue(standing);
        expect(await served({ ...stopped, question: decided("rejected") })).not.toHaveProperty("handover");
      });
    });

    it.each([
      ["while nobody has answered", { question: question() }],
      ["on a task without a question", { status: "todo" }],
      ["once a run has started", { ...back, execution: { runId: "r2", lastRunId: "r2" } }],
      ["once a run has started on a question a session asked", { ...back, question: { ...answered, askedBy: { ...answered.askedBy, kind: "session" } }, execution: { runId: "r2", lastRunId: "r2" } }],
      ["on an answer to a session, which reads it itself", { ...back, question: { ...answered, askedBy: { kind: "session", runId: "" } }, execution: { lastRunId: "" } }],
      ["once a later run has read the answer", { ...back, execution: { lastRunId: "r2" } }],
      ["outside a column work is taken from", { question: answered }],
      ["on an archived task", { ...back, archivedAt: new Date() }],
    ])("is not said %s", async (_name, over) => {
      expect(await served(over)).not.toHaveProperty("handover");
      expect(handoverVerdict).not.toHaveBeenCalled();
    });
  });

  it("is absent from a task no run asked about", async () => {
    const body = await served({});
    expect(body).not.toHaveProperty("question");
    expect(body).not.toHaveProperty("earlierQuestions");
  });
});
