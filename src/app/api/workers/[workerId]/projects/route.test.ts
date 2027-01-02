import { describe, it, expect, vi, beforeEach } from "vitest";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";

const getAuthUser = vi.fn();
const accessibleProjectIds = vi.fn();
const ownerReachableProjectIds = vi.fn();
const workerFindOne = vi.fn();
const workerFindOthers = vi.fn();
const workerUpdateOne = vi.fn();
const projectFind = vi.fn();
const projectUpdateOne = vi.fn();
const logInstanceAudit = vi.fn();
const raiseBoardVersion = vi.hoisted(() => vi.fn());
vi.mock("@/lib/board-version", () => ({ raiseBoardVersion }));
let ownedByCaller: string[] = [];
const projectIdsPermitting = vi.fn(async (_db: unknown, user: { role: string }, ids: string[]) =>
  new Set(user.role === "admin" ? ids : ids.filter((id) => ownedByCaller.includes(id)))
);

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/instanceAudit", () => ({ logInstanceAudit }));
vi.mock("@/lib/auth", () => ({
  getAuthUser,
  RateLimitError: class RateLimitError extends Error {},
}));
vi.mock("@/lib/grants", () => ({ accessibleProjectIds, projectIdsPermitting, check: vi.fn() }));
vi.mock("@/models/user", () => ({ User: {} }));
vi.mock("@/models/task", () => ({ Task: {} }));
// The filter is honoured rather than discarded. A stub that answers every query with the same rows
// makes `find({_id: {$in: wanted}})` look like it returned projects the route had already refused —
// which is a failing assertion about the stub, not about the code.
vi.mock("@/models/project", () => ({
  Project: {
    find: (query?: { _id?: { $in?: string[] } }) => ({
      select: () => ({
        lean: async () => {
          const all = await projectFind();
          const wanted = query?._id?.$in;
          return wanted ? all.filter((p: { _id: string }) => wanted.includes(String(p._id))) : all;
        },
      }),
    }),
    updateOne: projectUpdateOne,
  },
}));
vi.mock("@/models/worker", () => ({
  Worker: {
    findOne: () => ({ select: workerFindOne }),
    find: () => ({ select: workerFindOthers }),
    updateOne: workerUpdateOne,
  },
}));
vi.mock("@/lib/worker-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worker-service")>();
  return { ...actual, ownerReachableProjectIds };
});

const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { GET, PUT } = await import("./route");

const WORKER_ID = "69a52e3b399b27d3cbb2c5a5";
const OWNER_ID = "6a732075133f935b19154cd2";
const SERVED = "69a52e3b399b27d3cbb2c5b1";
const OFF = "69a52e3b399b27d3cbb2c5b2";
const REMOTE = "git@github.com:owner/repo.git";

const OWNER = { _id: OWNER_ID, role: "member" };
const ADMIN = { _id: "admin-1", role: "admin" };

function ctx() {
  return { params: Promise.resolve({ workerId: WORKER_ID }) } as never;
}

