import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import type { ISkill, SkillSource } from "@/types";

const { safeFetch, countInWindow, liveWindow } = vi.hoisted(() => ({ safeFetch: vi.fn(), countInWindow: vi.fn(), liveWindow: vi.fn() }));
vi.mock("./rate-limit", () => ({ countInWindow, liveWindow }));
vi.mock("./safe-fetch", async (importOriginal) => ({ ...(await importOriginal<typeof import("./safe-fetch")>()), safeFetch }));

const { sourceFailure } = await import("./skill-repository");
const { checkSkills, parseShown, readShown, readUpdate } = await import("./skill-updates");

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const SITE = "https://github.com/acme/skills";
const API = "https://api.github.com/repos/acme/skills";
const MAIN = `${API}/git/trees/refs%2Fheads%2Fmain?recursive=1`;
const md = (name: string, body = "Do it.") => `---\nname: ${name}\ndescription: About ${name}\n---\n${body}\n`;
const sha = (text: string | Uint8Array) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");
const entry = (path: string, text: string | Uint8Array) => ({ path, mode: "100644", type: "blob", sha: sha(text), size: Buffer.byteLength(text) });

type Answer = { status?: number; body?: unknown; headers?: Record<string, string> };
let answers: Record<string, Answer>;
let asked: string[];
const api = () => asked.filter((url) => url.startsWith("https://api.github.com"));

const branch = (files: Record<string, string | Uint8Array>, { commit = NEW, url = MAIN } = {}) => {
  answers[url] = { body: { sha: commit, truncated: false, tree: Object.entries(files).map(([path, text]) => entry(path, text)) } };
  for (const [path, text] of Object.entries(files)) {
    answers[`https://raw.githubusercontent.com/acme/skills/${commit}/${path}`] = { body: text };
  }
};
const installed = (name: string, source: Partial<SkillSource> = {}, files = [{ path: "SKILL.md", text: md(name) }]): ISkill =>
  ({
    _id: new Types.ObjectId(),
    name,
    description: `About ${name}`,
    revision: 3,
    files,
    source: { kind: "github", address: SITE, ref: "main", path: `skills/${name}`, commit: OLD, ...source },
  }) as unknown as ISkill;
const check = async (...skills: ISkill[]) => {
  const found = await checkSkills("o1", skills);
  return skills.map((skill) => {
    const one = found.find(({ skillId }) => skillId === String(skill._id));
    return one?.problem ?? one?.commit;
  });
};
const failing = (work: Promise<unknown>) => work.then(() => null, (error: unknown) => sourceFailure(error));

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.unstubAllEnvs();
  countInWindow.mockReset().mockResolvedValue({ count: 1, resetAt: new Date(Date.now() + 60_000) });
  liveWindow.mockReset().mockResolvedValue(null);
  asked = [];
  answers = { [API]: { body: { full_name: "acme/skills" } } };
  safeFetch.mockReset().mockImplementation(async (url: string) => {
    asked.push(url);
    const { status = 200, body = { message: "Not Found" }, headers } = answers[url] ?? { status: 404 };
    return new Response(typeof body === "string" || body instanceof Uint8Array ? (body as string) : JSON.stringify(body), { status, headers });
  });
});

