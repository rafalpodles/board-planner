import { beforeEach, describe, expect, it, vi } from "vitest";

const ALREADY_THERE = vi.hoisted(() => "Already in the library");
const { getAuthUser, logInstanceAudit, source, library } = vi.hoisted(() => ({
  getAuthUser: vi.fn(),
  logInstanceAudit: vi.fn(),
  source: { lookForSkills: vi.fn(), readSourceFile: vi.fn(), skillsAt: vi.fn() },
  library: { libraryUse: vi.fn(), createSkill: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getAuthUser, RateLimitError: class extends Error {} }));
vi.mock("@/lib/instanceAudit", () => ({ logInstanceAudit }));
vi.mock("@/lib/skills", () => ({ ...library, ALREADY_THERE }));
vi.mock("@/lib/skill-repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/skill-repository")>()),
  ...source,
}));

const { SkillSourceRefused } = await import("@/lib/skill-repository");
const { GitHubRefused } = await import("@/lib/github");
const look = await import("./route");
const file = await import("./file/route");
const add = await import("./add/route");

const C = "c".repeat(40);
const ADDRESS = "https://github.com/acme/skills";
const PLACE = { address: ADDRESS, ref: "main", folder: "", commit: C };
const ADMIN = { _id: "u1", username: "anna", role: "admin" };
const draft = (name: string) => ({ name, description: "d", files: [{ path: "SKILL.md", text: "x" }] });

const post = (handler: typeof look.POST, body: unknown) =>
  handler(new Request("http://localhost/api", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({}) });
const open = (query: Record<string, string>) =>
  file.GET(new Request(`http://localhost/api?${new URLSearchParams(query)}`), { params: Promise.resolve({}) });
const FILE = { address: ADDRESS, commit: C, path: "a/SKILL.md", sha: C };

beforeEach(() => {
  vi.clearAllMocks();
  getAuthUser.mockResolvedValue(ADMIN);
  source.lookForSkills.mockResolvedValue({ ...PLACE, skills: [{ name: "a", problem: null }, { name: "b", problem: null }] });
  source.readSourceFile.mockResolvedValue("text");
  source.skillsAt.mockResolvedValue(async (path: string) => draft(path));
  library.libraryUse.mockResolvedValue({ names: new Set(["b"]), skills: 1, bytes: 7 });
  library.createSkill.mockImplementation(async (_db, _user, { name }) => ({ ok: true, skill: { name }, changes: ["1 file, 1 B", "Taken from x"] }));
});

describe.each([
  ["looking", () => post(look.POST, { address: ADDRESS })],
  ["reading a file", () => open(FILE)],
  ["adding", () => post(add.POST, { ...PLACE, paths: ["a"] })],
])("%s", (_what, call) => {
  it.each([
    ["nobody", null, 401],
    ["a member", { ...ADMIN, role: "member" }, 403],
    ["an admin's token or connection", { ...ADMIN, viaMachineCredential: true }, 403],
  ])("is refused to %s, and asks GitHub nothing", async (_who, user, status) => {
    getAuthUser.mockResolvedValue(user);
    expect((await call()).status).toBe(status);
    for (const fn of [...Object.values(source), ...Object.values(library)]) expect(fn).not.toHaveBeenCalled();
  });

  it("answers an admin in the app", async () => {
    expect((await call()).status).toBe(200);
  });
});

it("reads no more than 64 KB of a request, which names places and no text", async () => {
  const padded = { ...PLACE, paths: ["a"], pad: "x".repeat(64 * 1024) };
  for (const handler of [look.POST, add.POST]) expect((await post(handler, padded)).status).toBe(413);
  for (const fn of Object.values(source)) expect(fn).not.toHaveBeenCalled();
});

describe("looking for skills", () => {
  it("marks a name the library has, and says what the library holds", async () => {
    const found = await (await post(look.POST, { address: ADDRESS })).json();
    expect(found).toMatchObject({ commit: C, library: { skills: 1, bytes: 7 } });
    expect(found.skills.map((skill: { problem: string | null }) => skill.problem)).toEqual([null, "Already in the library"]);
  });

  it.each([
    [new SkillSourceRefused(400, "Not there."), 400, "Not there."],
    [new GitHubRefused(500), 502, "GitHub could not be read. Try again."],
  ])("answers a refusal in its own words: %s", async (error, status, words) => {
    source.lookForSkills.mockRejectedValue(error);
    const response = await post(look.POST, { address: ADDRESS });
    expect([response.status, await response.json()]).toEqual([status, { error: words }]);
  });
});

describe("reading a file", () => {
  it("asks for that file at that commit", async () => {
    expect(await (await open(FILE)).json()).toEqual({ text: "text" });
    expect(source.readSourceFile).toHaveBeenCalledWith(expect.objectContaining({ owner: "acme", repo: "skills" }), C, "a/SKILL.md", C);
  });

  it.each([{ path: "a/../b" }, { path: "" }, { sha: "main" }, { commit: "main" }, { address: "https://evil.example/a/b" }])(
    "refuses %j",
    async (over) => {
      expect((await open({ ...FILE, ...over })).status).toBe(400);
      expect(source.readSourceFile).not.toHaveBeenCalled();
    }
  );
});

describe("adding the chosen skills", () => {
  const results = async (paths: unknown) => (await (await post(add.POST, { ...PLACE, paths })).json()).results;

  it("keeps where each came from, its own folder and the commit, and tells the audit log", async () => {
    expect(await results(["a", "x/b", "a"])).toEqual([
      { path: "a", added: true },
      { path: "x/b", added: false, error: expect.stringContaining("lower-case") },
    ]);
    source.skillsAt.mockResolvedValue(async () => draft("b"));
    await results(["x/b"]);
    expect(library.createSkill.mock.calls.map(([, , , from]) => from)).toEqual([
      { kind: "github", address: ADDRESS, ref: "main", path: "a", commit: C },
      { kind: "github", address: ADDRESS, ref: "main", path: "x/b", commit: C },
    ]);
    expect(logInstanceAudit.mock.calls.map(([, row]) => [row.action, row.target, row.detail])).toEqual([
      ["skill_created", "a", "1 file, 1 B; Taken from x"],
      ["skill_created", "b", "1 file, 1 B; Taken from x"],
    ]);
  });

  it("goes on past one the library refuses", async () => {
    library.createSkill
      .mockResolvedValueOnce({ ok: false, status: 409, error: "There is already a skill called a" })
      .mockResolvedValueOnce({ ok: false, status: 400, error: "The library may hold at most 30 skills" });
    expect(await results(["a", "b", "c"])).toEqual([
      { path: "a", added: false, error: "Already in the library" },
      { path: "b", added: false, error: "No room: at most 30 skills" },
      { path: "c", added: true },
    ]);
  });

  it.each([
    ["a refusal", new GitHubRefused(500)],
    ["a connection cut in the middle of a file", new TypeError("terminated")],
  ])("stops at %s and answers with what was added before it", async (_what, failure) => {
    source.skillsAt.mockResolvedValue(async (path: string) => {
      if (path === "b") throw failure;
      return draft(path);
    });
    expect(await results(["a", "b", "c"])).toEqual([
      { path: "a", added: true },
      { path: "b", added: false, error: "GitHub could not be read. Try again." },
    ]);
  });

  it.each([[[]], ["a"], [[3]], [Array.from({ length: 31 }, (_, i) => `s${i}`)]])("refuses to add %j", async (paths) => {
    expect((await post(add.POST, { ...PLACE, paths })).status).toBe(400);
    expect(source.skillsAt).not.toHaveBeenCalled();
  });
});
