import { describe, it, expect, vi, beforeEach } from "vitest";
import bcrypt from "bcryptjs";
import sift from "sift";
import { Types } from "mongoose";

const findById = vi.fn();
const findOneAndUpdate = vi.fn();
const updateOne = vi.fn();
const ensureWorkerUser = vi.fn();
const userFindOne = vi.fn();
const grantFind = vi.fn();

const roleFindLean = vi.fn(async (): Promise<unknown[]> => []);
const roleFindOneLean = vi.fn(async (): Promise<unknown> => null);
vi.mock("@/models/role", () => ({
  Role: {
    find: () => ({ select: () => ({ lean: roleFindLean, sort: () => ({ lean: roleFindLean }) }) }),
    findById: () => ({ select: () => ({ lean: roleFindOneLean }) }),
    findOne: () => ({ select: () => ({ lean: roleFindOneLean }) }),
  },
}));
vi.mock("./db", () => ({ connectDB: vi.fn() }));
const workerFindOne = vi.fn();
vi.mock("@/models/worker", () => ({
  Worker: { findById, findOne: workerFindOne, findOneAndUpdate, updateOne },
}));
vi.mock("@/lib/worker-user", () => ({ ensureWorkerUser }));
vi.mock("@/models/user", () => ({ User: { findOne: userFindOne } }));
// The real grants module runs on top of this: what a machine may reach is what its owner may
// reach, and mocking that answer instead of the collection under it would assert the wiring
// against itself.
vi.mock("@/models/grant", () => ({ Grant: { find: grantFind } }));

const {
  assignmentsFor,
  namesGateCommands,
  machineCondition,
  machineStateFor,
  machineReadinessFor,
  catalogueFor,
  offersFor,
  lostCheckouts,
  usableRepos,
  overriddenWorkerPolicy,
  ownerReachableProjectIds,
  registerWorker,
  WorkerAlreadyOwned,
  verdictFor: rawVerdictFor,
  verifyWorkerCredential,
  PROTOCOL_VERSION,
  WORKER_STALE_MS,
  WORKER_HEARTBEAT_MS,
  toApiWorker,
} = await import("./worker-service");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { DEFAULT_ORGANISATION_ID } = await import("@/lib/organisation-field");

// Reach is resolved from the owner's grants by the caller and handed in, so every case that is not
// about reach says "the owner can reach this project" and varies something else. Passed explicitly
// rather than defaulted inside verdictFor, whose own default denies.
const verdictFor = (...args: Parameters<typeof rawVerdictFor>) =>
  rawVerdictFor(
    args[0],
    args[1],
    args[2],
    args[3],
    args[4],
    args.length > 5 ? args[5] : [PROJECT_ID],
    args[6]
  );

const now = new Date("2026-08-01T12:00:00.000Z");
const fresh = new Date(now.getTime() - 1000);
const PROJECT_ID = "69a52e3b399b27d3cbb2c5a5";
const REMOTE = "git@github.com:owner/repo.git";

// A project the worker may serve: enabled, and naming a repository this machine reports.
function project(overrides: Record<string, unknown> = {}) {
  return {
    _id: PROJECT_ID,
    githubRepo: "owner/repo",
    worker: { enabled: true, policy: {}, policyOverrides: [] },
    ...overrides,
  } as never;
}

function worker(overrides: Record<string, unknown> = {}) {
  return {
    _id: "w1",
    enabled: true,
    protocolVersion: PROTOCOL_VERSION,
    lastSeenAt: fresh,
    host: "mac.home",
    repos: [{ remote: REMOTE, path: "/repo" }],
    owner: "6a732075133f935b19154cd2",
    ...overrides,
  } as never;
}

describe("verdictFor", () => {
  it("admits a healthy worker assigned to the project", () => {
    expect(verdictFor(worker(), project(), PROTOCOL_VERSION, now)).toEqual({ ok: true });
  });

  it.each([
    ["disabled", { enabled: false }, /disabled/i],
    ["reporting no checkout of this project", { repos: [] }, /no checkout/i],
  ])("refuses a worker %s", (_label, overrides, pattern) => {
    const verdict = verdictFor(worker(overrides), project(), PROTOCOL_VERSION, now);

    expect(verdict.ok).toBe(false);
    expect((verdict as { reason: string }).reason).toMatch(pattern);
  });

  // The version the request speaks, not the one frozen into the record at registration --
  // otherwise a worker upgraded after a server bump is rejected forever with no way back
  it("refuses a request speaking an older protocol", () => {
    expect(verdictFor(worker(), project(), PROTOCOL_VERSION - 1, now).ok).toBe(false);
  });

  it("refuses a request with no protocol at all", () => {
    const verdict = verdictFor(worker(), project(), NaN, now);

    expect(verdict.ok).toBe(false);
    expect((verdict as { reason: string }).reason).toMatch(/protocol/i);
  });

  it("refuses a worker that has stopped heartbeating", () => {
    const stale = new Date(now.getTime() - WORKER_STALE_MS - 1);

    expect(verdictFor(worker({ lastSeenAt: stale }), project(), PROTOCOL_VERSION, now).ok).toBe(false);
  });

  it("refuses a worker that has never heartbeaten", () => {
    expect(verdictFor(worker({ lastSeenAt: null }), project(), PROTOCOL_VERSION, now).ok).toBe(false);
  });

  // new Date("not-a-date").getTime() is NaN, and NaN > WORKER_STALE_MS is false --
  // the old `> WORKER_STALE_MS` check failed open on an unparseable timestamp
  it("refuses a worker whose lastSeenAt does not parse as a date", () => {
    const verdict = verdictFor(worker({ lastSeenAt: "not-a-date" }), project(), PROTOCOL_VERSION, now);

    expect(verdict.ok).toBe(false);
    expect((verdict as { reason: string }).reason).toMatch(/reported/i);
  });


  // String(undefined) === String(undefined): a caller passing no project id must not match
  // an assignment that also has no project, however that assignment came to be malformed
  // A project that could not be loaded must refuse, not fall through to "assigned"
  it("refuses when the project could not be resolved at all", () => {
    const verdict = verdictFor(worker(), null, PROTOCOL_VERSION, now);

    expect(verdict.ok).toBe(false);
    expect((verdict as { reason: string }).reason).toMatch(/not enabled/i);
  });

  // The project names a repository this machine does not have, so being enabled is not enough
  it("refuses an enabled project whose repository this machine lacks", () => {
    const verdict = verdictFor(worker(), project({ githubRepo: "someone/else" }), PROTOCOL_VERSION, now);

    expect(verdict.ok).toBe(false);
    expect((verdict as { reason: string }).reason).toMatch(/no checkout/i);
  });

  // A project naming no repository must never match the first checkout a machine happens to have
  it("refuses a project that names no repository at all", () => {
    const nameless = project({ githubRepo: "", gitlabRepo: "" });

    expect(verdictFor(worker(), nameless, PROTOCOL_VERSION, now).ok).toBe(false);
  });

  // A worker heartbeating every WORKER_STALE_MS would race its own staleness check
  it("heartbeats comfortably inside the staleness window", () => {
    expect(WORKER_HEARTBEAT_MS * 2).toBeLessThan(WORKER_STALE_MS);
  });

  // The enrolment screen says "The machine acts under this account". Until BP-358 that was a display
  // name; a machine enrolled before it has no owner, and there is no safe guess — a fallback to the
  // old project-wide nominee would keep the race it replaces alive indefinitely.
  it("refuses a machine with no owner", () => {
    const verdict = verdictFor(
      worker({ owner: null }),
      project(),
      PROTOCOL_VERSION,
      now,
      []
    );

    expect(verdict).toMatchObject({ ok: false });
    expect((verdict as { reason: string }).reason).toMatch(/owner/i);
  });

  it("lets a machine with an owner through", () => {
    expect(verdictFor(worker(), project(), PROTOCOL_VERSION, now, []).ok).toBe(true);
  });
});

