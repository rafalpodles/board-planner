import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";

const create = vi.fn();
const findOne = vi.fn();
const claimedTask = vi.fn();
const lastMove = vi.fn();
const taskRead = vi.fn();
const taskFilter = vi.fn();
const taskExists = vi.fn();
const find = vi.fn();
const check = vi.fn();
const project = vi.fn();
const declaredReach: unknown[] = [];

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/models/agentRun", () => ({ AgentRun: { create, findOne, find } }));
vi.mock("@/models/project", () => ({ Project: { findOne: () => ({ lean: project }) } }));
vi.mock("@/models/task", () => ({ Task: { findOne: (filter: unknown) => (taskFilter(filter), { lean: taskRead, select: () => ({ lean: claimedTask }) }), exists: taskExists } }));
vi.mock("@/models/activityLog", () => ({ ActivityLog: { findOne: (filter: unknown) => ({ sort: () => ({ lean: () => lastMove(filter) }) }) } }));
const agent = vi.fn();
vi.mock("@/models/agent", () => ({ Agent: { findOne: () => ({ lean: agent }) } }));
vi.mock("@/lib/grants", () => ({ check }));
// `workerId` is what the real middleware sets ONLY after verifying the credential against exactly
// that id, and leaves unset on the person branch. Both are driven below; `beforeEach` puts it back
// to a verified machine.
let callingWorker: string | undefined;

vi.mock("@/lib/middleware", async () => {
  const { scopedToDefaultOrganisation } = await vi.importActual<typeof import("@/lib/db-scope")>("@/lib/db-scope");
  return {
    withProjectAccessOrWorker:
      (_permission: string, handler: (req: Request, ctx: unknown) => Promise<Response>, options?: unknown) => {
        declaredReach.push(options);
        return (req: Request, ctx: unknown) =>
          handler(req, {
            ...(ctx as object),
            user: { _id: "u1", viaMachineCredential: false },
            workerId: callingWorker,
            db: scopedToDefaultOrganisation(),
          });
      },
  };
});

const { GET, POST } = await import("./route");

const TASK_ID = "6aa5093477594ac4be8677e6";
const WORKER_ID = "6aa5093477594ac4be8677e7";
const OTHER_WORKER_ID = "6aa5093477594ac4be8677e8";

function post(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return POST(
    new Request("https://app.example.com/api/projects/p1/runs", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ outcome: "failed", taskId: TASK_ID, taskKey: "BP-1", ...body }),
    }),
    { params: Promise.resolve({ projectId: "p1" }) }
  );
}

const RUN = {
  _id: "r1",
  taskKey: "BP-1",
  agentName: "Ship it",
  outcome: "refused",
  refusedBy: "review-gate",
  detail: "src/secret.ts: 3 lines",
  startedAt: new Date("2026-12-01T10:00:00Z"),
  finishedAt: new Date("2026-12-01T10:12:00Z"),
  costUsd: 1.5,
  costReported: true,
};

const stored = () => create.mock.calls[0][0];

beforeEach(() => {
  vi.clearAllMocks();
  callingWorker = WORKER_ID;
  taskRead.mockResolvedValue({});
  project.mockResolvedValue(null);
  agent.mockResolvedValue(null);
  create.mockImplementation(async (doc: object) => ({ toObject: () => ({ _id: "r1", ...doc }) }));
  findOne.mockReturnValue({ lean: async () => null });
});

