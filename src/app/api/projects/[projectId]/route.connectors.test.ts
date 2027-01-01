import { beforeEach, describe, expect, it, vi } from "vitest";

const findOne = vi.fn();
const findOneAndUpdate = vi.fn();
const syncUpdate = vi.fn();
const plan = vi.hoisted(() => ({ value: "pro" as "free" | "pro" }));

// The registry holds one connector here: every kind of field, and no default host
vi.mock("@/ee/connectors/coda/definition", () => ({
  coda: {
    id: "coda",
    feature: "integrations.jira",
    brand: "coda",
    name: "Tracker",
    shortName: "Tracker",
    blurb: "",
    upsell: "",
    fields: [
      { kind: "host", name: "trackerHost", label: "Site", fallback: "" },
      { kind: "text", name: "trackerProject", label: "Project" },
      { kind: "text", name: "trackerType", label: "New Items", since: "trackerTypeSince" },
      { kind: "secret", name: "trackerToken", label: "Token", host: "trackerHost" },
      { kind: "map", name: "trackerStatuses", label: "Statuses", host: "trackerHost" },
    ],
    target: "trackerProject",
    required: ["trackerProject", "trackerToken"],
    match: { by: "external-ref", source: "tracker" },
  },
}));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  getAuthUser: async () => ({ _id: "u1", role: "member" }),
  RateLimitError: class RateLimitError extends Error {},
}));
vi.mock("@/lib/grants", async () => {
  const { PERMISSIONS } = await vi.importActual<typeof import("@/lib/permissions")>("@/lib/permissions");
  return { check: async () => true, permissionsIn: async () => [...PERMISSIONS] };
});
vi.mock("@/lib/projectAudit", () => ({ logProjectAudit: vi.fn() }));
vi.mock("@/lib/project-write-images", () => ({
  projectWriteImages: (before: object, updates: object) => {
    const after = { ...before, ...updates };
    return { before, after: { ...after, toObject: () => after, populate: async () => undefined } };
  },
}));
vi.mock("@/lib/encryption", () => ({ encryptSecret: (v: string) => `enc:${v}`, isEncryptionConfigured: () => true }));
vi.mock("@/lib/model-keys", () => ({
  modelKeyAvailability: async () => ({ available: true, needsPlan: false, unreadable: false }),
}));
vi.mock("@/models/trackerSync", () => ({ TrackerSync: { updateOne: syncUpdate } }));
vi.mock("@/models/project", () => ({ Project: { findOne, findOneAndUpdate } }));
vi.mock("@/lib/organisation", () => ({
  getOrganisation: async () => ({ _id: "t1", entitlements: { plan: plan.value, features: [] } }),
}));

const { PUT } = await import("./route");

const PROJECT_ID = "507f1f77bcf86cd799439011";
const put = (body: unknown) =>
  PUT(
    new Request("http://localhost/api/projects/p1", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ projectId: PROJECT_ID }) }
  );
const written = () => JSON.stringify(findOneAndUpdate.mock.calls[0]?.[1] ?? null);

function stored(project: object) {
  const document = { _id: PROJECT_ID, name: "Board", ...project };
  const found = { toObject: () => document, lean: async () => document, select: async () => document };
  findOne.mockReturnValue({ ...found, populate: async () => ({ ...found, _id: PROJECT_ID }) });
  findOneAndUpdate.mockReturnValue({ lean: async () => document });
}

beforeEach(() => {
  vi.clearAllMocks();
  plan.value = "pro";
  stored({});
});

