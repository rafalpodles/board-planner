import { describe, it, expect, vi, beforeEach } from "vitest";
import sift from "sift";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";

const verifyWorkerCredential = vi.fn();
const touchWorker = vi.fn();

const projectFind = vi.fn();
const projectFindQuery = vi.fn();
const workerUpdateOne = vi.fn();
const workerFind = vi.fn();
const accessibleProjectIds = vi.fn();
const userFindOne = vi.fn();

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
// Honours the projection, so a route that forgets to select `repositories` sees the project as the
// one-repository project it would be, which is how it would be handed to a worker.
async function projectedDocs(read: () => Promise<unknown>, fields: string) {
  const keep = new Set(["_id", ...fields.split(/\s+/).filter(Boolean)]);
  const docs = (await read()) as Record<string, unknown>[];
  return docs.map((doc) => Object.fromEntries(Object.entries(doc).filter(([key]) => keep.has(key))));
}

vi.mock("@/lib/grants", () => ({ accessibleProjectIds, check: vi.fn() }));
vi.mock("@/models/user", () => ({ User: { findOne: userFindOne, exists: async () => null } }));
vi.mock("@/models/project", () => ({
  Project: {
    find: (query: unknown) => {
      projectFindQuery(query);
      return { select: (fields: string) => ({ lean: () => projectedDocs(projectFind, fields) }) };
    },
  },
}));
vi.mock("@/models/worker", () => ({
  Worker: { updateOne: workerUpdateOne, find: () => ({ select: workerFind }) },
}));
vi.mock("@/lib/worker-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worker-service")>();
  return { ...actual, verifyWorkerCredential, touchWorker };
});

const stopsFor = vi.fn(async (): Promise<unknown[]> => []);
vi.mock("@/lib/run-stop", () => ({ stopsFor }));
const waitingForOwner = vi.fn(async (): Promise<unknown[]> => []);
vi.mock("@/lib/waiting-questions", () => ({ waitingForOwner }));

const { POST } = await import("./route");

const WORKER_ID = "69a52e3b399b27d3cbb2c5a5";
const PROJECT_ID = "69a52e3b399b27d3cbb2c5b7";
const OWNER_ID = "6a732075133f935b19154cd2";
const REMOTE = "git@github.com:owner/repo.git";

function enabledProject() {
  return {
    _id: PROJECT_ID,
    key: "BP",
    name: "Board Planner",
    githubRepo: "owner/repo",
    worker: { enabled: true, policy: { model: "sonnet" }, policyOverrides: ["model"] },
  };
}

function workerDoc(overrides: Record<string, unknown> = {}) {
  return {
    _id: WORKER_ID,
    enabled: true,
    version: "1.0.0",
    host: "mac.home",
    lastSeenAt: new Date(),
    createdAt: new Date("2026-06-01"),
    policy: { pollIntervalMs: 5000 },
    policyOverrides: ["pollIntervalMs"],
    repos: [{ remote: REMOTE, path: "/repo" }],
    // BP-305/BP-358: assignments are what the owner can reach, narrowed by the reported repos
    owner: OWNER_ID,
    command: "",
    commandIssuedAt: null,
    ...overrides,
  };
}