describe("checking installed skills", () => {
  it("finds an update at the same commit for a skill added before its scripts were kept, and reads it", async () => {
    const files = { "skills/a/SKILL.md": md("a"), "skills/a/run.py": "print(1)", "skills/a/logo.png": "x" };
    branch(files, { commit: OLD });
    branch(files, { commit: OLD, url: `${API}/git/trees/${OLD}?recursive=1` });
    const skill = installed("a");
    expect(await checkSkills("o1", [skill])).toMatchObject([{ commit: OLD, problem: null }]);
    const update = await readUpdate("o1", skill);
    expect(update.after?.files).toEqual([{ path: "SKILL.md", text: md("a") }, { path: "run.py", text: "print(1)" }]);
    expect(update).toMatchObject({ commit: OLD, problem: null, leftOut: [] });
    const taken = await readShown("o1", skill.source, { commit: OLD, files: update.files });
    expect(await checkSkills("o1", [{ ...skill, files: taken.draft.files } as typeof skill])).toMatchObject([{ commit: null, problem: null }]);
  });

  it("asks once for a repository and branch, however many skills came from it, and sends no token", async () => {
    branch({ "skills/a/SKILL.md": md("a"), "skills/b/SKILL.md": md("b", "New."), "README.md": "x" });
    expect(await check(installed("a"), installed("b", { address: "https://github.com/Acme/Skills" }))).toEqual([null, NEW]);
    expect(api()).toEqual([MAIN]);
    expect(safeFetch.mock.calls.map(([, { headers }]) => Object.keys(headers))).toEqual(Array(2).fill(["Accept"]));
  });

  it("names the version each skill was checked at", async () => {
    branch({ "skills/a/SKILL.md": md("a") });
    expect(await checkSkills("o1", [installed("a")])).toMatchObject([{ revision: 3, commit: null, problem: null, reason: null }]);
  });

  it("tells a skill that follows nothing from one that could not be read", async () => {
    answers[MAIN] = { status: 500 };
    expect((await checkSkills("o1", [installed("a", { ref: undefined }), installed("b")])).map(({ reason }) => reason)).toEqual(["fixed", "failed"]);
  });

  it("shows nothing for another commit, a picture or another skill that changed", async () => {
    branch({ "skills/a/SKILL.md": md("a"), "skills/a/logo.png": "new", "skills/a/deeper/SKILL.md": md("deeper") });
    expect(await check(installed("a"))).toEqual([null]);
  });

  it.each([
    ["a changed file", { "SKILL.md": md("a", "Other.") }],
    ["a new file", { "SKILL.md": md("a"), "more.md": "x" }],
    ["a new script", { "SKILL.md": md("a"), "run.py": "x" }],
    ["a file taken away", { "SKILL.md": md("a") }, [{ path: "SKILL.md", text: md("a") }, { path: "old.md", text: "x" }]],
    ["a renamed file", { "SKILL.md": md("a"), "new.md": "x" }, [{ path: "SKILL.md", text: md("a") }, { path: "old.md", text: "x" }]],
  ])("sees %s", async (_what, files, stored?: { path: string; text: string }[]) => {
    branch(Object.fromEntries(Object.entries(files).map(([path, text]) => [`skills/a/${path}`, text])));
    expect(await check(installed("a", {}, stored))).toEqual([NEW]);
  });

  it.each([
    ["a file that is not text", { tool: new Uint8Array([0xff, 0xfe]) }, "tool is not a text file"],
    ["a command run as it loads", { "SKILL.md": `${md("a")}!\`date\`` }, "SKILL.md runs a command as it loads, on line 6"],
    ["a file too large", { "big.md": "x".repeat(257 * 1024) }, "big.md is too large: at most 256 KB"],
  ])("says why a version cannot be taken, and calls it no update: %s", async (_what, files, why) => {
    branch(Object.fromEntries(Object.entries({ "SKILL.md": md("a"), ...files }).map(([path, text]) => [`skills/a/${path}`, text])));
    branch({ "skills/b/SKILL.md": md("b", "New.") }, { url: MAIN.replace("main", "other"), commit: OLD });
    const [refused, newer] = await checkSkills("o1", [installed("a"), installed("b", { ref: "other" })]);
    expect(refused).toMatchObject({ commit: null, problem: `Cannot be updated. ${why}.`, reason: "refused" });
    expect(newer).toMatchObject({ commit: OLD, problem: null, reason: null });
  });

  it("reads only the files it has not, and calls one GitHub does not give no obstacle", async () => {
    branch({ "skills/a/SKILL.md": md("a"), "skills/a/new.md": "x" });
    answers[`https://raw.githubusercontent.com/acme/skills/${NEW}/skills/a/new.md`] = { status: 503 };
    expect(await check(installed("a"))).toEqual([NEW]);
    expect(asked.filter((url) => url.startsWith("https://raw."))).toEqual([`https://raw.githubusercontent.com/acme/skills/${NEW}/skills/a/new.md`]);
  });

  it("finds a skill at the root of a repository, and text beyond ASCII unchanged", async () => {
    const text = "\uFEFF" + md("a", "Zażółć \u{1F469}\u200D\u{1F4BB}\r\n");
    branch({ "SKILL.md": text });
    expect(await check(installed("a", { path: undefined }, [{ path: "SKILL.md", text }]))).toEqual([null]);
  });

  it("follows a tag", async () => {
    branch({ "skills/a/SKILL.md": md("a", "New.") }, { url: `${API}/git/trees/refs%2Ftags%2Fv1?recursive=1` });
    expect(await check(installed("a", { ref: "v1" }))).toEqual([NEW]);
  });

  it("says in one line why a skill was not checked, and still checks the others", async () => {
    branch({ "skills/a/SKILL.md": md("a", "New.") });
    answers["https://api.github.com/repos/acme/broken/git/trees/refs%2Fheads%2Fmain?recursive=1"] = { status: 500 };
    const skills = [
      installed("a"),
      installed("moved"),
      installed("b", { ref: "gone" }),
      installed("c", { address: "https://github.com/acme/private" }),
      installed("d", { address: "https://github.com/acme/broken" }),
      installed("e", { ref: undefined }),
      installed("f", { address: "https://evil.example/acme/skills" }),
      installed("g", { address: `${SITE}/tree/main` }),
      installed("h", { path: "a/../b" }),
      installed("i", { ref: "a/../b" }),
    ];
    expect(await check(...skills)).toEqual([
      NEW,
      "Its folder was moved or deleted.",
      "gone is no longer there.",
      "Repository deleted or private.",
      "GitHub could not be read. Try again.",
      "Added at one commit, so it has no updates.",
      ...Array(4).fill("Its address cannot be read."),
    ]);
    expect(asked.every((url) => /^https:\/\/(?:api\.github\.com\/repos|raw\.githubusercontent\.com)\/acme\//.test(url))).toBe(true);
  });

  it("reads a repository too large to list folder by folder", async () => {
    const T = "e".repeat(40);
    answers[MAIN] = { body: { sha: NEW, truncated: true, tree: [] } };
    answers[`${API}/git/matching-refs/heads/main`] = { body: [{ ref: "refs/heads/main", object: { type: "commit", sha: NEW } }] };
    answers[`${API}/contents/skills/a?ref=${NEW}`] = { body: { type: "dir", sha: T } };
    answers[`${API}/git/trees/${T}?recursive=1`] = { body: { sha: T, tree: [entry("SKILL.md", md("a", "New."))] } };
    expect(await check(installed("a"), installed("moved"))).toEqual([NEW, "Its folder was moved or deleted."]);
  });

  it("does not take a branch that only starts like the one it came from", async () => {
    answers[`${API}/git/trees/refs%2Fheads%2Fteam%2Fa?recursive=1`] = { body: { truncated: true, tree: [] } };
    answers[`${API}/git/matching-refs/heads/team`] = { body: [{ ref: "refs/heads/team", object: { type: "commit", sha: NEW } }] };
    answers[`${API}/git/matching-refs/tags/team`] = { body: [] };
    expect(await check(installed("a", { ref: "team/a" }))).toEqual(["team/a is no longer there."]);
  });

  it("stops asking at GitHub's limit, and says so on each skill that was left", async () => {
    const limited = { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600) } };
    const many = Array.from({ length: 12 }, (_, at) => installed(`s${at}`, { address: `https://github.com/acme/r${at}` }));
    for (let at = 0; at < 12; at++) answers[`https://api.github.com/repos/acme/r${at}/git/trees/refs%2Fheads%2Fmain?recursive=1`] = limited;
    const said = await check(...many);
    expect(said).toEqual(Array(12).fill("Not checked, try in 10 min."));
    expect(asked).toHaveLength(1);
  });

  it("goes on after a failure that is not the limit", async () => {
    branch({ "skills/a/SKILL.md": md("a", "New.") });
    const broken = Array.from({ length: 8 }, (_, at) => installed(`s${at}`, { address: `https://github.com/acme/r${at}` }));
    for (let at = 0; at < 8; at++) answers[`https://api.github.com/repos/acme/r${at}/git/trees/refs%2Fheads%2Fmain?recursive=1`] = { status: 500 };
    expect((await check(...broken, installed("a"))).at(-1)).toBe(NEW);
  });

  it("counts against the organisation like looking, and is refused whole once that is spent", async () => {
    vi.stubEnv("ORGANISATION_DOMAIN", "board-planner.example");
    branch({ "skills/a/SKILL.md": md("a") });
    await check(installed("a"));
    expect(countInWindow.mock.calls.map(([key]) => key)).toEqual(["skills-github:o1"]);
    liveWindow.mockResolvedValue({ count: 10, resetAt: new Date(Date.now() + 60_000) });
    expect(await failing(checkSkills("o1", [installed("a")]))).toEqual({ status: 429, error: "Too many look-ups. Try again in 1 minute." });
    expect(asked).toHaveLength(1);
  });
});