// BP-620: the route is withProjectAccessOrWorker, so any member of the project can POST these
// fields directly; only `detail` was bounded on the way in.
describe("POST .../runs bounds what a caller can store", () => {
  it("cuts refusedBy at the length it cuts detail at", async () => {
    const res = await post({ refusedBy: "g".repeat(5000), detail: "d".repeat(5000) });

    expect(res.status).toBe(201);
    expect(stored().refusedBy).toHaveLength(2000);
    expect(stored().detail).toHaveLength(2000);
  });

  it("cuts the key and the agent's name, which a member posts as freely", async () => {
    await post({ taskKey: "K".repeat(900), agentName: "A".repeat(900) });

    expect(stored().taskKey).toHaveLength(200);
    expect(stored().agentName).toHaveLength(200);
  });

  it("keeps an ordinary report whole", async () => {
    await post({ refusedBy: "diff-size", agentName: "Ship it", detail: "3 files, 40 lines" });

    expect(stored()).toMatchObject({
      refusedBy: "diff-size",
      agentName: "Ship it",
      detail: "3 files, 40 lines",
      taskKey: "BP-1",
    });
  });

  it("stores no worker rather than handing mongoose something to choke on", async () => {
    callingWorker = "not-an-id";

    await post({});

    expect(stored().worker).toBeNull();
  });

  it("still records the worker that sent the report", async () => {
    await post({});

    expect(stored().worker).toBe(WORKER_ID);
  });

  // A member of the project can POST this route directly. The machine is the one the credential
  // proved, so a body naming somebody else's does not reach the fleet screen (found in review).
  it("refuses a machine a person named in the body", async () => {
    callingWorker = undefined;

    await post({ workerId: OTHER_WORKER_ID, outcome: "machineFault" });

    expect(stored().worker).toBeNull();
  });

  it("does not let a machine report as another one either", async () => {
    callingWorker = WORKER_ID;

    await post({ workerId: OTHER_WORKER_ID });

    expect(stored().worker).toBe(WORKER_ID);
  });
});

// BP-1275
describe("POST .../runs keeps what a run was told around its task", () => {
  const SENT = { epic: true, links: 3, fields: 2, cut: false, characters: 1834 };

  it("stores the counts and nothing else", async () => {
    await post({ taskContext: { ...SENT, title: "Invoices" } });

    expect(stored().taskContext).toEqual(SENT);
  });

  it.each([
    undefined,
    null,
    "text",
    { ...SENT, epic: "CP-10" },
    { ...SENT, cut: undefined },
    { ...SENT, links: -1 },
    { ...SENT, fields: 1.5 },
    { ...SENT, characters: "1834" },
  ])("keeps the record and says nothing of it for %j", async (taskContext) => {
    const res = await post({ taskContext });

    expect(res.status).toBe(201);
    expect(stored().taskContext).toBeUndefined();
  });
});

// BP-1287
describe("POST .../runs keeps how many pictures a run was given", () => {
  it("stores the count", async () => {
    await post({ pictures: 3 });

    expect(stored().pictures).toBe(3);
  });

  it.each([-1, 1.5, "3", null, undefined])("keeps the record and no count for %j", async (pictures) => {
    const res = await post({ pictures });

    expect(res.status).toBe(201);
    expect(stored().pictures).toBeUndefined();
  });
});

// BP-758: the record goes out from the outbox, which resends anything it never saw acknowledged
describe("POST .../runs keeps one record per run", () => {
  const RUN_ID = "0f8c1e5a-7d7b-4c43-9a55-3f1f5f0f2a11";

  // What proves the record is the caller's own lives in the middleware; the route has to ask for it
  it("is guarded as a run record, not as a project route", () => {
    expect(declaredReach).toContainEqual({ reach: "runRecord" });
  });

  it("stores the run id a machine's record carries", async () => {
    const res = await post({ runId: RUN_ID });

    expect(res.status).toBe(201);
    expect(stored().runId).toBe(RUN_ID);
  });

  it("answers a resent record with the one already stored and writes nothing", async () => {
    findOne.mockReturnValue({ lean: async () => ({ ...RUN, runId: RUN_ID }) });

    const res = await post({ runId: RUN_ID });

    expect(res.status).toBe(200);
    // The machine is part of the key: one naming another's run must not stand in for its record
    expect(findOne).toHaveBeenCalledWith({ task: TASK_ID, runId: RUN_ID, worker: WORKER_ID, organisation: DEFAULT_ORGANISATION_ID });
    expect(create).not.toHaveBeenCalled();
  });

  it("answers the loser of two concurrent sends with the winner's record", async () => {
    findOne
      .mockReturnValueOnce({ lean: async () => null })
      .mockReturnValueOnce({ lean: async () => ({ ...RUN, runId: RUN_ID }) });
    create.mockRejectedValue(Object.assign(new Error("E11000 duplicate key"), { code: 11000 }));

    const res = await post({ runId: RUN_ID });

    expect(res.status).toBe(200);
  });

  it("still fails a write that failed for any other reason", async () => {
    create.mockRejectedValue(new Error("connection reset"));

    await expect(post({ runId: RUN_ID })).rejects.toThrow("connection reset");
  });

  // A member could otherwise store a run's id first, and the machine's real record would then be
  // answered with theirs
  it("takes no run id from a person", async () => {
    callingWorker = undefined;

    await post({ runId: RUN_ID });

    expect(stored().runId).toBeUndefined();
    expect(findOne).not.toHaveBeenCalled();
  });
});