describe("a project write, for a connector with every kind of field", () => {
  it("stores a map and seals the token", async () => {
    const res = await put({ trackerStatuses: { "10001": "in_progress" }, trackerToken: "secret" });

    expect(res.status, await res.clone().text()).toBe(200);
    expect(written()).toContain('"trackerStatuses":{"10001":"in_progress"}');
    expect(written()).toContain('"trackerToken":"enc:secret"');
  });

  it("refuses a map that is not ids, and an object where a text belongs", async () => {
    for (const [body, error] of [
      [{ trackerStatuses: { $set: "x" } }, "trackerStatuses must map one id to another"],
      [{ trackerStatuses: "todo" }, "trackerStatuses must map one id to another"],
      [{ trackerToken: { $gt: "" } }, "trackerToken must be a string"],
    ] as const) {
      const res = await put(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error });
    }
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("keeps the token while no host is named, and drops it once the host moves", async () => {
    stored({ trackerHost: "", trackerToken: "enc:old" });
    expect((await put({ trackerHost: "", trackerProject: "ABC" })).status).toBe(200);
    expect(written()).not.toContain("trackerToken");

    findOneAndUpdate.mockClear();
    stored({ trackerHost: "https://a.example.com", trackerToken: "enc:old" });
    expect((await put({ trackerHost: "https://b.example.com" })).status).toBe(200);
    expect(written()).toContain('"trackerToken":""');
  });

  it("starts its sync over once the board points elsewhere or is disconnected, and not when the same place is saved again", async () => {
    const before = { trackerHost: "https://a.example.com", trackerProject: "ABC" };
    const startsOver = async (body: object) => {
      syncUpdate.mockClear();
      stored(before);
      expect((await put(body)).status).toBe(200);
      return syncUpdate.mock.calls.length > 0;
    };

    expect(await startsOver({ trackerHost: "", trackerProject: "" })).toBe(true);
    expect(syncUpdate.mock.calls[0]).toEqual([expect.objectContaining({ project: expect.anything(), source: "tracker" }), { $set: { target: "" } }]);
    expect(await startsOver({ trackerProject: "XYZ" })).toBe(true);
    expect(await startsOver({ trackerHost: "https://b.example.com" })).toBe(true);
    expect(await startsOver({ ...before, trackerToken: "new" })).toBe(false);
    expect(await startsOver({ trackerType: "Story" })).toBe(false);
  });

  it("drops the map of ids once the host moves, even one sent along, and keeps it on a first set-up and a retyped address", async () => {
    const map = { "10000": "ready" };
    const sent = async (before: object, body: object) => {
      findOneAndUpdate.mockClear();
      stored(before);
      expect((await put(body)).status).toBe(200);
      return written();
    };

    const moved = await sent({ trackerHost: "https://a.example.com", trackerStatuses: map }, { trackerHost: "https://b.example.com", trackerStatuses: map });
    const first = await sent({ trackerHost: "" }, { trackerHost: "https://a.example.com", trackerStatuses: map });
    const retyped = await sent({ trackerHost: "https://a.example.com", trackerStatuses: map }, { trackerHost: "https://A.example.com/", trackerStatuses: map });

    expect(moved).toContain('"trackerStatuses":{}');
    expect(first).toContain('"trackerStatuses":{"10000":"ready"}');
    expect(retyped).toContain('"trackerStatuses":{"10000":"ready"}');
  });

  it("keeps the day a setting was first filled in, by this server's clock", async () => {
    const since = async (before: object, body: object) => {
      findOneAndUpdate.mockClear();
      stored(before);
      expect((await put(body)).status).toBe(200);
      const update = findOneAndUpdate.mock.calls[0][1];
      return (update.$set ?? update).trackerTypeSince;
    };
    const day = new Date("2026-05-01");

    expect(await since({}, { trackerType: "Bug", trackerTypeSince: "2020-01-01" })).toBeInstanceOf(Date);
    expect(await since({}, { trackerType: "Bug", trackerTypeSince: "2020-01-01" })).not.toEqual(new Date("2020-01-01"));
    expect(await since({ trackerType: "Bug" }, { trackerType: "Bug" })).toBeInstanceOf(Date);
    expect(await since({ trackerType: "Bug", trackerTypeSince: day }, { trackerType: "Task" })).toBeUndefined();
    expect(await since({ trackerType: "Bug", trackerTypeSince: day }, { trackerType: "" })).toBeNull();
    expect(await since({ trackerType: "Bug", trackerTypeSince: day }, { trackerProject: "ABC", trackerTypeSince: null })).toBeUndefined();
  });

  it("asks for that connector's own plan, except to clear it", async () => {
    plan.value = "free";
    const refused = await put({ trackerStatuses: { "1": "todo" } });
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({ feature: "integrations.jira" });

    expect((await put({ trackerHost: "", trackerProject: "", trackerToken: "", trackerStatuses: {} })).status).toBe(200);
  });
});