describe("a library of more repositories than the hour has room for", () => {
  const tree = (repo: string, ref = "main") => `https://api.github.com/repos/acme/${repo}/git/trees/refs%2Fheads%2F${ref}?recursive=1`;
  let spent: number;
  const resetAt = new Date(Date.now() + 40 * 60_000 - 1000);
  const reached = (said: (string | null | undefined)[]) => said.filter((one) => one !== "Not checked, try in 40 min.").length;
  const library = (size: number) => {
    const skills = Array.from({ length: size }, (_, at) => installed(`s${at}`, { address: `https://github.com/acme/r${at}` }));
    skills.forEach(({ name }, at) => {
      answers[tree(`r${at}`)] = { body: { sha: NEW, tree: [entry(`skills/${name}/SKILL.md`, md(name, "New."))] } };
      answers[`https://raw.githubusercontent.com/acme/r${at}/${NEW}/skills/${name}/SKILL.md`] = { body: md(name, "New.") };
    });
    return skills;
  };
  beforeEach(() => {
    spent = 0;
    countInWindow.mockImplementation(async () => ({ count: ++spent, resetAt }));
    liveWindow.mockImplementation(async () => (spent ? { count: spent, resetAt } : null));
  });

  it.each([
    ["shared", "board-planner.example", 10],
    ["its own", "", 40],
  ])("leaves room on a server that is %s to read and take what a check found", async (_what, domain, part) => {
    vi.stubEnv("ORGANISATION_DOMAIN", domain);
    const skills = library(45);
    expect(reached(await check(...skills))).toBe(part);
    expect([api().length, spent]).toEqual([part, part]);
    const update = await readUpdate("o1", skills[0]);
    answers[`https://api.github.com/repos/acme/r0/git/trees/${NEW}?recursive=1`] = answers[tree("r0")];
    expect((await readShown("o1", skills[0].source, update)).source.commit).toBe(NEW);
  });

  it("gets through it, each check beginning with what the last did not reach", async () => {
    vi.stubEnv("ORGANISATION_DOMAIN", "board-planner.example");
    const skills = library(25);
    const rounds: number[][] = [];
    for (let round = 0; round < 3; round++) {
      spent = 0;
      asked = [];
      await check(...skills);
      rounds.push(api().map((url) => Number(/acme\/r(\d+)/.exec(url)?.[1])).sort((a, b) => a - b));
    }
    const from = (start: number, end: number) => Array.from({ length: end - start }, (_, at) => start + at);
    expect(rounds).toEqual([from(0, 10), from(10, 20), [...from(0, 5), ...from(20, 25)]]);
  });

  it("leaves that room when two people check at the same moment", async () => {
    vi.stubEnv("ORGANISATION_DOMAIN", "board-planner.example");
    const skills = library(25);
    await Promise.all([check(...skills), check(...skills)]);
    expect(api()).toHaveLength(10);
  });

  it("lets the first have the several requests it needs", async () => {
    vi.stubEnv("ORGANISATION_DOMAIN", "board-planner.example");
    const gone = installed("gone", { ref: "gone" });
    expect((await check(gone, ...library(20)))[0]).toBe("gone is no longer there.");
  });

  it("asks GitHub nothing for a repository it has read, whatever is left", async () => {
    vi.stubEnv("ORGANISATION_DOMAIN", "board-planner.example");
    const skills = library(12);
    expect((await check(...skills, installed("other", { address: "https://github.com/acme/r0" }))).at(-1)).toBe("Its folder was moved or deleted.");
  });
});