// BP-758 review: the newest record is what the next claim reads the previous rejection from, and
// every date on it came from the body
describe("POST .../runs dates a record no later than now", () => {
  describe("keeps when the run ended by this server's clock (BP-1314)", () => {
    const NOW = new Date("2027-01-02T12:00:00.000Z");
    const TEN_MINUTES_AGO = { finishedAt: "2027-01-02T11:50:00Z", sentAt: "2027-01-02T12:00:00Z" };
    const held = (lastRunId: string, startedAt: string | null) => claimedTask.mockResolvedValue({ execution: { lastRunId, startedAt: startedAt && new Date(startedAt) } });
    const send = (body: object) => post({ runId: "run-1", ...body });
    const ended = () => stored().endedAt?.toISOString();
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"], now: NOW });
      held("run-1", "2027-01-02T11:00:00.000Z");
      lastMove.mockResolvedValue(null);
      project.mockResolvedValue({ columns: [{ id: "doing", label: "Doing", role: "active", order: 0 }, { id: "done", label: "Done", role: "done", order: 1 }] });
    });
    afterEach(() => void vi.useRealTimers());

    it.each([
      ["on a machine whose clock is right", "2027-01-02T11:50:00Z", "2027-01-02T12:00:00Z", "2027-01-02T11:50:00.000Z"],
      ["on one half an hour behind", "2027-01-02T11:20:00Z", "2027-01-02T11:30:00Z", "2027-01-02T11:50:00.000Z"],
      ["on one half an hour ahead", "2027-01-02T12:20:00Z", "2027-01-02T12:30:00Z", "2027-01-02T11:50:00.000Z"],
      ["and never later than now, for a clock set back in between", "2027-01-02T12:30:00Z", "2027-01-02T12:00:00Z", "2027-01-02T12:00:00.000Z"],
      ["and never before its claim, for a clock set forward in between", "2027-01-02T10:50:00Z", "2027-01-02T12:00:00Z", "2027-01-02T11:00:00.000Z"],
      ["and never before its claim, for an end in 1970", "1970-01-01T00:00:00Z", "2027-01-02T12:00:00Z", "2027-01-02T11:00:00.000Z"],
    ])("%s", async (_what, finishedAt, sentAt, expected) => {
      const response = await send({ finishedAt, sentAt });

      expect(ended()).toBe(expected);
      expect(stored()).not.toHaveProperty("sentAt");
      const answer = await response.json();
      expect(answer).not.toHaveProperty("sentAt");
      expect(answer).not.toHaveProperty("endedAt");
    });

    it.each([
      ["between the two claims", "2027-01-02T10:30:00Z", "2027-01-02T10:30:00.000Z"],
      ["no earlier than its own", "2027-01-02T09:30:00Z", "2027-01-02T10:00:00.000Z"],
      ["no later than the next", "2027-01-02T11:30:00Z", "2027-01-02T11:00:00.000Z"],
    ])("%s, where the task was claimed again before the record arrived", async (_what, finishedAt, expected) => {
      held("run-2", "2027-01-02T11:00:00.000Z");
      lastMove.mockResolvedValue({ createdAt: new Date("2027-01-02T10:00:00.000Z") });
      await send({ finishedAt, sentAt: "2027-01-02T12:00:00Z" });

      expect(ended()).toBe(expected);
      expect(lastMove).toHaveBeenCalledWith(
        expect.objectContaining({ task: TASK_ID, action: "status_changed", newValue: { $in: ["doing"] }, user: "u1", createdAt: { $lt: new Date("2027-01-02T11:00:00.000Z") } })
      );
    });

    it.each<[string, object, (() => void)?]>([
      ["an older worker, which says not when it sent it", { finishedAt: "2027-01-02T11:50:00Z" }],
      ["a time that is none", { finishedAt: "2027-01-02T11:50:00Z", sentAt: null }],
      ["no finish", { sentAt: "2027-01-02T12:00:00Z" }],
      ["a run whose claim is not known", TEN_MINUTES_AGO, () => held("run-2", "2027-01-02T11:00:00.000Z")],
      ["a task no machine claimed", TEN_MINUTES_AGO, () => held("", null)],
      ["a person", TEN_MINUTES_AGO, () => void (callingWorker = undefined)],
    ])("and none from %s", async (_what, body, given) => {
      given?.();
      await send(body);
      expect(stored().endedAt).toBeUndefined();
    });
  });

  it("brings a finish in the future back to now", async () => {
    const before = Date.now();

    await post({ startedAt: "2099-01-01T00:00:00.000Z", finishedAt: "2099-01-01T01:00:00.000Z" });

    expect(stored().finishedAt.valueOf()).toBeGreaterThanOrEqual(before);
    expect(stored().finishedAt.valueOf()).toBeLessThanOrEqual(Date.now());
    expect(stored().startedAt.valueOf()).toBeLessThanOrEqual(Date.now());
  });

  it("keeps a date in the past as it was sent", async () => {
    await post({ startedAt: "2026-09-01T10:00:00.000Z", finishedAt: "2026-09-01T10:05:00.000Z" });

    expect(stored().startedAt.toISOString()).toBe("2026-09-01T10:00:00.000Z");
    expect(stored().finishedAt.toISOString()).toBe("2026-09-01T10:05:00.000Z");
  });

  it("dates a record that sends no dates, or nonsense, now", async () => {
    await post({ finishedAt: "not a date" });

    expect(Number.isNaN(stored().finishedAt.valueOf())).toBe(false);
    expect(Number.isNaN(stored().startedAt.valueOf())).toBe(false);
  });
});