describe("verifyWorkerCredential", () => {
  const workerId = "69a52e3b399b27d3cbb2c5a5";

  beforeEach(() => findById.mockReset());

  // An unauthenticated request must not be able to throw a CastError through the handler
  it("rejects a malformed worker id without touching the database", async () => {
    expect(await verifyWorkerCredential("not-an-object-id", "cpw_x")).toBeNull();
    expect(findById).not.toHaveBeenCalled();
  });

  // bcryptjs rejects its returned promise on a non-string argument -- without this guard
  // that becomes an unhandled rejection instead of a clean refusal
  it("rejects a non-string credential without touching the database", async () => {
    expect(await verifyWorkerCredential(workerId, undefined as unknown as string)).toBeNull();
    expect(findById).not.toHaveBeenCalled();
  });

  it("rejects an unknown worker", async () => {
    findById.mockReturnValue({ select: () => Promise.resolve(null) });

    expect(await verifyWorkerCredential(workerId, "cpw_x")).toBeNull();
  });

  // credentialHash is select: false on the schema; a plain findById would compare against
  // undefined and reject every valid credential
  it("asks for credentialHash explicitly, since the schema hides it by default", async () => {
    const select = vi.fn().mockResolvedValue(null);
    findById.mockReturnValue({ select });

    await verifyWorkerCredential(workerId, "cpw_x");

    expect(select).toHaveBeenCalledWith("+credentialHash");
  });

  it("accepts a correct credential", async () => {
    const credentialHash = bcrypt.hashSync("cpw_secret", 10);
    const stored = { _id: workerId, credentialHash };
    findById.mockReturnValue({ select: () => Promise.resolve(stored) });

    expect(await verifyWorkerCredential(workerId, "cpw_secret")).toBe(stored);
  });

  it("rejects an incorrect credential", async () => {
    const credentialHash = bcrypt.hashSync("cpw_secret", 10);
    findById.mockReturnValue({ select: () => Promise.resolve({ _id: workerId, credentialHash }) });

    expect(await verifyWorkerCredential(workerId, "cpw_wrong")).toBeNull();
  });
});

// BP-358: this is the write both enrolment doors funnel through — the device-approval flow and the
// token flow both call registerWorker, and this is the only place either of them sets `owner`.
describe("registerWorker", () => {
  const REGISTERED = { _id: "w1" };
  const OWNER_ID = "6a732075133f935b19154cd2";
  const SOMEBODY_ELSE = "6a732075133f935b19154cd3";

  // ObjectIds compare by identity in JavaScript and by value in MongoDB, so both sides are put in
  // the form the database compares them in before the filter is judged.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function byValue(value: any): any {
    if (value instanceof Types.ObjectId) return String(value);
    if (Array.isArray(value)) return value.map(byValue);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, byValue(v)]));
    }
    return value;
  }

  // The real thing: a unique index on {name, host} plus an upsert. A filter that does not match the
  // stored document makes the upsert attempt an insert, and the index answers with a duplicate key.
  // Judged through mongoose's own matcher rather than by reading the filter, because what is under
  // test is whether MongoDB admits that document — the shape of the `$or` says nothing about it.
  function storedMachine(doc: Record<string, unknown> | null) {
    workerFindOne.mockReturnValue({
      select: () => ({ lean: () => Promise.resolve(doc ? { owner: doc.owner ?? null } : null) }),
    });
    findOneAndUpdate.mockImplementation((filter: Record<string, unknown>) => {
      if (!doc) return Promise.resolve({ ...REGISTERED });
      if (sift(byValue(filter))(byValue(doc))) return Promise.resolve({ ...REGISTERED });
      return Promise.reject(Object.assign(new Error("E11000 duplicate key"), { code: 11000 }));
    });
  }

  const alreadyThere = (owner: unknown) =>
    storedMachine({ name: "rig", host: "mac.home", owner, organisation: DEFAULT_ORGANISATION_ID });

  beforeEach(() => {
    vi.clearAllMocks();
    storedMachine(null);
    updateOne.mockResolvedValue({});
    ensureWorkerUser.mockResolvedValue({ _id: "identity-1" });
  });

  it("writes owner as a real ObjectId when ownerId is given", async () => {
    const ownerId = "6a732075133f935b19154cd2";

    await registerWorker(scopedToDefaultOrganisation(), { name: "rig", host: "mac.home", platform: "darwin", version: "1.0.0", ownerId });

    const update = findOneAndUpdate.mock.calls[0][1];
    expect(update.$set.owner).toBeInstanceOf(Types.ObjectId);
    expect(update.$set.owner.equals(ownerId)).toBe(true);
  });

  // The property both enrolment doors rely on: a re-registration (e.g. a heartbeat-triggered
  // re-register, or a token-door registration with no admin in the request) must not wipe out an
  // owner a previous registration already set. Only setting the key when ownerId is given is what
  // makes that true — a stray `owner: null` here would silently orphan every re-registered machine.
  it("never clears an existing owner when ownerId is omitted", async () => {
    await registerWorker(scopedToDefaultOrganisation(), { name: "rig", host: "mac.home", platform: "darwin", version: "1.0.0" });

    const update = findOneAndUpdate.mock.calls[0][1];
    expect(update.$set).not.toHaveProperty("owner");
  });

  /**
   * BP-358 made enrolling self-service, and registration upserts on name+host. Without this, anyone
   * signed in could enrol "somebody's machine": the enrolment-start route is unauthenticated and
   * takes an arbitrary name and host, so guessing a colleague's hostname would mint a new
   * credential for their machine — stopping the process running there, whose stored credential is
   * then rejected — and inherit that record's reported checkout paths.
   */
  describe("a machine that already belongs to somebody", () => {
    it("refuses to re-register it for a different person", async () => {
      alreadyThere(SOMEBODY_ELSE);

      await expect(
        registerWorker(scopedToDefaultOrganisation(), { name: "rig", host: "mac.home", platform: "", version: "", ownerId: OWNER_ID })
      ).rejects.toBeInstanceOf(WorkerAlreadyOwned);
      // The identity is not touched either: renaming the machine account would retro-label every
      // comment it has ever authored
      expect(ensureWorkerUser).not.toHaveBeenCalled();
    });

    // Read-then-write would let two registrations racing on the same name+host both see it
    // unowned, and the second would silently overwrite the first's owner. The decision is the
    // filter, so the loser gets a duplicate key from the unique index instead.
    it("refuses through the update filter rather than a prior read", async () => {
      alreadyThere(SOMEBODY_ELSE);

      await expect(
        registerWorker(scopedToDefaultOrganisation(), { name: "rig", host: "mac.home", platform: "", version: "", ownerId: OWNER_ID })
      ).rejects.toBeInstanceOf(WorkerAlreadyOwned);
      expect(findOneAndUpdate).toHaveBeenCalled();
    });

    // A person re-enrolling their own laptop is the everyday case — a reinstall, a new state
    // directory — and must keep working
    it("lets its own owner register it again", async () => {
      alreadyThere(OWNER_ID);

      await registerWorker(scopedToDefaultOrganisation(), { name: "rig", host: "mac.home", platform: "", version: "", ownerId: OWNER_ID });

      expect(findOneAndUpdate).toHaveBeenCalled();
    });

    // Compared as strings, because one side is an ObjectId off a lean document and the other is
    // the id the route stringified — comparing them by identity would refuse every owner their own
    // machine
    it("recognises its owner through an ObjectId", async () => {
      alreadyThere(new Types.ObjectId(OWNER_ID));

      await registerWorker(scopedToDefaultOrganisation(), { name: "rig", host: "mac.home", platform: "", version: "", ownerId: OWNER_ID });

      expect(findOneAndUpdate).toHaveBeenCalled();
    });

    it("refuses even when the caller names no owner at all", async () => {
      alreadyThere(SOMEBODY_ELSE);

      await expect(
        registerWorker(scopedToDefaultOrganisation(), { name: "rig", host: "mac.home", platform: "", version: "" })
      ).rejects.toBeInstanceOf(WorkerAlreadyOwned);
    });
  });

  describe("adopting a machine nobody owns", () => {
    // The documented recovery for an enrolment predating BP-358, and for one an admin released
    it("is allowed", async () => {
      alreadyThere(null);

      await registerWorker(scopedToDefaultOrganisation(), { name: "rig", host: "mac.home", platform: "", version: "", ownerId: OWNER_ID });

      expect(findOneAndUpdate.mock.calls[0][1].$set.owner).toBeInstanceOf(Types.ObjectId);
    });

    // Those paths are on the previous owner's disk and mean nothing here. The record is handed back
    // with its own inventory on the first heartbeat, which is what a fresh registration already
    // promises by answering with no assignments.
    it("does not inherit the last owner's reported checkouts", async () => {
      alreadyThere(null);

      await registerWorker(scopedToDefaultOrganisation(), { name: "rig", host: "mac.home", platform: "", version: "", ownerId: OWNER_ID });

      expect(findOneAndUpdate.mock.calls[0][1].$set.repos).toEqual([]);
      expect(findOneAndUpdate.mock.calls[0][1].$set.bindingError).toBe("");
    });

    // A machine registering for the first time has nothing to inherit, and blanking repos there
    // would be describing a record that does not exist
    it("leaves a first registration's fields alone", async () => {
      await registerWorker(scopedToDefaultOrganisation(), { name: "rig", host: "mac.home", platform: "", version: "", ownerId: OWNER_ID });

      expect(findOneAndUpdate.mock.calls[0][1].$set).not.toHaveProperty("repos");
    });
  });
});

