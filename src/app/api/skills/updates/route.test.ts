import { beforeEach, describe, expect, it, vi } from "vitest";

const CHANGED_MEANWHILE = vi.hoisted(() => ({ ok: false, status: 409, error: "Copy your text" }));
const { getAuthUser, logInstanceAudit, updates, library } = vi.hoisted(() => ({
  getAuthUser: vi.fn(),
  logInstanceAudit: vi.fn(),
  updates: { checkSkills: vi.fn(), readUpdate: vi.fn(), readShown: vi.fn() },
  library: { installedSkills: vi.fn(), findSkill: vi.fn(), updateSkill: vi.fn(), restoreSkill: vi.fn(), toApiSkill: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser, RateLimitError: class extends Error {} }));
vi.mock("@/lib/instanceAudit", () => ({ logInstanceAudit }));
const agentCount = vi.fn();
vi.mock("@/lib/agent-skills", () => ({ agentCount: (...args: unknown[]) => agentCount(...args) }));
vi.mock("@/lib/skills", () => ({ ...library, CHANGED_MEANWHILE }));
vi.mock("@/lib/skill-updates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/skill-updates")>()),
  ...updates,
}));

const { SkillSourceRefused } = await import("@/lib/skill-repository");
const check = await import("./route");
const update = await import("../[skillId]/update/route");
const restore = await import("../[skillId]/restore/route");

const C = "c".repeat(40);
const ADMIN = { _id: "u1", username: "anna", role: "admin" };
const SOURCE = { kind: "github", address: "https://github.com/acme/skills", ref: "main", path: "a", commit: "b".repeat(40) };
const SKILL = { _id: "s1", name: "a", revision: 3, source: SOURCE };
const DRAFT = { name: "a", description: "d", files: [{ path: "SKILL.md", text: "x" }] };
const SHOWN = { revision: 3, commit: C, files: [{ path: "SKILL.md", sha: C }] };
const refused = (status: number, error: string) => new SkillSourceRefused(status, error);

type Handler = typeof check.POST;
const call = (handler: Handler, body?: unknown) =>
  handler(new Request("http://localhost/api", { method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body) }), {
    params: Promise.resolve({ skillId: "s1" }),
  });
const answer = async (handler: Handler, body?: unknown) => {
  const response = await call(handler, body);
  return [response.status, await response.json()];
};

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue(ADMIN);
  library.installedSkills.mockResolvedValue([SKILL]);
  library.findSkill.mockResolvedValue(SKILL);
  library.toApiSkill.mockImplementation(async (_db, { name }) => ({ name }));
  library.updateSkill.mockResolvedValue({ ok: true, skill: { name: "a" }, changes: ["SKILL.md changed", "Taken from x"] });
  library.restoreSkill.mockResolvedValue({ ok: true, skill: { name: "a" }, changes: ["Previous version restored"] });
  updates.checkSkills.mockResolvedValue([{ skillId: "s1", commit: C }]);
  updates.readUpdate.mockResolvedValue({ commit: C });
  agentCount.mockResolvedValue(2);
  updates.readShown.mockResolvedValue({ draft: DRAFT, source: { ...SOURCE, commit: C } });
});

it("reads no more than 64 KB of a request, where the files shown are named by path and hash", async () => {
  const files = Array.from({ length: 80 }, (_, i) => ({ path: `${i}`.padEnd(200, "x"), sha: C.padEnd(64, "0") }));
  expect((await call(update.POST, { ...SHOWN, files })).status).toBe(200);
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue(ADMIN);
  for (const handler of [update.POST, restore.POST]) expect((await call(handler, { ...SHOWN, pad: "x".repeat(64 * 1024) })).status).toBe(413);
  for (const fn of Object.values(library)) expect(fn).not.toHaveBeenCalled();
});

describe.each([
  ["checking", check.POST, {}],
  ["reading an update", update.GET, undefined],
  ["taking an update", update.POST, SHOWN],
  ["restoring", restore.POST, { revision: 3 }],
] as [string, Handler, unknown][])("%s", (_what, handler, body) => {
  it.each([
    ["nobody", null, 401],
    ["a member", { ...ADMIN, role: "member" }, 403],
    ["an admin's token or connection", { ...ADMIN, viaMachineCredential: true }, 403],
  ])("is refused to %s, and reads and writes nothing", async (_who, user, status) => {
    getAuthUser.mockResolvedValue(user);
    expect((await call(handler, body)).status).toBe(status);
    for (const fn of [...Object.values(updates), ...Object.values(library)]) expect(fn).not.toHaveBeenCalled();
  });

  it("answers an admin in the app", async () => {
    expect((await call(handler, body)).status).toBe(200);
  });
});