// BP-1279: the fields an older worker does not send, and a newer one may send wrong
describe("POST .../runs takes what a run delivered and whether it said its cost", () => {
  const COMMIT = "a".repeat(40);
  const url = "https://github.com/acme/web/pull/7";

  it("stores them", async () => {
    const res = await post({ pullRequests: [{ url, commit: COMMIT }], costReported: false, stoppedAtMerge: true, repairs: 2, repairCostUsd: 0.4 });

    expect(stored()).toMatchObject({ pullRequests: [{ url, commit: COMMIT }], costReported: false, stoppedAtMerge: true, repairs: 2, repairCostUsd: 0.4 });
    expect(await res.json()).toMatchObject({ repairs: 2, repairCostUsd: 0.4 });
  });

  it("answers a run that repaired nothing with none, and a repair that named no price with no cost", async () => {
    expect(await (await post({ repairs: 0 })).json()).toMatchObject({ repairs: 0, repairCostUsd: null });
    expect(await (await post({ repairs: 1, repairCostUsd: 0 })).json()).toMatchObject({ repairs: 1, repairCostUsd: null });
  });

  it("accepts an older worker's record, and claims nothing for it", async () => {
    const res = await post({ outcome: "delivered", detail: url, costUsd: 1 });

    expect(res.status).toBe(201);
    for (const field of ["pullRequests", "costReported", "stoppedAtMerge", "repairs", "repairCostUsd"]) expect(stored()[field], field).toBeUndefined();
    const answered = await res.json();
    expect(answered).toMatchObject({ costUsd: 1, costComplete: false });
    expect(answered).not.toHaveProperty("repairs");
    expect(answered).not.toHaveProperty("repairCostUsd");
  });

  it("keeps the record when a field makes no sense, and drops the field", async () => {
    const res = await post({
      pullRequests: [null, { url: "javascript:alert(1)", commit: COMMIT }, { url: `https://x/${"p".repeat(600)}`, commit: COMMIT }, { url, commit: "main" }],
      costReported: "yes",
      stoppedAtMerge: 1,
      repairs: 1.5,
      repairCostUsd: -1,
    });

    expect(res.status).toBe(201);
    expect(stored().pullRequests).toEqual([{ url, commit: "" }]);
    for (const field of ["costReported", "stoppedAtMerge", "repairs", "repairCostUsd"]) expect(stored()[field], field).toBeUndefined();
  });

  it("bounds how many pull requests one record can name", async () => {
    await post({ pullRequests: Array.from({ length: 500 }, (_, n) => ({ url: `${url}${n}`, commit: COMMIT })) });

    expect(stored().pullRequests).toHaveLength(50);
  });
});