// Two live workers pointed at the same checkout both create worktrees in it and both run `git` in
// it. The claim is atomic so they will not take the same task, but the working tree is not — one
// run's checkout moves under the other's feet.
// Assignment is no longer stored: it is the project being enabled AND its owner being able to
// reach it AND this machine reporting a checkout of its repository.
// BP-305/BP-358: a remote is public information and the worker reports its own, so having the
// checkout must not become permission to serve every enabled project
describe("the owner's reach, not the reported repos", () => {
  const reported = [{ remote: REMOTE, path: "/repo" }];

  // BP-985: an older worker would run npm and report that as the project's check
  describe("a project that names its own gate commands", () => {
    const own = project({ worker: { enabled: true, policy: { testCommand: "go test ./..." }, policyOverrides: ["testCommand"] } });
    const cleared = project({ worker: { enabled: true, policy: { testCommand: "" }, policyOverrides: ["testCommand"] } });

    it("is claimed by a worker that says it can run them, and refused to one that does not", () => {
      expect(verdictFor(worker(), own, PROTOCOL_VERSION, fresh, [], null, ["gate-commands"])).toEqual({ ok: true });
      expect(verdictFor(worker(), own, PROTOCOL_VERSION, fresh, [], null, [])).toEqual({ ok: false, reason: expect.stringContaining("update the worker") });
    });

    it("knows a blank command names nothing", () => {
      expect(namesGateCommands(own as never)).toBe(true);
      expect(namesGateCommands(project({ worker: { enabled: true, policy: { workingDirectory: "services/api" }, policyOverrides: ["workingDirectory"] } }) as never)).toBe(true);
      expect(namesGateCommands(cleared as never)).toBe(false);
      expect(namesGateCommands(project() as never)).toBe(false);
    });

    it("is never offered to a worker that could not claim it", () => {
      expect(assignmentsFor(reported, [own], [PROJECT_ID], ["gate-commands"])).toHaveLength(1);
      expect(assignmentsFor(reported, [own], [PROJECT_ID], [])).toEqual([]);
    });

    it("asks nothing of a worker once the commands are blank, or of a project with none", () => {
      expect(assignmentsFor(reported, [cleared], [PROJECT_ID], [])).toHaveLength(1);
      expect(verdictFor(worker(), project(), PROTOCOL_VERSION, fresh, [], null, [])).toEqual({ ok: true });
    });
  });

  it("refuses a project this machine's owner cannot reach", () => {
    const verdict = verdictFor(worker(), project(), PROTOCOL_VERSION, fresh, [], ["someone-else"]);

    expect(verdict).toEqual({
      ok: false,
      reason: "this machine's owner cannot reach this project",
    });
  });

  it("refuses a machine whose owner reaches nothing", () => {
    expect(verdictFor(worker(), project(), PROTOCOL_VERSION, fresh, [], []).ok).toBe(false);
  });

  // Null is the answer accessibleProjectIds gives an instance admin, and reading it as "reaches
  // nothing" would strand every admin-owned machine
  it("admits an owner under no restriction at all", () => {
    expect(verdictFor(worker(), project(), PROTOCOL_VERSION, fresh, [], null)).toEqual({ ok: true });
  });

  it("offers no assignment for a project outside the owner's reach", () => {
    expect(assignmentsFor(reported, [project()], [])).toEqual([]);
    expect(assignmentsFor(reported, [project()], ["other"])).toEqual([]);
  });
});

// BP-358: the stored approved list is gone, so this is now the only thing standing between a
// machine and every project on the instance.
describe("ownerReachableProjectIds", () => {
  beforeEach(() => {
    userFindOne.mockReset();
    grantFind.mockReset();
    grantFind.mockReturnValue({ select: () => ({ lean: () => Promise.resolve([]) }) });
  });

  // An ownerless machine is the pre-BP-358 enrolment. Falling back to anything wider would keep
  // the race this design replaces alive indefinitely.
  it("reaches nothing for a machine with no owner", async () => {
    expect(await ownerReachableProjectIds(scopedToDefaultOrganisation(), { owner: null })).toEqual([]);
    expect(userFindOne).not.toHaveBeenCalled();
  });

  // A deleted account is not an absent restriction: populate renders null, and typeof null is
  // "object", so a truthiness check on the ref alone would read it as a live owner
  it("reaches nothing when the owner's account is gone", async () => {
    userFindOne.mockResolvedValue(null);

    expect(await ownerReachableProjectIds(scopedToDefaultOrganisation(), { owner: "6a732075133f935b19154cd2" } as never)).toEqual([]);
  });

  it("reaches exactly the projects its owner is granted", async () => {
    userFindOne.mockResolvedValue({ _id: "u1", role: "user" });
    grantFind.mockReturnValue({
      select: () => ({ lean: () => Promise.resolve([{ object: PROJECT_ID }, { object: "p2" }]) }),
    });

    expect(await ownerReachableProjectIds(scopedToDefaultOrganisation(), { owner: "u1" } as never)).toEqual([PROJECT_ID, "p2"]);
  });

  it("is unrestricted when its owner is an admin", async () => {
    userFindOne.mockResolvedValue({ _id: "u1", role: "admin" });

    expect(await ownerReachableProjectIds(scopedToDefaultOrganisation(), { owner: "u1" } as never)).toBeNull();
  });
});