it("says with an update how many agents use the skill", async () => {
  expect(await answer(update.GET)).toEqual([200, { commit: C, agents: 2 }]);
  expect(agentCount).toHaveBeenCalledWith(expect.anything(), "s1");
});

describe("GitHub's refusals", () => {
  it.each([
    ["checking", "checkSkills", check.POST, {}],
    ["reading an update", "readUpdate", update.GET, undefined],
    ["taking an update", "readShown", update.POST, SHOWN],
  ] as [string, keyof typeof updates, Handler, unknown][])("are passed on by %s, and another failure is not", async (_what, name, handler, body) => {
    updates[name].mockRejectedValueOnce(refused(429, "Try again in 5 minutes."));
    expect(await answer(handler, body)).toEqual([429, { error: "Try again in 5 minutes." }]);
    updates[name].mockRejectedValueOnce(new Error("database"));
    await expect(call(handler, body)).rejects.toThrow("database");
    expect(library.updateSkill).not.toHaveBeenCalled();
  });
});

describe("taking an update", () => {
  it("saves what was shown over the version it was shown against, and writes it in the audit log", async () => {
    await call(update.POST, SHOWN);
    expect(updates.readShown.mock.calls[0].slice(1)).toEqual([SOURCE, { commit: C, files: SHOWN.files }]);
    expect(library.updateSkill).toHaveBeenCalledWith(expect.anything(), "s1", "u1", 3, DRAFT, { ...SOURCE, commit: C });
    expect(logInstanceAudit).toHaveBeenCalledWith(expect.anything(), {
      action: "skill_updated",
      user: "u1",
      actorUsername: "anna",
      target: "a",
      detail: "SKILL.md changed; Taken from x",
    });
  });

  it.each([
    ["a skill written here", { ...SKILL, source: { kind: "manual", address: "", commit: "" } }, SHOWN, 409, "This skill does not follow GitHub"],
    ["a skill that is gone", null, SHOWN, 404, "Skill not found"],
    ["a skill changed since it was shown", { ...SKILL, revision: 4 }, SHOWN, 409, "Somebody else changed this skill. Open it again."],
    ["no version", SKILL, { ...SHOWN, revision: undefined }, 400, "revision is required: the one the skill had when it was read"],
    ["a commit that is none", SKILL, { ...SHOWN, commit: "main" }, 400, "Look at the changes again."],
  ])("refuses %s before it asks GitHub", async (_what, skill, body, status, error) => {
    library.findSkill.mockResolvedValue(skill);
    expect(await answer(update.POST, body)).toEqual([status, { error }]);
    expect(updates.readShown).not.toHaveBeenCalled();
    expect(library.updateSkill).not.toHaveBeenCalled();
  });

  it.each([
    [CHANGED_MEANWHILE, 409, "Somebody else changed this skill. Open it again."],
    [{ ok: false, status: 409, error: "There is already a skill called b" }, 409, "There is already a skill called b"],
    [{ ok: false, status: 400, error: "The library may hold at most 1 MB" }, 400, "No room: at most 1 MB"],
  ])("passes on why it was not saved, and logs nothing", async (written, status, error) => {
    library.updateSkill.mockResolvedValue(written);
    expect(await answer(update.POST, SHOWN)).toEqual([status, { error }]);
    expect(logInstanceAudit).not.toHaveBeenCalled();
  });
});

describe("restoring", () => {
  it("is written in the audit log", async () => {
    await call(restore.POST, { revision: 3 });
    expect(library.restoreSkill).toHaveBeenCalledWith(expect.anything(), "s1", "u1", 3);
    expect(logInstanceAudit.mock.calls[0][1]).toMatchObject({ action: "skill_updated", target: "a", detail: "Previous version restored" });
  });

  it("says why it did not happen, and logs nothing", async () => {
    library.restoreSkill.mockResolvedValueOnce(CHANGED_MEANWHILE);
    expect(await answer(restore.POST, { revision: 3 })).toEqual([409, { error: "Somebody else changed this skill. Open it again." }]);
    expect((await call(restore.POST, {})).status).toBe(400);
    expect(logInstanceAudit).not.toHaveBeenCalled();
  });
});