it("sorts a repository into skills once, however many came from it", async () => {
  const names = Array.from({ length: 30 }, (_, at) => `s${at}`);
  branch(Object.fromEntries(names.map((name) => [`skills/${name}/SKILL.md`, md(name)])));
  let reads = 0;
  const parsed = answers[MAIN].body as { tree: { path: string }[] };
  for (const one of parsed.tree) {
    const { path } = one;
    Object.defineProperty(one, "path", { enumerable: true, get: () => (reads++, path) });
  }
  const parse = vi.spyOn(JSON, "parse").mockReturnValueOnce(parsed);
  expect(await check(...names.map((name) => installed(name)))).toEqual(Array(30).fill(null));
  expect(reads).toBeLessThan(30 * 20);
  parse.mockRestore();
});

describe("reading an update", () => {
  it("gives both texts, and the commit and hashes they are accepted by, for one request", async () => {
    const text = md("a", "New.");
    branch({ "skills/a/SKILL.md": text, "skills/a/more.md": "x" });
    expect(await readUpdate("o1", installed("a"))).toEqual({
      revision: 3,
      commit: NEW,
      files: [{ path: "SKILL.md", sha: sha(text) }, { path: "more.md", sha: sha("x") }],
      before: { name: "a", description: "About a", files: [{ path: "SKILL.md", text: md("a") }] },
      after: { name: "a", description: "About a", files: [{ path: "SKILL.md", text }, { path: "more.md", text: "x" }] },
      problem: null,
      leftOut: [],
      leftOutMore: 0,
    });
    expect(api()).toHaveLength(1);
  });

  it.each([
    ["hidden characters", { "SKILL.md": md("a", "a\u200Bb") }, "SKILL.md has hidden characters on line 5"],
    ["no description", { "SKILL.md": "Just text." }, "No description"],
    ["a file too large", { "SKILL.md": md("a"), "big.md": "x".repeat(257 * 1024) }, "big.md is too large: at most 256 KB"],
  ])("has the rules of adding: %s", async (_what, files, problem) => {
    branch(Object.fromEntries(Object.entries(files).map(([path, text]) => [`skills/a/${path}`, text])));
    expect(await readUpdate("o1", installed("a"))).toMatchObject({ after: null, problem });
  });

  describe("the files that are left out", () => {
    const before = `${API}/git/trees/${OLD}?recursive=1`;
    const image = { leftOut: [{ path: "logo.png", reason: "Type not supported" }], leftOutMore: 0 };
    beforeEach(() => branch({ "skills/a/SKILL.md": md("a", "New."), "skills/a/logo.png": "x" }));

    it.each([
      ["another", { "skills/a/SKILL.md": md("a") }, image],
      ["the same", { "skills/a/SKILL.md": md("a"), "skills/a/logo.png": "old" }, { leftOut: [], leftOutMore: 0 }],
    ])("are named when the version stored here had %s list", async (_what, files, named) => {
      branch(files, { commit: OLD, url: before });
      expect(await readUpdate("o1", installed("a"))).toMatchObject(named);
      expect(api()).toEqual([MAIN, before]);
    });

    it.each([404, 500, 429])("are named when that version cannot be read: %s", async (status) => {
      answers[before] = { status };
      expect(await readUpdate("o1", installed("a"))).toMatchObject({ ...image, problem: null });
    });
  });

  it("calls a file GitHub did not give a failure to try again, and not the skill's problem", async () => {
    branch({ "skills/a/SKILL.md": md("a", "New.") });
    answers[`https://raw.githubusercontent.com/acme/skills/${NEW}/skills/a/SKILL.md`] = { status: 404 };
    expect(await failing(readUpdate("o1", installed("a")))).toEqual({ status: 502, error: "Could not be read" });
  });
});