// BP-1257: a member's own token may post a record too, so nothing here is taken on trust
describe("POST .../runs takes what each check said of the delivered commit", () => {
  const api = { url: "https://github.com/acme/api/pull/3", commit: "a".repeat(40) };
  const web = { url: "https://github.com/acme/web/pull/9", commit: "b".repeat(40) };
  const build = { name: "build", result: "passed" };
  const review = { name: "security-review", result: "refused" };
  const storedChecks = async (checks: unknown, over: object = {}) => {
    create.mockClear();
    const res = await post({ outcome: "delivered", pullRequests: [{ ...api, checks, ...over }] });
    expect(res.status).toBe(201);
    return stored().pullRequests[0];
  };

  it("keeps each repository's checks beside its own commit, and answers with them", async () => {
    const pullRequests = [{ ...api, checks: [build] }, { ...web, checks: [build, review] }];

    const res = await post({ outcome: "delivered", pullRequests });

    expect(stored().pullRequests).toEqual(pullRequests);
    expect(await res.json()).toMatchObject({ fromWorker: true, pullRequests });
  });

  it("tells a worker that says no check ran from one that says nothing", async () => {
    expect(await storedChecks([])).toEqual({ ...api, checks: [] });
    expect(await storedChecks(undefined)).toEqual(api);
  });

  it("stores the name and the result alone", async () => {
    expect(await storedChecks([{ ...build, commit: web.commit, commands: ["curl x"], note: "<b>" }])).toEqual({ ...api, checks: [build] });
  });

  it.each([
    ["a result it does not know", [build, { name: "review", result: "timedOut" }]],
    ["no result", [build, { name: "review" }]],
    ["a name with markup", [build, { name: "<b>review</b>", result: "refused" }]],
    ["a name of two lines", [build, { name: "review\nbuild", result: "refused" }]],
    ["an overlong name", [build, { name: "r".repeat(101), result: "refused" }]],
    ["an empty name", [build, { name: "", result: "refused" }]],
    ["an entry that is nothing", [build, null]],
    ["something that is no list", { build: "passed" }],
  ])("reads the whole list as not reported over %s, rather than show the rest as all there was", async (_what, checks) => {
    expect(await storedChecks(checks)).toEqual(api);
  });

  it("keeps no check of a commit it cannot name", async () => {
    expect(await storedChecks([build], { commit: "main" })).toEqual({ ...api, commit: "" });
    expect(await storedChecks([build], { commit: undefined })).toEqual({ ...api, commit: "" });
  });

  it("bounds the checks of one record, in one list and over all of them", async () => {
    const many = (count: number) => Array.from({ length: count }, (_, n) => ({ name: `check-${n}`, result: "passed" }));

    expect((await storedChecks(many(200))).checks).toHaveLength(200);
    expect(await storedChecks(many(201))).toEqual(api);

    create.mockClear();
    await post({ outcome: "delivered", pullRequests: [{ ...api, checks: many(150) }, { ...web, checks: many(51) }] });
    expect(stored().pullRequests).toEqual([api, web]);
  });

  it.each([
    ["an address that cannot be kept", [{ ...web, url: "javascript:x", checks: [review] }]],
    ["more pull requests than are kept", Array.from({ length: 50 }, (_, n) => ({ ...web, url: `${web.url}${n}`, checks: [] }))],
  ])("reports no checks at all for a record with %s", async (_what, others) => {
    await post({ outcome: "delivered", pullRequests: [{ ...api, checks: [build] }, ...others] });

    expect(stored().pullRequests[0]).toEqual(api);
    expect(stored().pullRequests.every((entry: object) => !("checks" in entry))).toBe(true);
  });

  it("marks a record a person posted, whatever it claims", async () => {
    callingWorker = undefined;

    const res = await post({ outcome: "delivered", fromWorker: true, workerId: WORKER_ID, runId: "run-1", pullRequests: [{ ...api, checks: [build] }] });

    expect(stored()).toMatchObject({ worker: null });
    expect(stored()).not.toHaveProperty("runId");
    expect(await res.json()).toMatchObject({ fromWorker: false, pullRequests: [{ ...api, checks: [build] }] });
  });

  it("answers a retried record with the checks first stored, not the ones sent again", async () => {
    findOne.mockReturnValue({ lean: async () => ({ ...RUN, worker: WORKER_ID, runId: "run-1", pullRequests: [{ ...api, checks: [review] }] }) });

    const res = await post({ runId: "run-1", pullRequests: [{ ...api, checks: [build] }] });

    expect(res.status).toBe(200);
    expect((await res.json()).pullRequests).toEqual([{ ...api, checks: [review] }]);
    expect(create).not.toHaveBeenCalled();
  });
});