describe("assignmentsFor", () => {
  const reported = [{ remote: REMOTE, path: "/repo" }];

  it("offers an enabled project whose repository this machine has", () => {
    expect(assignmentsFor(reported, [project()], [PROJECT_ID])).toEqual([
      { project: PROJECT_ID, key: "", name: "", remote: REMOTE, policy: {} },
    ]);
  });

  it("answers with the remote the worker reported, never a path", () => {
    const [assignment] = assignmentsFor(reported, [project()], [PROJECT_ID]);

    expect(assignment.remote).toBe(REMOTE);
    expect(Object.keys(assignment).sort()).toEqual(["key", "name", "policy", "project", "remote"]);
  });

  // BP-377. The Policy pane heads each block with this, the same way an offer already carries a
  // name (BP-375) — without it the pane can only ever show the raw id.
  it("carries the project's key and name, the way an offer already does", () => {
    const [assignment] = assignmentsFor(
      reported,
      [project({ key: "TP", name: "Test Project" })],
      [PROJECT_ID]
    );

    expect(assignment.key).toBe("TP");
    expect(assignment.name).toBe("Test Project");
  });

  // A route that selects a narrower projection (the heartbeat's own assignments, which nothing
  // reads — see the comment on that route) must not throw for want of fields it never asked for.
  it("falls back to empty strings when the project carries no key or name", () => {
    const [assignment] = assignmentsFor(reported, [project({ key: undefined, name: undefined })], [
      PROJECT_ID,
    ]);

    expect(assignment.key).toBe("");
    expect(assignment.name).toBe("");
  });

  it("skips a project nobody enabled for workers", () => {
    const off = project({ worker: { enabled: false, policy: {}, policyOverrides: [] } });

    expect(assignmentsFor(reported, [off], [PROJECT_ID])).toEqual([]);
  });

  it("skips a project whose repository this machine does not have", () => {
    expect(assignmentsFor([{ remote: "git@github.com:someone/else.git", path: "/x" }], [project()], [PROJECT_ID]))
      .toEqual([]);
  });

  it("carries only the policy fields the project's operator actually set", () => {
    const configured = project({
      worker: {
        enabled: true,
        policy: { taskTimeoutMs: 900000, model: "haiku", baseBranch: "main" },
        policyOverrides: ["taskTimeoutMs", "model"],
      },
    });

    expect(assignmentsFor(reported, [configured], [PROJECT_ID])[0].policy).toEqual({
      taskTimeoutMs: 900000,
      model: "haiku",
    });
  });

  it("offers several projects to one machine when it has all their checkouts", () => {
    const other = project({ _id: "p2", githubRepo: "owner/other" });
    const both = [
      { remote: REMOTE, path: "/repo" },
      { remote: "git@github.com:owner/other.git", path: "/other" },
    ];

    expect(assignmentsFor(both, [project(), other], [PROJECT_ID, "p2"]).map((a) => a.project)).toEqual([
      PROJECT_ID,
      "p2",
    ]);
  });

  // BP-358: an ownerless machine must be offered nothing, not merely refused at claim time — a
  // non-empty list here is what sends the worker's own loop into a claim it cannot win. Its reach
  // is the empty list ownerReachableProjectIds answers with, not a separate flag.
  it("offers nothing to a machine reaching nothing, whatever it would otherwise match", () => {
    expect(assignmentsFor(reported, [project()], [])).toEqual([]);
  });

  // Null means no restriction, and a machine whose owner is an instance admin must still be
  // offered its checkouts rather than treated as reaching nothing
  it("offers every enabled, matching project when there is no restriction", () => {
    expect(assignmentsFor(reported, [project()], null).map((a) => a.project)).toEqual([PROJECT_ID]);
  });
});

// Two machines each serving the same project is fine and useful — the claim is atomic. The real
// hazard is two worker processes on ONE machine sharing a working tree.
describe("contested checkouts", () => {
  const REPO = { remote: REMOTE, path: "/repo" };
  const claimant = (over: Record<string, unknown> = {}) => ({
    _id: "w1",
    name: "first",
    host: "mac.home",
    enabled: true,
    lastSeenAt: fresh,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    repos: [REPO],
    ...over,
  });

  // The bug this replaced: the old predicate was symmetric, so both processes stood down and both
  // machines idled with a green console.
  it("makes exactly one of two live claimants lose the checkout", () => {
    const older = claimant({ _id: "w1", name: "older", createdAt: new Date("2026-01-01") });
    const newer = claimant({ _id: "w2", name: "newer", createdAt: new Date("2026-02-01") });

    expect(lostCheckouts(older, [newer], now).size).toBe(0);
    expect(lostCheckouts(newer, [older], now)).toEqual(new Map([["/repo", "older"]]));
  });

  it("breaks a same-millisecond tie on id, so both sides agree who won", () => {
    const at = new Date("2026-01-01T00:00:00.000Z");
    const a = claimant({ _id: "aaa", name: "a", createdAt: at });
    const b = claimant({ _id: "bbb", name: "b", createdAt: at });

    expect(lostCheckouts(a, [b], now).size).toBe(0);
    expect(lostCheckouts(b, [a], now).size).toBe(1);
  });

  it("leaves the same path alone on a different machine, where it is a different directory", () => {
    const elsewhere = claimant({ _id: "w2", name: "other", host: "other-laptop" });

    expect(lostCheckouts(claimant({ _id: "w1" }), [elsewhere], now).size).toBe(0);
  });

  it("hands the checkout over once the earlier process goes stale", () => {
    const stale = claimant({
      _id: "w0",
      name: "gone",
      createdAt: new Date("2020-01-01"),
      lastSeenAt: new Date(now.getTime() - WORKER_STALE_MS - 1),
    });

    expect(lostCheckouts(claimant({ _id: "w2" }), [stale], now).size).toBe(0);
  });

  it("keeps every uncontested checkout when one is lost", () => {
    const other = { remote: "git@github.com:owner/other.git", path: "/other" };
    const mine = claimant({ _id: "w2", createdAt: new Date("2026-02-01"), repos: [REPO, other] });
    const older = claimant({ _id: "w1", name: "older", createdAt: new Date("2026-01-01") });

    expect(usableRepos(mine, [older], now)).toEqual([other]);
  });

  // A worker that is switched off is not running, so it must not hold a checkout hostage
  it("does not let a disabled worker keep a checkout", () => {
    const disabled = claimant({ _id: "w1", name: "off", enabled: false, createdAt: new Date("2020-01-01") });

    expect(lostCheckouts(claimant({ _id: "w2" }), [disabled], now).size).toBe(0);
  });
});