describe("taking an update", () => {
  const at = (commit: string) => `${API}/git/trees/${commit}?recursive=1`;
  const text = md("a", "New.");
  const shown = { commit: NEW, files: [{ path: "SKILL.md", sha: sha(text) }] };
  const { source } = installed("a");

  it("reads the commit that was shown, though the branch has moved", async () => {
    branch({ "skills/a/SKILL.md": md("a", "Newest.") }, { commit: "c".repeat(40) });
    branch({ "skills/a/SKILL.md": text }, { url: at(NEW) });
    expect(await readShown("o1", source, shown)).toEqual({
      draft: { name: "a", description: "About a", files: [{ path: "SKILL.md", text }] },
      source: { ...source, commit: NEW },
    });
    expect(api()).toEqual([at(NEW)]);
  });

  it.each([
    ["another hash", [{ path: "SKILL.md", sha: sha("x") }]],
    ["a file less", []],
    ["a file more", [...shown.files, { path: "more.md", sha: sha("x") }]],
    ["another name", [{ path: "OTHER.md", sha: sha(text) }]],
  ])("refuses %s than was shown", async (_what, files) => {
    branch({ "skills/a/SKILL.md": text }, { url: at(NEW) });
    expect(await failing(readShown("o1", source, { commit: NEW, files }))).toEqual({ status: 409, error: "Look at the changes again." });
  });

  it("goes on after looking is refused, as adding does", async () => {
    vi.stubEnv("ORGANISATION_DOMAIN", "board-planner.example");
    branch({ "skills/a/SKILL.md": text }, { url: at(NEW) });
    liveWindow.mockResolvedValue({ count: 29, resetAt: new Date() });
    expect((await readShown("o1", source, shown)).source.commit).toBe(NEW);
    liveWindow.mockResolvedValue({ count: 30, resetAt: new Date() });
    expect((await failing(readShown("o1", source, shown)))?.status).toBe(429);
  });

  it.each([null, {}, { ...shown, commit: "main" }, { ...shown, files: "x" }, { ...shown, files: [null] }, { ...shown, files: [{ path: "a/../b", sha: NEW }] }, { ...shown, files: [{ path: "a", sha: "x" }] }])(
    "takes no other form: %j",
    (raw) => {
      expect(() => parseShown(raw)).toThrow("Look at the changes again.");
    }
  );
});
