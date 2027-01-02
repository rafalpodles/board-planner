import { beforeEach, describe, expect, it, vi } from "vitest";

const { getAuthUser, logInstanceAudit, library } = vi.hoisted(() => ({
  getAuthUser: vi.fn(),
  logInstanceAudit: vi.fn(),
  library: { listSkills: vi.fn(), findSkill: vi.fn(), createSkill: vi.fn(), updateSkill: vi.fn(), deleteSkill: vi.fn(), toApiSkill: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser, RateLimitError: class extends Error {} }));
vi.mock("@/lib/instanceAudit", () => ({ logInstanceAudit }));
const agentsWithSkill = vi.fn();
vi.mock("@/lib/agent-skills", () => ({ agentsWithSkill: (...args: unknown[]) => agentsWithSkill(...args) }));
vi.mock("@/lib/skills", () => ({ ...library, skillSize: () => "1 file, 1 B" }));

const { SKILL_BODY_MAX_BYTES } = await import("@/lib/skill-rules");
const list = await import("./route");
const one = await import("./[skillId]/route");

const SKILL = "507f1f77bcf86cd799439012";
const DRAFT = { name: "one", description: "d", files: [{ path: "SKILL.md", text: "x" }] };
const ADMIN = { _id: "u1", username: "anna", role: "admin" };
const MEMBER = { ...ADMIN, role: "member" };
const BY_TOKEN = { viaMachineCredential: true };

type Handler = typeof list.POST;
const READS: [string, Handler][] = [
  ["GET the list", list.GET],
  ["GET one", one.GET],
];
const WRITES: [string, Handler, unknown][] = [
  ["POST", list.POST, DRAFT],
  ["PUT", one.PUT, { ...DRAFT, revision: 1 }],
  ["DELETE", one.DELETE, { revision: 1 }],
];

const call = (handler: Handler, body?: unknown) =>
  handler(new Request("http://localhost/api", { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), {
    params: Promise.resolve({ skillId: SKILL }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue(ADMIN);
  agentsWithSkill.mockResolvedValue([]);
  library.listSkills.mockResolvedValue([]);
  library.toApiSkill.mockImplementation(async (_db, skill) => skill);
  library.findSkill.mockResolvedValue({ name: "one" });
  library.createSkill.mockResolvedValue({ ok: true, skill: { name: "one" }, changes: ["1 file, 1 B"] });
  library.updateSkill.mockResolvedValue({ ok: true, skill: { name: "two" }, changes: ["Renamed from one", "SKILL.md changed"] });
  library.deleteSkill.mockResolvedValue({ ok: true, skill: { name: "one" } });
});

const touched = () => Object.entries(library).flatMap(([name, fn]) => (fn.mock.calls.length ? [name] : []));

describe.each(READS)("%s", (_what, handler) => {
  it.each([
    ["an admin", ADMIN],
    ["a member", MEMBER],
    ["a member's token, as the gates and steps do", { ...MEMBER, ...BY_TOKEN }],
  ])("answers %s", async (_who, user) => {
    getAuthUser.mockResolvedValue(user);
    expect((await call(handler)).status).toBe(200);
  });

  it("answers 401 to nobody", async () => {
    getAuthUser.mockResolvedValue(null);
    expect((await call(handler)).status).toBe(401);
    expect(touched()).toEqual([]);
  });
});

describe.each(WRITES)("%s", (_what, handler, body) => {
  it.each([
    ["a member", MEMBER, "Forbidden"],
    ["a member's token", { ...MEMBER, ...BY_TOKEN }, "Forbidden"],
    ["an admin's token or connection", { ...ADMIN, ...BY_TOKEN }, "Interactive session required"],
  ])("answers 403 to %s, and writes nothing", async (_who, user, error) => {
    getAuthUser.mockResolvedValue(user);
    const response = await call(handler, body);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error });
    expect(touched()).toEqual([]);
    expect(logInstanceAudit).not.toHaveBeenCalled();
  });

  it("answers an admin in the app", async () => {
    expect((await call(handler, body)).status).toBeLessThan(300);
  });
});

describe("the previous version", () => {
  it.each([[ADMIN, true], [MEMBER, false], [{ ...ADMIN, viaMachineCredential: true }, false]])("is given to an admin in the app alone", async (user, given) => {
    getAuthUser.mockResolvedValue(user);
    await call(one.GET);
    expect(library.toApiSkill.mock.calls[0][2]).toBe(given);
  });
});

describe("what the audit log is told", () => {
  it.each([
    ["skill_created", list.POST, DRAFT, "one", "1 file, 1 B"],
    ["skill_updated", one.PUT, { ...DRAFT, revision: 1 }, "two", "Renamed from one; SKILL.md changed"],
    ["skill_deleted", one.DELETE, { revision: 1 }, "one", "1 file, 1 B"],
  ] as [string, Handler, unknown, string, string][])("is %s", async (action, handler, body, target, detail) => {
    await call(handler, body);
    expect(logInstanceAudit).toHaveBeenCalledWith(expect.anything(), { action, user: "u1", actorUsername: "anna", target, detail });
  });

  it("is nothing for a save that changed nothing, or was refused", async () => {
    library.updateSkill.mockResolvedValue({ ok: true, skill: { name: "one" }, changes: [] });
    expect((await call(one.PUT, { ...DRAFT, revision: 1 })).status).toBe(200);
    library.updateSkill.mockResolvedValue({ ok: false, status: 409, error: "changed" });
    expect((await call(one.PUT, { ...DRAFT, revision: 1 })).status).toBe(409);
    library.createSkill.mockResolvedValue({ ok: false, status: 400, error: "full" });
    expect(await (await call(list.POST, DRAFT)).json()).toEqual({ error: "full" });
    for (const status of [404, 409]) {
      library.deleteSkill.mockResolvedValue({ ok: false, status, error: "no" });
      expect((await call(one.DELETE, { revision: 1 })).status).toBe(status);
    }
    expect(logInstanceAudit).not.toHaveBeenCalled();
  });
});

describe("how much is read of a request", () => {
  const sized = (handler: Handler, bytes: number) => {
    const body = JSON.stringify({ ...DRAFT, revision: 1 });
    return handler(new Request("http://localhost/api", { method: "POST", body: body + " ".repeat(bytes - body.length) }), {
      params: Promise.resolve({ skillId: SKILL }),
    });
  };
  it.each([
    ["adding", list.POST, SKILL_BODY_MAX_BYTES],
    ["editing", one.PUT, SKILL_BODY_MAX_BYTES],
    ["deleting", one.DELETE, 64 * 1024],
  ] as [string, Handler, number][])("has a bound of its own when %s", async (_what, handler, most) => {
    expect((await sized(handler, most)).status).toBeLessThan(300);
    vi.clearAllMocks();
    getAuthUser.mockResolvedValue(ADMIN);
    expect((await sized(handler, most + 1)).status).toBe(413);
    expect(touched()).toEqual([]);
  });
});

describe("what is refused before the library", () => {
  it("is a skill the rules do not take", async () => {
    for (const [handler, extra] of [[list.POST, {}], [one.PUT, { revision: 1 }]] as [Handler, object][]) {
      const response = await call(handler, { ...DRAFT, ...extra, name: "../x" });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(/name/);
    }
    expect(touched()).toEqual([]);
  });

  it("is an edit or a deletion that does not say which version it was made on", async () => {
    expect((await call(one.PUT, DRAFT)).status).toBe(400);
    for (const body of [{}, { revision: { $gt: 0 } }]) expect((await call(one.DELETE, body)).status).toBe(400);
    expect(touched()).toEqual([]);
  });

  it("is a skill that does not exist", async () => {
    library.findSkill.mockResolvedValue(null);
    expect((await call(one.GET)).status).toBe(404);
  });
});

it("keeps a skill that agents use, naming them as for a gate or step, and somebody else's only by its owner", async () => {
  agentsWithSkill.mockResolvedValue([
    { name: "Default", scope: "global", owner: null },
    { name: "Mine", scope: "user", owner: { _id: "u1", username: "anna" } },
    { name: "Secret plan", scope: "user", owner: { _id: "u2", username: "ben" } },
  ]);
  const response = await call(one.DELETE, { revision: 1 });
  expect([response.status, await response.json()]).toEqual([
    409,
    { error: "Still used by Default, Mine, a personal agent of ben. Take it out of those agents first." },
  ]);
  expect(library.deleteSkill).not.toHaveBeenCalled();
  expect(logInstanceAudit).not.toHaveBeenCalled();
  expect(agentsWithSkill).toHaveBeenCalledWith(expect.anything(), SKILL);
});