function request(body: unknown = {}, headers: Record<string, string> = {}) {
  return {
    req: new Request(`http://localhost/api/workers/${WORKER_ID}/heartbeat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer cpw_secret",
        "x-worker-id": WORKER_ID,
        "x-cp-protocol": "1",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    ctx: { params: Promise.resolve({ workerId: WORKER_ID }) },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  projectFind.mockResolvedValue([enabledProject()]);
  workerUpdateOne.mockResolvedValue({});
  workerFind.mockResolvedValue([]);
  verifyWorkerCredential.mockResolvedValue(workerDoc());
  touchWorker.mockResolvedValue(undefined);
  userFindOne.mockResolvedValue({ _id: OWNER_ID, role: "member" });
  accessibleProjectIds.mockResolvedValue([PROJECT_ID]);
});

describe("POST /api/workers/:workerId/heartbeat", () => {
  // The one channel that survives SSE loss and a restart: the worker applies what this says,
  // and keys "already applied" on the issuance
  it("carries the standing command and its issuance", async () => {
    verifyWorkerCredential.mockResolvedValue(
      workerDoc({ command: "pause", commandIssuedAt: new Date("2026-08-01T12:00:00.000Z") })
    );
    const { req, ctx } = request();

    const response = await POST(req, ctx);

    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.command).toBe("pause");
    expect(json.commandIssuedAt).toBe("2026-08-01T12:00:00.000Z");
  });

  it("reports no issuance when no command has ever been issued", async () => {
    const { req, ctx } = request();

    const json = await (await POST(req, ctx)).json();

    expect(json.command).toBe("");
    expect(json.commandIssuedAt).toBeNull();
  });

  it("refuses a disabled worker with the abort verdict instead of a command", async () => {
    verifyWorkerCredential.mockResolvedValue(workerDoc({ enabled: false, command: "pause" }));
    const { req, ctx } = request();

    const response = await POST(req, ctx);

    expect(response.status).toBe(403);
    expect((await response.json()).abort).toBe(true);
    expect(touchWorker).not.toHaveBeenCalled();
  });

  // Only the fields an operator set. A worker that is handed the whole stored policy pins every
  // field forever, because the schema materialises a default into each one at creation — so a
  // later change to a default would never reach it.
  it("returns the machine's own pinned settings, and nothing else", async () => {
    const { req, ctx } = request();

    const json = await (await POST(req, ctx)).json();

    expect(json.policy).toEqual({ pollIntervalMs: 5000 });
  });

  it("sends nothing when the operator pinned nothing on this machine", async () => {
    verifyWorkerCredential.mockResolvedValue(workerDoc({ policyOverrides: [] }));
    const { req, ctx } = request();

    expect((await (await POST(req, ctx)).json()).policy).toEqual({});
  });

  // BP-736: the owner switches a project on, an instance admin's lock wins over it — so the rows
  // the assignments are computed from must already leave a locked project out
  it("selects only projects that run workers, leaving out a locked one", async () => {
    const { req, ctx } = request({ repos: [{ remote: "git@github.com:owner/repo.git", path: "/r" }] });
    await POST(req, ctx);

    const matches = sift(projectFindQuery.mock.calls[0][0]);
    expect(matches({ organisation: DEFAULT_ORGANISATION_ID, worker: { enabled: true } })).toBe(true);
    expect(matches({ organisation: DEFAULT_ORGANISATION_ID, worker: { enabled: true, lockedByInstance: true } })).toBe(false);
    expect(matches({ organisation: DEFAULT_ORGANISATION_ID, worker: { enabled: false } })).toBe(false);
  });

  // The whole inversion in one assertion: a remote comes back, never a path.
  it("answers with assignments keyed by remote, carrying the project's own policy", async () => {
    const { req, ctx } = request();

    const json = await (await POST(req, ctx)).json();

    expect(json.assignments).toEqual([
      { project: PROJECT_ID, key: "BP", name: "Board Planner", remote: REMOTE, policy: { model: "sonnet" } },
    ]);
  });

  it("offers nothing for a project nobody enabled for workers", async () => {
    projectFind.mockResolvedValue([
      { ...enabledProject(), worker: { enabled: false, policy: {}, policyOverrides: [] } },
    ]);
    const { req, ctx } = request();

    expect((await (await POST(req, ctx)).json()).assignments).toEqual([]);
  });

  // BP-358: a non-empty list here is what the worker's own loop iterates and attempts to claim.
  // Offering one to a machine with no owner would send it straight into a claim it cannot win.
  it("offers nothing to a machine with no owner, even when it matches an enabled project", async () => {
    verifyWorkerCredential.mockResolvedValue(workerDoc({ owner: null }));
    const { req, ctx } = request();

    expect((await (await POST(req, ctx)).json()).assignments).toEqual([]);
  });

  it("stores what the worker reported so the fleet console can show it", async () => {
    const reported = [{ remote: REMOTE, path: "/somewhere" }];
    const { req, ctx } = request({ repos: reported });

    await POST(req, ctx);

    expect(workerUpdateOne).toHaveBeenCalledWith(
      { _id: WORKER_ID, organisation: DEFAULT_ORGANISATION_ID },
      { $set: { repos: reported } }
    );
  });

  // An older worker that does not report yet must keep the inventory it already has, or it would
  // silently lose every project the moment it heartbeats.
  it("keeps the stored inventory when a heartbeat carries none", async () => {
    const { req, ctx } = request();

    const json = await (await POST(req, ctx)).json();

    expect(workerUpdateOne).not.toHaveBeenCalled();
    expect(json.assignments).toHaveLength(1);
  });
});

// Two worker processes sharing one working tree both run git in it. Different machines cannot, so
// only a same-host pair collides — and the one that got there first keeps it.
describe("one working tree, one worker", () => {
  // Registered earlier than the worker under test, so it is the one that keeps the checkout
  const otherOnSameHost = {
    _id: "w2",
    name: "second-process",
    host: "mac.home",
    enabled: true,
    lastSeenAt: new Date(),
    createdAt: new Date("2020-01-01"),
    repos: [{ remote: REMOTE, path: "/repo" }],
  };

  it("offers nothing for a checkout another live process on this host already has", async () => {
    workerFind.mockResolvedValue([otherOnSameHost]);
    const { req, ctx } = request({ repos: [{ remote: REMOTE, path: "/repo" }] });

    expect((await (await POST(req, ctx)).json()).assignments).toEqual([]);
  });

  it("still offers it when the other worker is on a different machine", async () => {
    workerFind.mockResolvedValue([{ ...otherOnSameHost, host: "other-laptop" }]);
    const { req, ctx } = request({ repos: [{ remote: REMOTE, path: "/repo" }] });

    expect((await (await POST(req, ctx)).json()).assignments).toHaveLength(1);
  });

  it("takes the checkout over once the other process has gone stale", async () => {
    const stale = { ...otherOnSameHost, lastSeenAt: new Date(Date.now() - 60 * 60 * 1000) };
    workerFind.mockResolvedValue([stale]);
    const { req, ctx } = request({ repos: [{ remote: REMOTE, path: "/repo" }] });

    expect((await (await POST(req, ctx)).json()).assignments).toHaveLength(1);
  });

  // Only the contested checkout drops out; a second, uncontested one must still be offered
  it("drops only the contested checkout, not the whole inventory", async () => {
    workerFind.mockResolvedValue([otherOnSameHost]);
    accessibleProjectIds.mockResolvedValue([PROJECT_ID, "p2"]);
    projectFind.mockResolvedValue([
      enabledProject(),
      { _id: "p2", githubRepo: "owner/other", worker: { enabled: true, policy: {}, policyOverrides: [] } },
    ]);
    const { req, ctx } = request({
      repos: [
        { remote: REMOTE, path: "/repo" },
        { remote: "git@github.com:owner/other.git", path: "/other" },
      ],
    });

    const assignments = (await (await POST(req, ctx)).json()).assignments;

    expect(assignments.map((a: { project: string }) => a.project)).toEqual(["p2"]);
  });
});

// Preflight arrives from the worker, so it is rebuilt field by field like the checkout list rather
// than trusted. A machine that cannot run the work has to show that in the console instead of
// looking live, enabled and error-free.
describe("the preflight report a worker sends", () => {
  function preflightPatch() {
    return touchWorker.mock.calls[0]?.[2]?.preflight;
  }

  it("stores the verdict, the account and every check", async () => {
    const { req, ctx } = request({
      preflight: {
        ok: false,
        account: "someone@example.com",
        checks: [
          { name: "git", ok: true, detail: "/opt/homebrew/bin/git" },
          { name: "gh", ok: false, detail: "not authenticated" },
        ],
      },
    });

    await POST(req, ctx);

    expect(preflightPatch()).toMatchObject({
      ok: false,
      account: "someone@example.com",
      checks: [
        { name: "git", ok: true, detail: "/opt/homebrew/bin/git" },
        { name: "gh", ok: false, detail: "not authenticated" },
      ],
    });
    expect(preflightPatch()?.reportedAt).toBeInstanceOf(Date);
  });

  it("leaves the stored report alone when a worker sends none", async () => {
    const { req, ctx } = request({ version: "1.0.0" });

    await POST(req, ctx);

    expect(touchWorker.mock.calls[0]?.[2]).not.toHaveProperty("preflight");
  });

  it("drops a report whose verdict is not a boolean rather than storing half of one", async () => {
    const { req, ctx } = request({ preflight: { ok: "yes", checks: [] } });

    await POST(req, ctx);

    expect(touchWorker.mock.calls[0]?.[2]).not.toHaveProperty("preflight");
  });

  it("drops malformed checks but keeps the rest of the report", async () => {
    const { req, ctx } = request({
      preflight: {
        ok: true,
        checks: [{ name: "git", ok: true, detail: "fine" }, "nonsense", { ok: true }, { name: "npm", ok: "no" }],
      },
    });

    await POST(req, ctx);

    expect(preflightPatch()?.checks).toEqual([
      { name: "git", ok: true, warn: false, detail: "fine" },
    ]);
  });

  /**
   * BP-606. A check may pass at a cost the operator chose — the agent running unconfined is the one
   * in the product — and the fleet screen renders such a row inline rather than leaving it in a
   * tooltip. `warn` is rebuilt like every other field a worker sends.
   */
  it("keeps a warning on a check that passed", async () => {
    const { req, ctx } = request({
      preflight: {
        ok: true,
        checks: [{ name: "sandbox", ok: true, warn: true, detail: "nothing confines this agent" }],
      },
    });

    await POST(req, ctx);

    expect(preflightPatch()?.checks[0]).toMatchObject({ ok: true, warn: true });
  });

  // "failed, and also a warning" is not a state: a worker sending one would otherwise paint a red
  // row amber, which is the one direction this must not go.
  it("drops a warning from a check that failed", async () => {
    const { req, ctx } = request({
      preflight: {
        ok: false,
        checks: [{ name: "sandbox", ok: false, warn: true, detail: "there is no sandbox here" }],
      },
    });

    await POST(req, ctx);

    expect(preflightPatch()?.checks[0]).toMatchObject({ ok: false, warn: false });
  });

  it("takes a check with no warning at all, which is every check an older worker sends", async () => {
    const { req, ctx } = request({
      preflight: { ok: true, checks: [{ name: "git", ok: true, detail: "fine" }] },
    });

    await POST(req, ctx);

    expect(preflightPatch()?.checks[0]).toMatchObject({ warn: false });
  });

  /**
   * A worker too old to send `warn` still reports the unconfined sandbox as a plain pass, and
   * enrolling a machine is self-service — so a mixed-version fleet is the ordinary state, not an
   * edge case. Read from the flag alone, such a machine renders a clean `ready`: an agent running
   * with nothing confining its writes, and the instance admin told nothing (found in review).
   */
  it("recognises an older worker's unconfined machine by what its sandbox check says", async () => {
    const { req, ctx } = request({
      preflight: {
        ok: true,
        checks: [
          {
            name: "sandbox",
            ok: true,
            detail:
              "CP_ALLOW_UNCONFINED_AGENT is set; the agent runs with nothing confining its writes",
          },
        ],
      },
    });

    await POST(req, ctx);

    expect(preflightPatch()?.checks[0]).toMatchObject({ ok: true, warn: true });
  });

  // The control: a sandbox check that passed because the sandbox works is not a warning, and no
  // other check is read for the marker at all.
  it("leaves a working sandbox, and any other check, unwarned", async () => {
    const { req, ctx } = request({
      preflight: {
        ok: true,
        checks: [
          { name: "sandbox", ok: true, detail: "the agent can only write inside its own worktree" },
          { name: "git", ok: true, detail: "mentions CP_ALLOW_UNCONFINED_AGENT for no reason" },
        ],
      },
    });

    await POST(req, ctx);

    expect(preflightPatch()?.checks.map((c: { warn: boolean }) => c.warn)).toEqual([false, false]);
  });

  // And a machine whose sandbox is broken stays red rather than turning amber on the same words.
  it("does not turn a failed sandbox check into a warning", async () => {
    const { req, ctx } = request({
      preflight: {
        ok: false,
        checks: [
          {
            name: "sandbox",
            ok: false,
            detail: "set CP_ALLOW_UNCONFINED_AGENT=1 on this machine to run anyway",
          },
        ],
      },
    });

    await POST(req, ctx);

    expect(preflightPatch()?.checks[0]).toMatchObject({ ok: false, warn: false });
  });

  it("keeps a failed check's word that it stops the machine's claims, and only on a failed check", async () => {
    const { req, ctx } = request({
      preflight: {
        ok: false,
        checks: [
          { name: "claude", ok: false, stopsClaims: true, detail: "not signed in" },
          { name: "git", ok: true, stopsClaims: true, detail: "" },
          { name: "gh", ok: false, stopsClaims: "yes", detail: "" },
        ],
      },
    });

    await POST(req, ctx);

    const [claude, git, gh] = preflightPatch()?.checks ?? [];
    expect(claude.stopsClaims).toBe(true);
    expect(git).not.toHaveProperty("stopsClaims");
    expect(gh).not.toHaveProperty("stopsClaims");
  });

  it("caps what a worker can write into the console", async () => {
    const { req, ctx } = request({
      preflight: {
        ok: true,
        account: "a".repeat(500),
        checks: [{ name: "git", ok: true, detail: "b".repeat(2000) }],
      },
    });

    await POST(req, ctx);

    expect(preflightPatch()?.account).toHaveLength(200);
    expect(preflightPatch()?.checks[0].detail).toHaveLength(500);
  });
});

// BP-762. The only way a pause or resume made at the machine reaches the board
describe("the halt a worker reports", () => {
  function haltPatch() {
    return touchWorker.mock.calls[0]?.[2]?.halt;
  }

  it("stores a pause made at the machine, as the machine's", async () => {
    const { req, ctx } = request({ halt: { paused: true, by: "machine", command: "pause" } });

    await POST(req, ctx);

    expect(haltPatch()).toMatchObject({ paused: true, by: "machine", command: "pause" });
    expect(haltPatch()?.reportedAt).toBeInstanceOf(Date);
  });

  it("stores running as running, whoever the worker says had halted it before", async () => {
    const { req, ctx } = request({ halt: { paused: false, by: "board", command: "stop" } });

    await POST(req, ctx);

    expect(haltPatch()).toMatchObject({ paused: false, by: null, command: null });
  });

  it("keeps a pause whose source or kind it does not recognise, without either", async () => {
    const { req, ctx } = request({ halt: { paused: true, by: "somebody", command: "reboot" } });

    await POST(req, ctx);

    expect(haltPatch()).toMatchObject({ paused: true, by: null, command: null });
  });

  it("leaves the stored halt alone when a worker too old to report one sends none", async () => {
    const { req, ctx } = request({ version: "1.0.0" });

    await POST(req, ctx);

    expect(touchWorker.mock.calls[0]?.[2]).not.toHaveProperty("halt");
  });

  it("drops a halt whose paused is not a boolean", async () => {
    const { req, ctx } = request({ halt: { paused: "yes", by: "machine", command: "pause" } });

    await POST(req, ctx);

    expect(touchWorker.mock.calls[0]?.[2]).not.toHaveProperty("halt");
  });

  it("stores nothing for a switched-off machine, which is refused before anything is written", async () => {
    verifyWorkerCredential.mockResolvedValue(workerDoc({ enabled: false }));
    const { req, ctx } = request({ halt: { paused: true, by: "machine", command: "pause" } });

    const res = await POST(req, ctx);

    expect(res.status).toBe(403);
    expect(touchWorker).not.toHaveBeenCalled();
  });
});

// BP-323: every other worker's claim and heartbeat read this inventory back
describe("POST heartbeat — what one worker may store about itself", () => {
  const storedRepos = () => workerUpdateOne.mock.calls[0][1].$set.repos as { remote: string }[];
  const touched = () => touchWorker.mock.calls[0][2] as Record<string, unknown>;

  it("keeps at most 200 reported checkouts", async () => {
    const repos = Array.from({ length: 250 }, (_, i) => ({ remote: `git@github.com:o/r${i}.git`, path: `/r${i}` }));
    const { req, ctx } = request({ repos });

    expect((await POST(req, ctx)).status).toBe(200);
    expect(storedRepos()).toHaveLength(200);
  });

  it("drops a checkout whose remote or path is past its bound, rather than storing a cut one", async () => {
    const { req, ctx } = request({
      repos: [
        { remote: `git@github.com:o/${"r".repeat(1000)}.git`, path: "/long-remote" },
        { remote: REMOTE, path: `/${"p".repeat(1000)}` },
        { remote: REMOTE, path: "/fine" },
      ],
    });

    await POST(req, ctx);

    expect(storedRepos()).toEqual([{ remote: REMOTE, path: "/fine" }]);
  });

  it("bounds the version, the binding error and the preflight checks", async () => {
    const checks = Array.from({ length: 80 }, (_, i) => ({ name: `c${i}`, ok: true, detail: "" }));
    const { req, ctx } = request({
      version: "v".repeat(5000),
      bindingError: "e".repeat(10_000),
      preflight: { ok: true, account: "a", checks },
    });

    await POST(req, ctx);

    expect(String(touched().version)).toHaveLength(100);
    expect(String(touched().bindingError)).toHaveLength(2000);
    expect((touched().preflight as { checks: unknown[] }).checks).toHaveLength(50);
  });

  // BP-1165
  it("stores the projects whose gates the checkout refuses, dropping what is not a project id and a reason", async () => {
    const project = "69a52e3b399b27d3cbb2c5a5";
    const { req, ctx } = request({
      gatesRefused: [
        { project, reason: `  ${"r".repeat(600)}` },
        { project, reason: "a second entry for the same project" },
        { project: "../../etc", reason: "x" },
        { project: { $ne: null }, reason: "x" },
        { project: "69a52e3b399b27d3cbb2c5a6" },
        "nonsense",
      ],
    });

    await POST(req, ctx);

    expect(touched().gatesRefused).toEqual([{ project, reason: "r".repeat(500) }]);
  });

  it("keeps at most 200 refused projects", async () => {
    const gatesRefused = Array.from({ length: 201 }, (_, i) => ({ project: i.toString(16).padStart(24, "0"), reason: "x" }));
    const { req, ctx } = request({ gatesRefused });

    await POST(req, ctx);

    expect(touched().gatesRefused).toHaveLength(200);
  });

  it("clears the refused gates of a worker that sends none, as one older than BP-1165 does", async () => {
    const { req, ctx } = request({});

    await POST(req, ctx);

    expect(touched().gatesRefused).toEqual([]);
  });

  it("drops a preflight check whose name is past 200 characters", async () => {
    const { req, ctx } = request({
      preflight: { ok: true, account: "a", checks: [{ name: "n".repeat(201), ok: true }, { name: "git", ok: true }] },
    });

    await POST(req, ctx);

    expect((touched().preflight as { checks: { name: string }[] }).checks.map((c) => c.name)).toEqual(["git"]);
  });

  it("refuses a heartbeat body past 512 KB", async () => {
    const { req, ctx } = request({ bindingError: "e".repeat(600 * 1024) });

    const response = await POST(req, ctx);

    expect(response.status).toBe(413);
    expect(touchWorker).not.toHaveBeenCalled();
  });

  it("still treats an unreadable body as a heartbeat with nothing to report", async () => {
    const req = new Request(`http://localhost/api/workers/${WORKER_ID}/heartbeat`, {
      method: "POST",
      headers: { authorization: "Bearer cpw_secret", "x-worker-id": WORKER_ID, "x-cp-protocol": "1" },
      body: "",
    });

    const response = await POST(req, { params: Promise.resolve({ workerId: WORKER_ID }) });

    expect(response.status).toBe(200);
    // Nothing reported is nothing cleared: the binding error and the refused gates stay as stored
    const patch = touchWorker.mock.calls[0][2] as Record<string, unknown>;
    expect(patch).not.toHaveProperty("bindingError");
    expect(patch).not.toHaveProperty("gatesRefused");
  });
});