// The claim has to be refused too, not merely the assignment withheld: an assignment the worker
// already holds from an earlier refresh would otherwise still let it claim into a shared tree.
describe("verdictFor and a contested checkout", () => {
  const older = {
    _id: "w0",
    name: "older",
    host: "mac.home",
    enabled: true,
    lastSeenAt: fresh,
    createdAt: new Date("2020-01-01"),
    repos: [{ remote: REMOTE, path: "/repo" }],
  };

  it("refuses the loser and names the machine holding the checkout", () => {
    const loser = worker({ _id: "w2", createdAt: new Date("2026-06-01") });

    const verdict = verdictFor(loser, project(), PROTOCOL_VERSION, now, [older] as never);

    expect(verdict.ok).toBe(false);
    expect((verdict as { reason: string }).reason).toMatch(/older already runs this checkout/i);
  });

  it("still admits the winner", () => {
    const winner = worker({ _id: "w0", createdAt: new Date("2019-01-01") });

    expect(verdictFor(winner, project(), PROTOCOL_VERSION, now, [older] as never)).toEqual({ ok: true });
  });
});

// The point of tracking overrides: a field nobody set must follow the default, so raising a default
// reaches every worker that never pinned it. Sending the whole stored policy defeats that — the
// worker's applyPolicy takes every field present and the default never wins again.
describe("overriddenWorkerPolicy", () => {
  it("sends nothing at all when the operator has set nothing", () => {
    expect(overriddenWorkerPolicy(worker({ policy: { pollIntervalMs: 5000 }, policyOverrides: [] })))
      .toEqual({});
  });

  it("sends only the fields the operator actually set", () => {
    expect(
      overriddenWorkerPolicy(
        worker({ policy: { pollIntervalMs: 5000 }, policyOverrides: ["pollIntervalMs"] })
      )
    ).toEqual({ pollIntervalMs: 5000 });
  });

  // Work policy belongs to the project now; a stray copy on a worker document must not travel
  it("never sends a field that is no longer a machine setting", () => {
    const legacy = worker({
      policy: { pollIntervalMs: 5000, model: "haiku", taskTimeoutMs: 900000 },
      policyOverrides: ["pollIntervalMs", "model", "taskTimeoutMs"],
    });

    expect(overriddenWorkerPolicy(legacy)).toEqual({ pollIntervalMs: 5000 });
  });
});

// BP-375. assignmentsFor answers "what can this machine work on now", which is deliberately silent
// about a project it could serve if somebody cloned the repository — so the app had no way to offer
// one, and the second project meant a git clone in a terminal nothing on screen mentions.
describe("offersFor", () => {
  const OTHER_ID = "69a52e3b399b27d3cbb2c5a6";
  const reported = [{ remote: REMOTE, path: "/repo" }];

  function candidate(overrides: Record<string, unknown> = {}) {
    return project({ _id: OTHER_ID, key: "SB", name: "Sandbox", githubRepo: "owner/sandbox", ...overrides });
  }

  it("offers a project this machine could serve but has no checkout of", () => {
    expect(offersFor(reported, [candidate()], [OTHER_ID])).toEqual([
      {
        project: OTHER_ID,
        key: "SB",
        name: "Sandbox",
        repositoryUrl: "https://github.com/owner/sandbox",
      },
    ]);
  });

  // The list is what the app renders as "things you can add". A project already being served is not
  // one of them, and showing it would invite a second clone of a repository the machine has.
  it("says nothing about a project whose checkout this machine already reports", () => {
    expect(offersFor(reported, [project({ key: "BP", name: "Board Planner" })], [PROJECT_ID])).toEqual([]);
  });

  // The same two gates an assignment passes. An offer the claim would refuse is worse than no offer:
  // it ends in a clone, a checkout on disk, and a machine that still does nothing.
  it("offers nothing the assignment itself would refuse", () => {
    expect(offersFor(reported, [candidate({ worker: { enabled: false } })], [OTHER_ID])).toEqual([]);
    expect(offersFor(reported, [candidate()], [])).toEqual([]);
    expect(offersFor(reported, [candidate()], ["somebody-elses-project"])).toEqual([]);
  });

  it("offers nothing for a project that names no repository, since there is nothing to clone", () => {
    expect(offersFor(reported, [candidate({ githubRepo: "", repositoryUrl: "" })], [OTHER_ID])).toEqual([]);
  });

  // An ownerless machine reaches nothing — the same rule assignmentsFor applies, and the reason the
  // reach is passed in rather than derived here.
  it("offers nothing to a machine whose owner reaches nothing", () => {
    expect(offersFor(reported, [candidate()], [])).toEqual([]);
  });

  it("reaches everything for an unrestricted owner, the way an assignment does", () => {
    expect(offersFor(reported, [candidate()], null)).toHaveLength(1);
  });
});

// BP-378. offersFor answers "what could this machine take on", which is deliberately silent about
// everything already served and everything switched off — so a list of checkboxes, where the
// connected ones are ticked and a disabled project can still be picked, cannot be built from it.
describe("catalogueFor", () => {
  const OTHER_ID = "69a52e3b399b27d3cbb2c5a6";
  const NO_REPO_ID = "69a52e3b399b27d3cbb2c5a7";
  const reported = [{ remote: REMOTE, path: "/repo" }];

  const served = () => project({ key: "BP", name: "Board Planner" });
  const candidate = () =>
    project({ _id: OTHER_ID, key: "SB", name: "Sandbox", githubRepo: "owner/sandbox" });
  const switchedOff = () =>
    project({
      _id: OTHER_ID,
      key: "SB",
      name: "Sandbox",
      githubRepo: "owner/sandbox",
      worker: { enabled: false },
    });
  const noRepo = () =>
    project({ _id: NO_REPO_ID, key: "MC", name: "Mocci", githubRepo: "", repositoryUrl: "" });

  it("marks a project this machine serves as connected", () => {
    const [row] = catalogueFor(reported, [served()], [PROJECT_ID], undefined);

    expect(row).toMatchObject({
      project: PROJECT_ID,
      key: "BP",
      name: "Board Planner",
      workersEnabled: true,
      servedHere: true,
      available: true,
    });
  });

  // The whole point of the screen: a project nobody has switched on yet is still offered, because
  // the person confirming in the browser is the one who can switch it on.
  it("lists a project whose workers are switched off, and says so", () => {
    const [row] = catalogueFor(reported, [switchedOff()], [OTHER_ID], undefined);

    expect(row).toMatchObject({ key: "SB", workersEnabled: false, servedHere: false, available: true });
  });

  // Shown rather than hidden — "where is my project" is the worse question, and this one has an
  // answer the operator can act on.
  it("lists a project that names no repository as unavailable", () => {
    const [row] = catalogueFor(reported, [noRepo()], [NO_REPO_ID], undefined);

    expect(row).toMatchObject({ key: "MC", available: false, repositoryUrl: "" });
  });

  it("says nothing about a project outside the owner's reach", () => {
    expect(catalogueFor(reported, [candidate()], [], undefined)).toEqual([]);
    expect(catalogueFor(reported, [candidate()], ["somebody-else"], undefined)).toEqual([]);
  });

  // Never chosen is not the same as chose-nothing: reading an absent selection as "wants none"
  // would make the first render of the screen propose deleting every checkout on the machine.
  it("treats a machine that has never used the screen as wanting what it already serves", () => {
    const rows = catalogueFor(reported, [served(), candidate()], null, undefined);

    expect(rows.find((r) => r.key === "BP")).toMatchObject({ servedHere: true, wanted: true });
    expect(rows.find((r) => r.key === "SB")).toMatchObject({ servedHere: false, wanted: false });
  });

  it("reads the stored selection once there is one", () => {
    const rows = catalogueFor(reported, [served(), candidate()], null, [OTHER_ID]);

    // Picked but not yet cloned — this is the row the app acts on
    expect(rows.find((r) => r.key === "SB")).toMatchObject({ servedHere: false, wanted: true });
    // Served but no longer wanted — this is the row that gets removed
    expect(rows.find((r) => r.key === "BP")).toMatchObject({ servedHere: true, wanted: false });
  });

  it("counts a checkout the operator added by hand as connected, rather than offering a second clone", () => {
    const elsewhere = [{ remote: "git@github.com:owner/repo.git", path: "/somewhere/of/my/own" }];

    expect(catalogueFor(elsewhere, [served()], [PROJECT_ID], undefined)[0]).toMatchObject({
      servedHere: true,
    });
  });
});