function putRequest(body: unknown) {
  return new Request(`http://localhost/api/workers/${WORKER_ID}/projects`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const getRequest = () => new Request(`http://localhost/api/workers/${WORKER_ID}/projects`);

beforeEach(() => {
  vi.clearAllMocks();
  ownedByCaller = [];
  getAuthUser.mockResolvedValue(OWNER);
  accessibleProjectIds.mockResolvedValue(null);
  ownerReachableProjectIds.mockResolvedValue(null);
  workerFindOne.mockResolvedValue({
    _id: WORKER_ID,
    name: "rig-mac",
    host: "mac.home",
    owner: OWNER_ID,
    repos: [{ remote: REMOTE, path: "/checkouts/BP" }],
    desiredProjects: undefined,
  });
  workerFindOthers.mockResolvedValue([]);
  projectFind.mockResolvedValue([
    { _id: SERVED, key: "BP", name: "Board Planner", githubRepo: "owner/repo", worker: { enabled: true } },
    { _id: OFF, key: "SB", name: "Sandbox", githubRepo: "owner/sandbox", worker: { enabled: false } },
  ]);
});

describe("GET the picker's own view", () => {
  it("carries every reachable project, with the served one already ticked", async () => {
    const json = await (await GET(getRequest(), ctx())).json();

    expect(json.catalogue).toEqual([
      expect.objectContaining({ key: "BP", servedHere: true, wanted: true }),
      expect.objectContaining({ key: "SB", servedHere: false, workersEnabled: false }),
    ]);
  });

  // The screen has to know before it renders whether a switched-off project is tickable here or
  // only somewhere else, or it promises something the PUT will not do.
  it("says per project whether this person can switch workers on while they are here", async () => {
    const canEnable = async () =>
      Object.fromEntries(
        ((await (await GET(getRequest(), ctx())).json()).catalogue as { key: string; canEnable: boolean }[]).map(
          (row) => [row.key, row.canEnable]
        )
      );

    expect(await canEnable()).toEqual({ BP: false, SB: false });

    ownedByCaller = [OFF];
    expect(await canEnable()).toEqual({ BP: false, SB: true });

    getAuthUser.mockResolvedValue(ADMIN);
    expect(await canEnable()).toEqual({ BP: true, SB: true });
  });

  it("offers nobody the switch on a project an admin has locked, not even an admin", async () => {
    getAuthUser.mockResolvedValue(ADMIN);
    projectFind.mockResolvedValue([
      { _id: OFF, key: "SB", name: "Sandbox", githubRepo: "owner/sandbox", worker: { enabled: true, lockedByInstance: true } },
    ]);

    const [row] = (await (await GET(getRequest(), ctx())).json()).catalogue;

    expect(row).toMatchObject({ key: "SB", canEnable: false, workersEnabled: false, locked: true });
  });

  it("answers 404 for somebody else's machine, the same as for one that does not exist", async () => {
    getAuthUser.mockResolvedValue({ _id: "stranger", role: "member" });

    expect((await GET(getRequest(), ctx())).status).toBe(404);
  });
});

describe("PUT the selection", () => {
  it("stores what was picked", async () => {
    const response = await PUT(putRequest({ projects: [SERVED] }), ctx());

    expect(response.status).toBe(200);
    expect(workerUpdateOne).toHaveBeenCalledWith(
      { _id: WORKER_ID, organisation: DEFAULT_ORGANISATION_ID },
      { $set: { desiredProjects: [SERVED] } }
    );
  });

  // This is the whole reason the screen lives in a browser rather than in the app
  it("switches workers on for a picked project when its owner is confirming", async () => {
    ownedByCaller = [OFF];

    const json = await (await PUT(putRequest({ projects: [SERVED, OFF] }), ctx())).json();

    expect(projectUpdateOne).toHaveBeenCalledWith(
      { _id: OFF, organisation: DEFAULT_ORGANISATION_ID },
      { $set: { "worker.enabled": true } }
    );
    expect(logInstanceAudit).toHaveBeenCalledWith(
      scopedToDefaultOrganisation(),
      expect.objectContaining({ action: "project_workers_enabled", target: "SB" })
    );
    expect(json.leftDisabled).toEqual([]);
  });

  // A card says it waits for its assignee to accept it only while workers run for the board
  it("tells the open board whose workers it switched on, and no other (BP-1284)", async () => {
    ownedByCaller = [OFF];
    await PUT(putRequest({ projects: [SERVED, OFF] }), ctx());
    expect(raiseBoardVersion.mock.calls.map(([, project]) => project)).toEqual([OFF]);
  });

  it("leaves a locked project switched off and says so, even for an admin", async () => {
    getAuthUser.mockResolvedValue(ADMIN);
    projectFind.mockResolvedValue([
      { _id: OFF, key: "SB", name: "Sandbox", githubRepo: "owner/sandbox", worker: { enabled: false, lockedByInstance: true } },
    ]);

    const json = await (await PUT(putRequest({ projects: [OFF] }), ctx())).json();

    expect(projectUpdateOne).not.toHaveBeenCalled();
    expect(json.leftDisabled).toEqual(["SB"]);
  });

  // Its switch is on, but the lock wins — so it is reported as left off, not quietly counted as running
  it("reports a project whose switch is on but is locked as left switched off", async () => {
    ownedByCaller = [OFF];
    projectFind.mockResolvedValue([
      { _id: OFF, key: "SB", name: "Sandbox", githubRepo: "owner/sandbox", worker: { enabled: true, lockedByInstance: true } },
    ]);

    const json = await (await PUT(putRequest({ projects: [OFF] }), ctx())).json();

    expect(json.leftDisabled).toEqual(["SB"]);
    expect(projectUpdateOne).not.toHaveBeenCalled();
  });

  it("switches workers on for a picked project when an admin is confirming", async () => {
    getAuthUser.mockResolvedValue(ADMIN);

    const json = await (await PUT(putRequest({ projects: [SERVED, OFF] }), ctx())).json();

    expect(projectUpdateOne).toHaveBeenCalledWith(
      { _id: OFF, organisation: DEFAULT_ORGANISATION_ID },
      { $set: { "worker.enabled": true } }
    );
    expect(logInstanceAudit).toHaveBeenCalledWith(
      scopedToDefaultOrganisation(),
      expect.objectContaining({ action: "project_workers_enabled", target: "SB" })
    );
    expect(json.leftDisabled).toEqual([]);
  });

  // A machine picked for a project nobody committed to machines would sit idle with nothing on it
  // to say why. Naming them is what lets the screen say it instead.
  it("names the projects it left switched off when the person is a member but not the owner", async () => {
    const json = await (await PUT(putRequest({ projects: [SERVED, OFF] }), ctx())).json();

    expect(projectUpdateOne).not.toHaveBeenCalled();
    expect(json.leftDisabled).toEqual(["SB"]);
  });

  it("refuses a project the caller cannot reach", async () => {
    accessibleProjectIds.mockResolvedValue([SERVED]);

    const json = await (await PUT(putRequest({ projects: [SERVED, OFF] }), ctx())).json();

    expect(json.projects).toEqual([SERVED]);
    expect(json.refused).toEqual([OFF]);
  });

  // Recording a project the machine's owner cannot reach would be recorded as wanted and refused
  // on every claim — a machine that looks configured and does nothing.
  it("refuses a project the machine's owner cannot reach, even for an admin who can", async () => {
    getAuthUser.mockResolvedValue(ADMIN);
    ownerReachableProjectIds.mockResolvedValue([SERVED]);

    const json = await (await PUT(putRequest({ projects: [SERVED, OFF] }), ctx())).json();

    expect(json.projects).toEqual([SERVED]);
    expect(projectUpdateOne).not.toHaveBeenCalled();
  });

  it("takes an empty selection as a selection, since that is how the last checkout is removed", async () => {
    await PUT(putRequest({ projects: [] }), ctx());

    expect(workerUpdateOne).toHaveBeenCalledWith(
      { _id: WORKER_ID, organisation: DEFAULT_ORGANISATION_ID },
      { $set: { desiredProjects: [] } }
    );
  });

  it("refuses a body that carries no list at all, rather than reading it as an empty one", async () => {
    expect((await PUT(putRequest({}), ctx())).status).toBe(400);
    expect(workerUpdateOne).not.toHaveBeenCalled();
  });

  // The choice is a person's, and a machine credential is exactly what this route must not accept:
  // the app holds one, and the app is the thing that would otherwise be able to widen its own reach.
  it("refuses a machine credential", async () => {
    getAuthUser.mockResolvedValue({ ...OWNER, viaMachineCredential: true });

    expect((await PUT(putRequest({ projects: [SERVED] }), ctx())).status).toBe(403);
    expect(workerUpdateOne).not.toHaveBeenCalled();
  });

  it("refuses somebody else's machine", async () => {
    getAuthUser.mockResolvedValue({ _id: "stranger", role: "member" });

    expect((await PUT(putRequest({ projects: [SERVED] }), ctx())).status).toBe(404);
    expect(workerUpdateOne).not.toHaveBeenCalled();
  });

  it("drops a duplicate and a malformed id rather than storing them", async () => {
    getAuthUser.mockResolvedValue(ADMIN);

    const json = await (await PUT(putRequest({ projects: [SERVED, SERVED, "not-an-id"] }), ctx())).json();

    expect(json.projects).toEqual([SERVED]);
  });
});