// BP-1070. What the worker says it can do decides whether a project that lists several repositories
// is offered to it at all.
// BP-1278
describe("POST heartbeat — runs somebody stopped", () => {
  const stop = { runId: "run-1", projectId: PROJECT_ID, taskId: "69a52e3b399b27d3cbb2c5c9", by: "Ann" };

  it("names this machine's stopped runs beside the standing command", async () => {
    stopsFor.mockResolvedValueOnce([stop]);
    const { req, ctx } = request();

    const body = await (await POST(req, ctx)).json();

    expect(body.stops).toEqual([stop]);
    expect(stopsFor).toHaveBeenCalledWith(expect.anything(), WORKER_ID);
  });
});

// BP-1271
it("POST heartbeat names what this machine's runs asked its owner", async () => {
  const waiting = [{ key: "BP-7", title: "Store the invoices" }];
  waitingForOwner.mockResolvedValueOnce(waiting);
  const { req, ctx } = request();

  expect((await (await POST(req, ctx)).json()).waiting).toEqual(waiting);
  expect(waitingForOwner).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ _id: WORKER_ID, owner: OWNER_ID }));
});

describe("POST heartbeat — the multi-repository capability", () => {
  const API = "https://github.com/owner/api";
  const WEB = "https://github.com/owner/web";
  const several = () => ({
    _id: PROJECT_ID,
    key: "BP",
    name: "Board Planner",
    repositoryUrl: API,
    repositories: [
      { _id: "r-api", url: API, name: "api" },
      { _id: "r-web", url: WEB, name: "web" },
    ],
    worker: { enabled: true, policy: {}, policyOverrides: [] },
  });
  const both = [{ remote: `${API}.git`, path: "/api" }, { remote: `${WEB}.git`, path: "/web" }];

  beforeEach(() => {
    projectFind.mockResolvedValue([several()]);
  });

  it("offers the project, with every repository listed, to a worker that says it can", async () => {
    const { req, ctx } = request({ repos: both }, { "x-cp-capabilities": "multi-repository" });

    const json = await (await POST(req, ctx)).json();

    expect(json.assignments).toHaveLength(1);
    expect(json.assignments[0].repositories.map((r: { id: string }) => r.id)).toEqual(["r-api", "r-web"]);
    expect(json.assignments[0].remote).toBe(`${API}.git`);
  });

  it("offers it to no worker that does not say so", async () => {
    const { req, ctx } = request({ repos: both });

    expect((await (await POST(req, ctx)).json()).assignments).toEqual([]);
  });

  it("stores what the worker said, and forgets it when a later heartbeat does not say it", async () => {
    await POST(...Object.values(request({}, { "x-cp-capabilities": "multi-repository" })) as [Request, never]);
    expect(touchWorker.mock.calls[0][2].capabilities).toEqual(["multi-repository"]);

    touchWorker.mockClear();
    await POST(...Object.values(request({})) as [Request, never]);
    expect(touchWorker.mock.calls[0][2].capabilities).toEqual([]);
  });
});