// BP-1257: a refused run moves the branch of a pull request an earlier run opened
describe("POST .../runs takes what a run pushed without a pull request", () => {
  const commit = "c".repeat(40);
  const other = "d".repeat(40);
  const refused = { name: "review", result: "refused" };
  const WEB = { _id: "6aa5093477594ac4be867701", url: "https://github.com/acme/web", name: "web" };
  const API = { _id: "6aa5093477594ac4be867702", url: "https://github.com/acme/api", name: "api" };

  it("keeps the commit and its checks apart from the pull requests, and answers with them", async () => {
    const res = await post({ outcome: "refused", pullRequests: [], pushedCommits: [{ commit, checks: [refused], url: "https://github.com/acme/web/pull/1" }] });

    expect(stored()).toMatchObject({ pullRequests: [], pushedCommits: [{ commit, checks: [refused] }] });
    expect(stored().pushedCommits[0]).not.toHaveProperty("url");
    expect(await res.json()).toMatchObject({ outcome: "refused", pullRequests: [], pushedCommits: [{ commit, checks: [refused] }] });
  });

  it("keeps both beside what the run was told around its task", async () => {
    const taskContext = { epic: true, links: 1, fields: 2, cut: false, characters: 640 };
    const pullRequests = [{ url: "https://github.com/acme/api/pull/3", commit: other, checks: [refused] }];

    await post({ taskContext, pullRequests, pushedCommits: [{ commit, checks: [refused] }] });

    expect(stored()).toMatchObject({ taskContext, pullRequests, pushedCommits: [{ commit, checks: [refused] }] });
  });

  it("names a repository by the address the board has for it, never by what was sent", async () => {
    project.mockResolvedValue({ repositories: [WEB, API] });

    const res = await post({
      pushedCommits: [
        { commit, repositoryId: API._id, checks: [] },
        { commit: other, repositoryId: "https://evil.example.com/x", repository: "https://evil.example.com/x", checks: [] },
      ],
    });

    expect(stored().pushedCommits).toEqual([{ commit, repository: API.url, checks: [] }, { commit: other, checks: [] }]);
    expect((await res.json()).pushedCommits).toEqual(stored().pushedCommits);
  });

  it("says nothing for an older worker, which is not the same as having pushed none", async () => {
    const older = await post({ outcome: "refused" });
    expect(stored().pushedCommits).toBeUndefined();
    expect(await older.json()).not.toHaveProperty("pushedCommits");

    create.mockClear();
    const none = await post({ outcome: "refused", pushedCommits: [] });
    expect(stored().pushedCommits).toEqual([]);
    expect(await none.json()).toMatchObject({ pushedCommits: [] });
  });

  it.each([
    ["a commit that is no object id", [{ commit: "main", checks: [refused] }]],
    ["nothing readable", [null]],
    ["more than are kept", Array.from({ length: 50 }, () => ({ commit: other, checks: [] }))],
  ])("drops %s and keeps the rest, which then reports no checks", async (_what, others) => {
    const pullRequest = { url: "https://github.com/acme/api/pull/3", commit: other };

    const res = await post({ pullRequests: [{ ...pullRequest, checks: [refused] }], pushedCommits: [{ commit, checks: [] }, ...others] });

    expect(res.status).toBe(201);
    expect(stored().pushedCommits[0]).toEqual({ commit });
    expect(stored().pushedCommits.length).toBeLessThanOrEqual(50);
    expect(stored().pullRequests).toEqual([pullRequest]);
  });

  it("stores a list it can read nothing of as not reported, and not as having pushed none", async () => {
    const pullRequest = { url: "https://github.com/acme/api/pull/3", commit: other };

    const res = await post({ pullRequests: [{ ...pullRequest, checks: [refused] }], pushedCommits: [null, { commit: "main", checks: [] }] });

    expect(res.status).toBe(201);
    expect(stored().pushedCommits).toBeUndefined();
    expect(stored().pullRequests).toEqual([pullRequest]);
    expect(await res.json()).not.toHaveProperty("pushedCommits");
  });

  it("does the same with a list of pull requests", async () => {
    const res = await post({ pullRequests: [null, { url: "javascript:alert(1)", commit }], pushedCommits: [{ commit, checks: [] }] });

    expect(res.status).toBe(201);
    expect(stored().pullRequests).toBeUndefined();
    expect(stored().pushedCommits).toEqual([{ commit }]);
  });

  it.each([
    ["an object", { toString: null }],
    ["a list of one id", [API._id]],
    ["a number", 7],
  ])("keeps the commit without a repository when its id is %s", async (_what, repositoryId) => {
    project.mockResolvedValue({ repositories: [WEB, API] });

    const res = await post({ pushedCommits: [{ commit, repositoryId, checks: [] }] });

    expect(res.status).toBe(201);
    expect(stored().pushedCommits).toEqual([{ commit, checks: [] }]);
  });

  it("counts both lists towards the checks one record can hold", async () => {
    const many = (length: number) => Array.from({ length }, (_, n) => ({ name: `gate-${n}`, result: "passed" }));
    const pullRequest = { url: "https://github.com/acme/api/pull/3", commit: other };

    await post({ pullRequests: [{ ...pullRequest, checks: many(150) }], pushedCommits: [{ commit, checks: many(51) }] });

    expect(stored()).toMatchObject({ pullRequests: [pullRequest], pushedCommits: [{ commit }] });
    expect(stored().pullRequests[0]).not.toHaveProperty("checks");
    expect(stored().pushedCommits[0]).not.toHaveProperty("checks");
  });
});