// BP-736: the owner sets `enabled`, an instance admin sets the lock, and the lock wins everywhere a
// machine is told what it may run.
describe("an admin's lock on the project", () => {
  const reported = [{ remote: REMOTE, path: "/repo" }];
  const locked = () =>
    project({ worker: { enabled: true, lockedByInstance: true, policy: {}, policyOverrides: [] } });

  it("refuses the claim even though the owner switched workers on", () => {
    const verdict = verdictFor(worker(), locked(), PROTOCOL_VERSION, now);

    expect(verdict.ok).toBe(false);
    expect((verdict as { reason: string }).reason).toBe(
      "an admin has locked workers off for this project"
    );
  });

  it("offers no assignment", () => {
    expect(assignmentsFor(reported, [locked()], [PROJECT_ID])).toEqual([]);
  });

  it("offers nothing to clone", () => {
    expect(offersFor([], [locked()], [PROJECT_ID])).toEqual([]);
  });

  it("reports the project as not running workers in the picker", () => {
    const [row] = catalogueFor(reported, [locked()], [PROJECT_ID], undefined);

    expect(row.workersEnabled).toBe(false);
  });

  it("leaves an unlocked, enabled project running, as the control", () => {
    const unlocked = project({
      worker: { enabled: true, lockedByInstance: false, policy: {}, policyOverrides: [] },
    });

    expect(verdictFor(worker(), unlocked, PROTOCOL_VERSION, now)).toEqual({ ok: true });
    expect(assignmentsFor(reported, [unlocked], [PROJECT_ID])).toHaveLength(1);
  });
});

/**
 * BP-727. What the task screen tells a reader about their own machines, for this board's repository
 * only. Coarse on purpose: no name, no host, no time.
 */
describe("machineStateFor", () => {
  const NOW = new Date("2026-09-21T12:00:00Z");
  const board = { _id: "p1", repositoryUrl: "https://github.com/acme/orbit" };
  const fresh = new Date(NOW.getTime() - 1000);
  const old = new Date(NOW.getTime() - WORKER_STALE_MS - 1000);
  const orbit = [{ remote: "git@github.com:acme/orbit.git", path: "/w/orbit" }];
  const other = [{ remote: "git@github.com:acme/other.git", path: "/w/other" }];
  const machine = (over: Record<string, unknown>) =>
    ({ enabled: true, lastSeenAt: fresh, repos: orbit, ...over }) as never;
  const state = (workers: unknown[]) => machineStateFor(workers as never[], board, NOW);

  const issued = new Date(NOW.getTime() - 60_000);
  const acked = new Date(NOW.getTime() - 30_000);
  const commanded = (command: string, over: Record<string, unknown> = {}) =>
    machine({ command, commandIssuedAt: issued, commandAckedAt: acked, ...over });
  const preflight = (checks: { name: string; ok: boolean; stopsClaims?: boolean }[], ok = checks.every((c) => c.ok)) => ({
    ok,
    account: "",
    checks: checks.map((c) => ({ ...c, detail: "/Users/ada/private path" })),
    reportedAt: NOW,
  });

  it("is none with no machine at all", () => {
    expect(state([])).toBe("none");
  });

  // A live machine that does not serve this repository cannot take this task
  it("is none when the only live machine has no checkout of this repository", () => {
    expect(state([machine({ repos: other })])).toBe("none");
  });

  it("is live when a machine with the checkout reported in recently", () => {
    expect(state([machine({})])).toBe("live");
  });

  it("is stale when the machine with the checkout has not reported in", () => {
    expect(state([machine({ lastSeenAt: old })])).toBe("stale");
  });

  // BP-762. Switched off, it is refused its heartbeat and goes stale too — and "check it is running"
  // was advice its owner could not act on
  it("is disabled when the machine with the checkout is switched off, however recently it reported", () => {
    expect(state([machine({ enabled: false })])).toBe("disabled");
    expect(state([machine({ enabled: false, lastSeenAt: old })])).toBe("disabled");
  });

  it("prefers a stale machine, which its owner can see to, over a switched-off one", () => {
    expect(state([machine({ enabled: false }), machine({ lastSeenAt: old })])).toBe("stale");
    expect(state([machine({ lastSeenAt: old }), machine({ enabled: false })])).toBe("stale");
  });

  it("is live when any one of several machines serves it", () => {
    expect(state([machine({ lastSeenAt: old }), machine({ repos: other }), machine({})])).toBe("live");
  });

  it("is stale when the machine with the checkout is stale and the live one lacks it", () => {
    expect(state([machine({ lastSeenAt: old }), machine({ repos: other })])).toBe("stale");
  });

  it("is none on a board that names no repository", () => {
    expect(machineStateFor([machine({})], { _id: "p1", repositoryUrl: "" }, NOW)).toBe("none");
  });

  // BP-777. A worker that refuses its checkout of this board still reports in every minute, and
  // counting it live told its owner their task was simply waiting.
  describe("a machine whose checkout of this board the worker refuses", () => {
    const refusal = "/private/tmp/orbit is under the sensitive directory /private/tmp";

    it("is unbound, and carries the reason for this board only", () => {
      const worker = machine({ bindingError: `p9: no checkout of x on this machine; p1: ${refusal}` });

      expect(machineReadinessFor([worker], board, NOW)).toEqual({
        state: "unbound",
        bindingError: refusal,
        haltedBy: null,
      });
    });

    it("is live when the refusal names another board", () => {
      expect(state([machine({ bindingError: `p9: ${refusal}` })])).toBe("live");
      expect(machineReadinessFor([machine({ bindingError: "" })], board, NOW)).toEqual({
        state: "live",
        bindingError: "",
        haltedBy: null,
      });
    });

    it("gives way to another machine that is live for this board", () => {
      expect(state([machine({ bindingError: `p1: ${refusal}` }), machine({})])).toBe("live");
    });

    it("says what is actionable over a machine that is only stale", () => {
      expect(state([machine({ lastSeenAt: old }), machine({ bindingError: `p1: ${refusal}` })])).toBe(
        "unbound"
      );
    });
  });

  it("is paused when a pause was issued and the machine acknowledged it", () => {
    expect(state([commanded("pause")])).toBe("paused");
  });

  // worker/src/commands.ts: stop aborts the run and pauses the loop, redelivered after a restart
  it("is stopped when a stop was issued and the machine acknowledged it", () => {
    expect(state([commanded("stop")])).toBe("stopped");
  });

  it.each(["pause", "stop"])("is still live while a %s is issued but not acknowledged", (command) => {
    expect(state([machine({ command, commandIssuedAt: issued, commandAckedAt: null })])).toBe("live");
    expect(state([commanded(command, { commandIssuedAt: acked, commandAckedAt: issued })])).toBe("live");
  });

  // "Newer than", as the fleet console reads it: an ack stamped at the issue time proves nothing
  it("is still live when the acknowledgement is stamped exactly at the issue time", () => {
    expect(state([commanded("pause", { commandIssuedAt: acked, commandAckedAt: acked })])).toBe("live");
  });

  it("is paused when an acknowledged pause has no issue time on record", () => {
    expect(state([commanded("pause", { commandIssuedAt: null })])).toBe("paused");
  });

  it("is live again once resumed", () => {
    expect(state([commanded("resume")])).toBe("live");
  });

  it("is failing when its sandbox check failed", () => {
    expect(state([machine({ preflight: preflight([{ name: "git", ok: true }, { name: "sandbox", ok: false }]) })])).toBe(
      "failing"
    );
  });

  // Repository and quarantine checks may be another project's checkout; they do not stop this one
  it("is live when only another check failed, such as another project's checkout", () => {
    expect(
      state([
        machine({
          preflight: preflight([
            { name: "sandbox", ok: true },
            { name: "checkout quarantined", ok: false },
            { name: "gh", ok: false },
          ]),
        }),
      ])
    ).toBe("live");
  });

  it("is failing when the worker says a failed check stops its claims", () => {
    expect(state([machine({ preflight: preflight([{ name: "claude", ok: false, stopsClaims: true }]) })])).toBe("failing");
  });

  it("is live when that flag sits on a check that passed", () => {
    expect(state([machine({ preflight: preflight([{ name: "claude", ok: true, stopsClaims: true }]) })])).toBe("live");
  });

  it("is live when the report is not ok but names no failing check", () => {
    expect(state([machine({ preflight: preflight([], false) })])).toBe("live");
  });

  it("is paused, not failing, when a paused machine's sandbox check also failed", () => {
    expect(state([commanded("pause", { preflight: preflight([{ name: "sandbox", ok: false }]) })])).toBe(
      "paused"
    );
  });

  it("keeps the best machine when worse ones come after it", () => {
    expect(state([machine({}), machine({ lastSeenAt: old })])).toBe("live");
    expect(state([commanded("pause"), machine({ lastSeenAt: old })])).toBe("paused");
  });

  it("prefers a live machine over a paused one", () => {
    expect(state([commanded("pause"), machine({})])).toBe("live");
  });

  it("is stale, not paused, when a paused machine has also stopped reporting in", () => {
    expect(state([commanded("pause", { lastSeenAt: old })])).toBe("stale");
  });

  // BP-762. A pause or resume made at the machine goes through its local socket, and the board
  // learns of it only from what the heartbeat says
  describe("a machine that reports its own halt", () => {
    const halted = (paused: boolean, by: string | null, command: string | null) => ({
      halt: { paused, by, command, reportedAt: NOW },
    });
    const readiness = (workers: unknown[]) => machineReadinessFor(workers as never[], board, NOW);

    it("is paused by the machine when the pause was made there, with nothing issued from the board", () => {
      expect(readiness([machine(halted(true, "machine", "pause"))])).toEqual({
        state: "paused",
        bindingError: "",
        haltedBy: "machine",
      });
    });

    it("is stopped by the board when it says the board stopped it", () => {
      expect(readiness([commanded("stop", halted(true, "board", "stop"))])).toMatchObject({
        state: "stopped",
        haltedBy: "board",
      });
    });

    it("is live when it says it runs, although the board's pause stands acknowledged", () => {
      expect(readiness([commanded("pause", halted(false, null, null))])).toEqual({
        state: "live",
        bindingError: "",
        haltedBy: null,
      });
    });

    it("is read from the command it acknowledged when it is too old to report, as the board's", () => {
      expect(readiness([commanded("pause")])).toMatchObject({ state: "paused", haltedBy: "board" });
    });

    // A machine whose worker was replaced by one too old to report goes on heartbeating without it,
    // and what it once said must not stand for ever
    it("is read from its command again once its report is older than a heartbeat can be late", () => {
      const long = new Date(NOW.getTime() - WORKER_STALE_MS - 1000);
      const said = { halt: { paused: true, by: "machine", command: "pause", reportedAt: long } };

      expect(readiness([machine(said)])).toMatchObject({ state: "live", haltedBy: null });
      expect(readiness([commanded("pause", said)])).toMatchObject({ state: "paused", haltedBy: "board" });
    });

    it("is the board's when it does not say who, while the board's pause stands, and the machine's otherwise", () => {
      expect(readiness([commanded("pause", halted(true, null, "pause"))])).toMatchObject({
        haltedBy: "board",
      });
      expect(readiness([machine(halted(true, null, "pause"))])).toMatchObject({ haltedBy: "machine" });
    });
  });
});