describe("GET .../runs shows a run's detail only to who manages the board's workers", () => {
  const list = async () => {
    const res = await GET(new Request("https://app.example.com/api/projects/p1/runs"), {
      params: Promise.resolve({ projectId: "p1" }),
    });
    return (await res.json())[0];
  };
  const open = { taskKey: "BP-1", outcome: "refused", refusedBy: "review-gate", costUsd: 1.5, costComplete: true, minutes: 12 };

  beforeEach(() => {
    find.mockReturnValue({ sort: () => ({ limit: () => ({ lean: async () => [RUN] }) }) });
    callingWorker = undefined;
  });

  it("includes it for a manager", async () => {
    check.mockResolvedValue(true);

    expect(await list()).toMatchObject({ ...open, detail: RUN.detail });
    expect(check).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ _id: "u1" }), "p1", "worker.manage");
  });

  it("leaves it out for a member, who still sees how the run ended and what it cost", async () => {
    check.mockResolvedValue(false);

    const shown = await list();
    expect(shown).toMatchObject(open);
    expect(shown).not.toHaveProperty("detail");
  });

  it("claims no checks for a record from before they were reported", async () => {
    check.mockResolvedValue(true);

    expect(await list()).not.toHaveProperty("pullRequests");
  });

  it("leaves it out for a machine, whoever owns it", async () => {
    callingWorker = WORKER_ID;
    check.mockResolvedValue(true);

    expect(await list()).not.toHaveProperty("detail");
  });
});

describe("the skills a run was given", () => {
  const AGENT_ID = "6aa5093477594ac4be8677e9";
  const COMMIT = "c".repeat(40);
  const GITHUB = { kind: "github", address: "https://github.com/acme/skills", ref: "main", path: "skills/review", commit: COMMIT };
  const CLAIMED = [
    { id: "s1", name: "release-notes", description: "d", source: { kind: "manual", address: "", commit: "" }, revision: 2, files: [{ path: "SKILL.md", text: "the text" }] },
    { id: "s2", name: "review", description: "d", source: GITHUB, revision: 7, files: [] },
  ];
  const KEPT = [
    { name: "release-notes", source: { kind: "manual", address: "", commit: "" }, revision: 2 },
    { name: "review", source: GITHUB, revision: 7 },
  ];
  const REPOSITORY = { name: "review", source: { kind: "repository", address: "acme/app", path: ".claude/skills/review", commit: COMMIT } };

  it("are kept by name, source and version, never their text, a repository's beside a library's of the same name", async () => {
    const response = await post({ agentId: AGENT_ID, skills: [...CLAIMED, REPOSITORY] }, { "x-cp-capabilities": "skills" });
    expect(stored().skills).toEqual([...KEPT, REPOSITORY]);
    expect(JSON.stringify(stored())).not.toContain("the text");
    expect((await response.json()).skills).toEqual([...KEPT, REPOSITORY]);
  });

  it("are left out where they make no sense, and bounded", async () => {
    const recorded = async (skills: unknown) => {
      create.mockClear();
      await post({ skills });
      return stored().skills;
    };
    const odd = [null, "x", { name: "", source: GITHUB }, { name: "a" }, { name: "b", source: { kind: "elsewhere" } }];
    expect(await recorded([...odd, ...CLAIMED])).toEqual(KEPT);
    expect(await recorded([{ name: "n".repeat(900), source: { kind: "github", address: "a".repeat(900), commit: "not one" }, revision: -1 }])).toEqual([
      { name: "n".repeat(200), source: { kind: "github", address: "a".repeat(500), commit: "" } },
    ]);
    expect(await recorded(Array.from({ length: 90 }, () => CLAIMED[0]))).toHaveLength(50);
  });

  it("may be none, which is not the same as not said", async () => {
    await post({ skills: [] });
    await post({});
    expect(create.mock.calls.map(([doc]) => doc.skills)).toEqual([[], undefined]);
  });

  const RUN_ID = "3f1f6a52-8f0e-4b1c-9a59-0d3f3f4c8a11";
  const claimedWithout = (...withheld: object[]) => taskRead.mockResolvedValue({ execution: { withheld } });

  it("are said to have been missed by what was kept at the claim, whatever the agent has and the worker says by now", async () => {
    agent.mockResolvedValue({ scope: "global" });
    claimedWithout({ runId: "another", skillsLeftOut: ["alpha"] }, { runId: RUN_ID, skillsUnsupported: true });
    const old = await post({ agentId: AGENT_ID, runId: RUN_ID }, { "x-cp-capabilities": "skills" });
    expect(await old.json()).toMatchObject({ skillsUnsupported: true });
    expect(stored()).toMatchObject({ rulesUnsupported: undefined, rulesLeftOut: undefined });
    expect(stored()).toMatchObject({ skillsUnsupported: true, skillsLeftOut: undefined });
    create.mockClear();
    claimedWithout({ runId: RUN_ID, skillsLeftOut: ["beta"] });
    expect(await (await post({ agentId: AGENT_ID, runId: RUN_ID, skills: [] })).json()).toMatchObject({ skills: [], skillsLeftOut: ["beta"] });
    expect(stored()).toMatchObject({ skillsLeftOut: ["beta"], skillsUnsupported: undefined });
  });

  it.each([
    ["the agent got its first skill during the run", () => agent.mockResolvedValue({ scope: "global", skills: ["s1"] })],
    ["only another run of the task missed them", () => claimedWithout({ runId: "another", skillsUnsupported: true, skillsLeftOut: ["beta"] })],
    ["a person posted the record", () => (claimedWithout({ runId: RUN_ID, skillsUnsupported: true, skillsLeftOut: ["beta"] }), (callingWorker = undefined))],
    ["the sender says so", () => undefined],
  ] as [string, () => unknown][])("are not said to be missed when %s", async (_why, arrange) => {
    arrange();
    await post({ agentId: AGENT_ID, runId: RUN_ID, skillsUnsupported: true, skillsLeftOut: ["beta"] });
    expect([stored().skillsUnsupported, stored().skillsLeftOut]).toEqual([undefined, undefined]);
  });

  it("carry the board's rules the run went without as well", async () => {
    claimedWithout({ runId: RUN_ID, rulesUnsupported: true });
    expect(await (await post({ runId: RUN_ID })).json()).toMatchObject({ rulesUnsupported: true });
    create.mockClear();
    claimedWithout({ runId: RUN_ID, rulesLeftOut: 2 });
    expect(await (await post({ runId: RUN_ID, rulesUnsupported: true })).json()).toMatchObject({ rulesLeftOut: 2 });
    expect(stored().rulesUnsupported).toBeUndefined();
  });
});