// BP-762. The fleet console reads a machine's halt off the same field, and ages it the same way
describe("the halt the fleet console is sent", () => {
  const NOW = new Date("2026-09-26T12:00:00Z");
  const doc = (reportedAt: Date) =>
    ({
      _id: "6a7309535eb49af333b85a04",
      name: "MacBook",
      host: "ada.local",
      repos: [],
      policyOverrides: [],
      enabled: true,
      lastSeenAt: NOW,
      command: "",
      halt: { paused: true, by: "machine", command: "pause", reportedAt },
      createdAt: NOW,
      updatedAt: NOW,
    }) as never;

  it("is what the machine said on its last heartbeat", () => {
    expect(toApiWorker(doc(new Date(NOW.getTime() - 1000)), NOW).halt).toEqual({
      paused: true,
      by: "machine",
      command: "pause",
    });
  });

  it("is nothing once the report is older than a heartbeat can be late", () => {
    expect(toApiWorker(doc(new Date(NOW.getTime() - WORKER_STALE_MS - 1000)), NOW).halt).toBeNull();
  });

  // One reading for every screen that says what a machine is doing, the project list among them
  it("comes with the machine's condition, read the way the task reads it", () => {
    expect(toApiWorker(doc(new Date(NOW.getTime() - 1000)), NOW).condition).toEqual({
      state: "paused",
      haltedBy: "machine",
    });
    const older = {
      ...(doc(new Date(NOW.getTime() - WORKER_STALE_MS - 1000)) as object),
      command: "stop",
      commandIssuedAt: new Date(NOW.getTime() - 60_000),
      commandAckedAt: new Date(NOW.getTime() - 30_000),
    };
    expect(toApiWorker(older as never, NOW).condition).toEqual({ state: "stopped", haltedBy: "board" });
  });
});

// BP-989. A Free organisation past its one machine keeps every machine; the ones after the first say
// why they take nothing, in the same places a machine that cannot use its checkout says why
describe("a machine the Free plan's limit holds", () => {
  const NOW = new Date("2026-10-10T12:00:00Z");
  const board = { _id: "p1", repositoryUrl: "https://github.com/acme/orbit" };
  const fresh = new Date(NOW.getTime() - 1000);
  const old = new Date(NOW.getTime() - WORKER_STALE_MS - 1000);
  const orbit = [{ remote: "git@github.com:acme/orbit.git", path: "/w/orbit" }];
  const machine = (_id: string, over: Record<string, unknown> = {}) =>
    ({ _id, owner: "ada", enabled: true, lastSeenAt: fresh, repos: orbit, ...over }) as never;
  const first = new Set(["first"]);

  it("is held, and says so over a pause or a failing sandbox, which nothing on the machine can lift", () => {
    expect(machineCondition(machine("second"), NOW, true)).toEqual({ state: "held", haltedBy: null });
    expect(
      machineCondition(machine("second", { command: "pause", commandIssuedAt: new Date(NOW.getTime() - 60_000), commandAckedAt: fresh }), NOW, true)
    ).toEqual({ state: "held", haltedBy: null });
  });

  it("is switched off or not reporting before it is held: those are what to see to first", () => {
    expect(machineCondition(machine("second", { enabled: false }), NOW, true).state).toBe("disabled");
    expect(machineCondition(machine("second", { lastSeenAt: old }), NOW, true).state).toBe("stale");
    expect(machineCondition(machine("second"), NOW, false).state).toBe("live");
  });

  it("is held for the board when it is the only machine with the checkout and not the first connected", () => {
    expect(machineReadinessFor([machine("second")], board, NOW, first)).toEqual({
      state: "held",
      bindingError: "",
      haltedBy: null,
    });
    expect(machineReadinessFor([machine("first")], board, NOW, first).state).toBe("live");
    expect(machineReadinessFor([machine("second")], board, NOW, null).state).toBe("live");
  });

  it("gives way to the reader's machine that does claim, and outranks one that only stopped reporting", () => {
    expect(machineReadinessFor([machine("second"), machine("first")], board, NOW, first).state).toBe("live");
    expect(machineReadinessFor([machine("first", { lastSeenAt: old }), machine("second")], board, NOW, first).state).toBe(
      "held"
    );
  });
});

// BP-1066. What the app offers to clone and shows as served is about the primary address alone, as it
// was before a project could list several repositories: a machine holding only a later entry is not
// asked to clone the primary on its own.
describe("the clone offer and the catalogue on a project with several repositories", () => {
  const API = "https://github.com/owner/api";
  const WEB = "https://github.com/owner/web";
  const several = project({
    githubRepo: undefined,
    repositoryUrl: API,
    repositories: [
      { _id: "r-api", url: API },
      { _id: "r-web", url: WEB },
    ],
  });
  const onlyWeb = [{ remote: `${WEB}.git`, path: "/web" }];
  const onlyApi = [{ remote: `${API}.git`, path: "/api" }];

  it("still offers the primary to a machine holding only a later entry, and does not call the project served there", () => {
    expect(offersFor(onlyWeb, [several], [PROJECT_ID])).toHaveLength(1);
    expect(catalogueFor(onlyWeb, [several], [PROJECT_ID], undefined)[0]).toMatchObject({ servedHere: false, wanted: false });
  });

  it("calls it served, and offers nothing, once the primary is held", () => {
    expect(offersFor(onlyApi, [several], [PROJECT_ID])).toEqual([]);
    expect(catalogueFor(onlyApi, [several], [PROJECT_ID], undefined)[0]).toMatchObject({ servedHere: true, wanted: true });
  });
});

// BP-1070. A project that lists several repositories is one run in several working trees: a machine
// takes it only with a usable checkout of every one and a worker that says it can run them together.
describe("a project that lists several repositories", () => {
  const API = "https://github.com/owner/api";
  const WEB = "https://github.com/owner/web";
  const several = project({
    githubRepo: undefined,
    repositoryUrl: API,
    repositories: [
      { _id: "r-api", url: API, name: "api" },
      { _id: "r-web", url: WEB, name: "web" },
    ],
  });
  const checkouts = (...remotes: string[]) => remotes.map((remote) => ({ remote, path: `/e2e/${remote.split("/").pop()}` }));
  const holding = (...remotes: string[]) => worker({ repos: checkouts(...remotes) });
  const capable = ["multi-repository"];
  const claim = (machine: never, capabilities: readonly string[], others: never[] = []) =>
    verdictFor(machine, several, PROTOCOL_VERSION, now, others, [PROJECT_ID], capabilities);

  it("takes a machine that holds both and says it can run several", () => {
    expect(claim(holding(`${API}.git`, `${WEB}.git`), capable)).toEqual({ ok: true });
  });

  it("refuses a worker that does not say it can, however many checkouts it holds", () => {
    const verdict = claim(holding(`${API}.git`, `${WEB}.git`), []);

    expect(verdict).toEqual({ ok: false, reason: expect.stringContaining("update the worker") });
  });

  it("refuses a machine that holds only one, naming the one it lacks", () => {
    expect(claim(holding(`${API}.git`), capable)).toEqual({ ok: false, reason: "this worker reports no checkout of web" });
    expect(claim(holding(`${WEB}.git`), capable)).toEqual({ ok: false, reason: "this worker reports no checkout of api" });
  });

  it("refuses a machine whose checkout of one repository was lost to an earlier process on the same host", () => {
    const mine = { _id: "w2", name: "second", host: "mac.home", enabled: true, lastSeenAt: fresh, createdAt: new Date("2026-02-01"), repos: checkouts(`${API}.git`, `${WEB}.git`), owner: "6a732075133f935b19154cd2", protocolVersion: PROTOCOL_VERSION };
    const older = { _id: "w1", name: "first", host: "mac.home", enabled: true, lastSeenAt: fresh, createdAt: new Date("2026-01-01"), repos: checkouts(`${WEB}.git`) };

    expect(claim(mine as never, capable, [older as never])).toEqual({ ok: false, reason: "this worker reports no checkout of web" });
  });

  it("names every repository the machine lacks", () => {
    expect(claim(holding(), capable)).toEqual({ ok: false, reason: "this worker reports no checkout of api, web" });
  });

  // A one-entry stored list is still one repository: it must not demand the capability or a list
  it("treats a project that stores one entry as one repository", () => {
    const stored = project({ githubRepo: undefined, repositoryUrl: API, repositories: [{ _id: "r-api", url: API, name: "api" }] });

    expect(verdictFor(holding(`${API}.git`), stored, PROTOCOL_VERSION, now, [], [PROJECT_ID], [])).toEqual({ ok: true });
    const [assignment] = assignmentsFor(checkouts(`${API}.git`), [stored], [PROJECT_ID], []);
    expect(assignment.remote).toBe(`${API}.git`);
    expect(assignment).not.toHaveProperty("repositories");
  });

  it("is the control: a project with one repository needs no capability and no list", () => {
    expect(verdictFor(worker(), project(), PROTOCOL_VERSION, now, [], [PROJECT_ID], [])).toEqual({ ok: true });
  });

  describe("the assignment", () => {
    it("lists every repository with the remote the machine reported, and keeps the primary's as `remote`", () => {
      const [assignment] = assignmentsFor(checkouts(`${WEB}.git`, `${API}.git`), [several], [PROJECT_ID], capable);

      expect(assignment.remote).toBe(`${API}.git`);
      expect(assignment.repositories).toEqual([
        { id: "r-api", name: "api", remote: `${API}.git` },
        { id: "r-web", name: "web", remote: `${WEB}.git` },
      ]);
    });

    it("offers none to a worker that cannot run several, nor to a machine missing one", () => {
      expect(assignmentsFor(checkouts(`${API}.git`, `${WEB}.git`), [several], [PROJECT_ID], [])).toEqual([]);
      expect(assignmentsFor(checkouts(`${API}.git`), [several], [PROJECT_ID], capable)).toEqual([]);
    });

    it("leaves a project with one repository exactly as it was, with no list", () => {
      const [assignment] = assignmentsFor(checkouts(REMOTE), [project()], [PROJECT_ID]);

      expect(assignment.remote).toBe(REMOTE);
      expect(assignment).not.toHaveProperty("repositories");
    });
  });
});
