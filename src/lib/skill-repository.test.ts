import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { safeFetch, countInWindow, liveWindow } = vi.hoisted(() => ({ safeFetch: vi.fn(), countInWindow: vi.fn(), liveWindow: vi.fn() }));
vi.mock("./rate-limit", () => ({ countInWindow, liveWindow }));
vi.mock("./safe-fetch", async (importOriginal) => ({ ...(await importOriginal<typeof import("./safe-fetch")>()), safeFetch }));

const { lookForSkills, readPlace, readSourceFile, skillFolders, skillsAt, sourceFailure } = await import("./skill-repository");
const { GitHubRateLimited } = await import("./github");
const { SKILL_FILE_MAX_BYTES } = await import("./skill-rules");

const look = (address: unknown, limitMs?: number) => lookForSkills("o1", address, limitMs);
const C = "c".repeat(40);
const SITE = "https://github.com/acme/skills";
const API = "https://api.github.com/repos/acme/skills";
const RAW = `https://raw.githubusercontent.com/acme/skills/${C}`;
const sha = (text: string | Uint8Array) => {
  const bytes = Buffer.from(text as string);
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
};
const md = (name: string, description = "Does it") => `---\nname: ${name}\ndescription: ${description}\n---\n\nDo ${name}.\n`;

type Answer = { status?: number; body?: unknown; headers?: Record<string, string> };
let answers: Record<string, Answer>;
let asked: string[];
const blob = (path: string, text: string | Uint8Array, mode = "100644") => ({
  path,
  mode,
  type: "blob",
  sha: sha(text),
  size: Buffer.from(text as string).byteLength,
});

function repository(files: Record<string, string | Uint8Array>, more: unknown[] = []) {
  answers[`${API}/git/trees/${C}?recursive=1`] = {
    body: { truncated: false, tree: [...Object.entries(files).map(([path, text]) => blob(path, text)), ...more] },
  };
  for (const [path, text] of Object.entries(files)) answers[`${RAW}/${path}`] = { body: text };
}

const refs = (kind: string, first: string, names: Record<string, string>, type = "commit") => {
  answers[`${API}/git/matching-refs/${kind}/${first}`] = {
    body: Object.entries(names).map(([name, at]) => ({ ref: `refs/${kind}/${name}`, object: { sha: at, type } })),
  };
};

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  asked = [];
  answers = { [API]: { body: { full_name: "acme/skills", private: false, visibility: "public", default_branch: "main" } } };
  refs("heads", "main", { main: C, "main-2": "d".repeat(40) });
  vi.unstubAllEnvs();
  countInWindow.mockReset();
  liveWindow.mockReset();
  safeFetch.mockReset().mockImplementation(async (url: string) => {
    asked.push(url);
    const { status = 200, body = { message: "Not Found" }, headers } = answers[url] ?? { status: 404 };
    return new Response(typeof body === "string" || body instanceof Uint8Array ? (body as string) : JSON.stringify(body), { status, headers });
  });
});

const refusal = async (address: string) => {
  const error = await look(address).then(
    () => null,
    (thrown: unknown) => thrown
  );
  return sourceFailure(error);
};
const shown = ({ skills }: Awaited<ReturnType<typeof look>>) => skills.map(({ path, name, problem }) => [path, name, problem]);

describe("looking for skills", () => {
  it("finds every folder with a SKILL.md, wherever it lies, in three requests to the API", async () => {
    repository({
      "README.md": "x",
      "skills/review/SKILL.md": md("review"),
      "skills/review/references/format.md": "One line.",
      ".claude/skills/notes/SKILL.md": md("release-notes"),
    });
    const seen = await look(SITE);
    expect(seen).toMatchObject({ address: SITE, ref: "main", folder: "", commit: C });
    expect(shown(seen)).toEqual([
      ["skills/review", "review", null],
      [".claude/skills/notes", "release-notes", null],
    ]);
    expect(seen.skills[0].files.map(({ path, bytes }) => [path, bytes])).toEqual([["SKILL.md", md("review").length], ["references/format.md", 9]]);
    expect(asked.filter((url) => url.startsWith(API))).toHaveLength(3);
  });

  it("sends no token", async () => {
    repository({ "a/SKILL.md": md("a") });
    await look(SITE);
    for (const [, init] of safeFetch.mock.calls) expect(Object.keys(init.headers)).toEqual(["Accept"]);
  });

  it("reads the folder of an address alone, and on a branch with a slash in its name", async () => {
    refs("heads", "team", { "team/v": "d".repeat(40), "team/v2": C, "team/v2-old": "d".repeat(40) });
    const T = "e".repeat(40);
    answers[`${API}/contents/skills/review?ref=${C}`] = { body: { type: "dir", sha: T } };
    answers[`${API}/git/trees/${T}?recursive=1`] = { body: { truncated: false, tree: [blob("SKILL.md", md("review"))] } };
    answers[`${RAW}/skills/review/SKILL.md`] = { body: md("review") };
    const seen = await look(`${SITE}/tree/team/v2/skills/review`);
    expect(seen).toMatchObject({ ref: "team/v2", folder: "skills/review", commit: C });
    expect(shown(seen)).toEqual([["skills/review", "review", null]]);
    expect(asked.filter((url) => url.startsWith(API))).toHaveLength(4);
  });

  it("follows a tag to its commit", async () => {
    refs("heads", "v1", {});
    refs("tags", "v1", { v1: "a".repeat(40) }, "tag");
    answers[`${API}/git/tags/${"a".repeat(40)}`] = { body: { object: { type: "commit", sha: C } } };
    repository({ "a/SKILL.md": md("a") });
    expect(await look(`${SITE}/tree/v1`)).toMatchObject({ ref: "v1", commit: C });
  });

  it.each([
    ["behind", true],
    ["identical", true],
    ["diverged", false],
    ["ahead", false],
  ])("takes a commit only from the repository's own branch: %s", async (status, taken) => {
    answers[`${API}/commits/${C}?per_page=1`] = { body: { sha: C } };
    answers[`${API}/compare/main...${C}?per_page=1`] = { body: { status } };
    repository({ "a/SKILL.md": md("a") });
    const address = `${SITE}/tree/${C}`;
    if (taken) expect(await look(address)).toMatchObject({ commit: C });
    else expect(await refusal(address)).toEqual({ status: 400, error: "That commit is not on main. Paste the address of a branch." });
  });

  it("does not take a pull request's branch for one of the repository's own", async () => {
    expect(await refusal(`${SITE}/tree/pull/7/head`)).toEqual({ status: 400, error: "There is no such branch or tag there." });
    expect(asked.some((url) => url.includes("/commits/"))).toBe(false);
  });

  it.each([
    ["none", { status: 404 }],
    ["a private one", { body: { full_name: "acme/skills", private: true, default_branch: "main" } }],
    ["an internal one", { body: { full_name: "acme/skills", private: false, visibility: "internal", default_branch: "main" } }],
    ["one that does not say", { body: { full_name: "acme/skills", default_branch: "main" } }],
  ])("refuses a repository that is not public before reading anything in it: %s", async (_what, answer) => {
    answers[API] = answer as Answer;
    expect((await refusal(SITE))?.error).toMatch(/^There is no public repository there/);
    expect(asked).toEqual([API]);
  });

  it("asks nothing for an address on another host", async () => {
    expect((await refusal("https://evil.example/acme/skills"))?.status).toBe(400);
    expect(asked).toEqual([]);
  });

  it("names a repository that was renamed by its new name", async () => {
    answers[API] = { body: { full_name: "acme/renamed", private: false, default_branch: "main" } };
    answers["https://api.github.com/repos/acme/renamed/git/matching-refs/heads/main"] = { body: [] };
    expect((await look(SITE)).address).toBe("https://github.com/acme/renamed");
  });

  it.each([
    ["a tag on something that is no commit", "v1", () => {
      refs("tags", "v1", { v1: "a".repeat(40) }, "tag");
      answers[`${API}/git/tags/${"a".repeat(40)}`] = { body: { object: { type: "tree", sha: C } } };
    }],
    ["a branch whose commit is no hash", "v1", () => refs("heads", "v1", { v1: "../../x" })],
    ["a short commit answered with another", "abcdef1", () => {
      answers[`${API}/commits/abcdef1?per_page=1`] = { body: { sha: C } };
      answers[`${API}/compare/main...${C}?per_page=1`] = { body: { status: "behind" } };
    }],
  ])("finds no branch or tag in %s", async (_what, name, given) => {
    given();
    repository({ "a/SKILL.md": md("a") });
    expect((await refusal(`${SITE}/tree/${name}`))?.error).toBe("There is no such branch or tag there.");
  });

  it("lists the first 80 files of a skill that has more, and counts the others", async () => {
    repository({ "a/SKILL.md": md("a"), ...Object.fromEntries(Array.from({ length: 84 }, (_, i) => [`a/${i}.md`, "x"])) });
    const [skill] = (await look(SITE)).skills;
    expect([skill.files.length, skill.filesMore, skill.bytes]).toEqual([80, 5, md("a").length + 84]);
  });

  it("still shows the others when GitHub will not give one of them", async () => {
    repository({ "a/SKILL.md": md("a"), "b/SKILL.md": md("b") });
    answers[`${RAW}/a/SKILL.md`] = { status: 404 };
    expect(shown(await look(SITE))).toEqual([["a", "a", "Could not be read"], ["b", "b", null]]);
  });

  it("finds nothing in an empty repository", async () => {
    answers[`${API}/git/matching-refs/heads/main`] = { status: 409 };
    expect((await look(SITE)).skills).toEqual([]);
  });

  it("refuses a tree GitHub cut short, a folder that is not there and more than 100 skills", async () => {
    answers[`${API}/git/trees/${C}?recursive=1`] = { body: { truncated: true, tree: [] } };
    expect((await refusal(SITE))?.error).toBe("That is too large to read whole. Paste the address of one folder.");
    expect((await refusal(`${SITE}/tree/main/nope`))?.error).toBe("There is no such folder there.");
    repository(Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`s${i}/SKILL.md`, md(`s${i}`)])));
    expect((await refusal(SITE))?.error).toBe("There are 101 skills there, more than 100. Paste the address of one folder.");
    expect(asked.filter((url) => url.startsWith(RAW))).toEqual([]);
  });

  it("reads a tree of several megabytes, and asks for a folder past the bound", async () => {
    const padding = (megabytes: number) => [{ path: "x".repeat(megabytes * 1024 * 1024), mode: "100644", type: "blob", sha: C, size: 1 }];
    repository({ "a/SKILL.md": md("a") }, padding(5));
    expect(shown(await look(SITE))).toEqual([["a", "a", null]]);
    repository({ "a/SKILL.md": md("a") }, padding(16));
    expect((await refusal(SITE))?.error).toBe("That is too large to read whole. Paste the address of one folder.");
  });

  it("says why one cannot be added, and still shows the others", async () => {
    repository({
      "big/SKILL.md": "x".repeat(SKILL_FILE_MAX_BYTES + 1),
      "many/SKILL.md": md("many"),
      ...Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`many/${i}.md`, "x"])),
      "odd/SKILL.md": md("Odd Name"),
      "bare/SKILL.md": "No header.",
      "turned/SKILL.md": md("turned", "a \u202Eb"),
      "binary/SKILL.md": new Uint8Array([0xff, 0xfe]),
      "escaped/SKILL.md": md("escaped", '"a \\uDB40\\uDC41b"'),
      "runs/SKILL.md": `${md("runs")}!\`date\`\n`,
      "hooked/SKILL.md": "---\nname: hooked\nhooks: {}\n---\n",
      "long/SKILL.md": md("long", "x".repeat(1025)),
      "heavy/SKILL.md": md("heavy"),
      ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((i) => [`heavy/${i}.md`, "x".repeat(SKILL_FILE_MAX_BYTES)])),
    });
    expect(shown(await look(SITE))).toEqual([
      ["big", "big", "SKILL.md is too large: at most 256 KB"],
      ["many", "many", "A skill may hold at most 80 files"],
      ["odd", "Odd Name", "Name not allowed"],
      ["bare", "bare", "No description"],
      ["turned", "turned", "SKILL.md has hidden characters on line 3"],
      ["binary", "binary", "SKILL.md is not a text file"],
      ["escaped", "escaped", "The description has hidden characters"],
      ["runs", "runs", "SKILL.md runs a command as it loads, on line 7"],
      ["hooked", "hooked", "SKILL.md sets up hooks on line 3"],
      ["long", "long", "The description may have at most 1024 characters"],
      ["heavy", "heavy", "Too large: at most 2 MB"],
    ]);
    expect(asked).not.toContain(`${RAW}/big/SKILL.md`);
  });
});

describe("the files of a skill", () => {
  const at = (path: string, mode = "100644", type = "blob") => ({ path, mode, type, sha: C, size: 1 });

  it("keeps every file that may be text, and leaves out the others, each with its reason, scripts first", () => {
    const [skill] = skillFolders([
      at("a/SKILL.md"),
      at("a/LICENSE"),
      at("a/notes.txt", "100755"),
      at("a/scripts/run.py"),
      at("a/run", "100755"),
      at("a/logo.png"),
      at("a/schemas/part.xsd"),
      at("a/Makefile"),
      at("a/fonts/Mono.TTF"),
      at("a/CLAUDE.md"),
      at("a/agents/openai.yaml"),
      at("a/.env"),
      at("a/link.md", "120000"),
      at("a/lib", "160000", "commit"),
      at("a/my notes.md"),
      at("b.md"),
    ]);
    expect(skill.files.map((file) => [file.path, file.isScript])).toEqual([
      ["SKILL.md", false],
      ["notes.txt", true],
      ["scripts/run.py", true],
      ["run", true],
      ["Makefile", true],
      ["LICENSE", false],
      ["schemas/part.xsd", false],
    ]);
    expect(skill.leftOut.map(({ path, reason }) => [path, reason])).toEqual([
      ["logo.png", "Type not supported"],
      ["fonts/Mono.TTF", "Type not supported"],
      ["CLAUDE.md", "Name not allowed"],
      ["agents/openai.yaml", "Name not allowed"],
      [".env", "Name not allowed"],
      ["link.md", "Link"],
      ["lib", "Submodule"],
      ["my notes.md", "Name not allowed"],
    ]);
  });

  it("gives each file to the nearest skill above it", () => {
    const skills = skillFolders([at("SKILL.md"), at("x/a.md"), at("x/y/SKILL.md"), at("x/y/z/b.md")]);
    expect(skills.map(({ path, files }) => [path, files.map((file) => file.path)])).toEqual([
      ["", ["SKILL.md", "x/a.md"]],
      ["x/y", ["SKILL.md", "z/b.md"]],
    ]);
  });

  it("does not take a folder nobody could ask for by its path", () => {
    expect(skillFolders([at("a/../b/SKILL.md"), at("a\u202Eb/SKILL.md"), at(`${"x".repeat(1001)}/SKILL.md`)])).toEqual([]);
  });

  it("does not take a linked SKILL.md for a skill", () => {
    expect(skillFolders([at("a/SKILL.md", "120000")])).toEqual([]);
  });

  it("counts what it does not list", () => {
    const [skill] = skillFolders([at("SKILL.md"), ...Array.from({ length: 60 }, (_, i) => at(`${i}.png`))]);
    expect([skill.leftOut.length, skill.leftOutMore]).toEqual([50, 10]);
  });
});

describe("reading one file", () => {
  const acme = { owner: "acme", repo: "skills" };

  it("keeps the text byte for byte", async () => {
    const text = "\uFEFFa\r\nż\n";
    answers[`${RAW}/a%20b/x.md`] = { body: Buffer.from(text) };
    expect(await readSourceFile(acme, C, "a b/x.md", sha(text))).toBe(text);
  });

  it.each([
    ["a text that is not the one of the commit", { body: "other" }],
    ["one GitHub will not give", { status: 404 }],
  ])("calls it unreadable: %s", async (_what, answer) => {
    answers[`${RAW}/x.md`] = answer;
    await expect(readSourceFile(acme, C, "x.md", sha("mine"))).rejects.toMatchObject({ name: "Error", status: 502, message: "Could not be read" });
  });

  it.each([429, 500, 503])("takes %i for GitHub's own failure, and not that file's", async (status) => {
    answers[`${RAW}/x.md`] = { status };
    await expect(readSourceFile(acme, C, "x.md", sha("mine"))).rejects.toMatchObject({ status, message: `GitHub answered ${status}` });
  });

  it.each(["\0", "\x1B", "\x07", "\x85", "\u00AD", "\u034F", "\u061C", "\u115F", "\u180E", "\u200B", "\u200E", "\u202E", "\u2060", "\u2064", "\u2066", "\u3164", "\uFE00", "\uFE0D", "\uFFA0", "\u{E0041}", "\u{E0100}", "\uFEFF", "\r", "\u2028", "\u200C"])(
    "refuses a character nobody would see: %j",
    async (hidden) => {
      const text = `a${hidden}b`;
      answers[`${RAW}/x.md`] = { body: Buffer.from(text) };
      await expect(readSourceFile(acme, C, "x.md", sha(text))).rejects.toThrow("x.md has hidden characters on line 1");
    }
  );

  it("keeps tabs, line ends, form feeds and emoji", async () => {
    const text = "a\tb\r\n\f\u{1F469}\u200D\u{1F4BB} \u2764\uFE0F \u2764\uFE0E";
    answers[`${RAW}/x.md`] = { body: Buffer.from(text) };
    expect(await readSourceFile(acme, C, "x.md", sha(text))).toBe(text);
  });

  it.each([
    ["a file", (url: string) => url.startsWith(RAW), () => readSourceFile(acme, C, "x.md", sha("x")), "x.md is too large"],
    ["a tree", (url: string) => url.includes("/git/trees/"), () => look(SITE), "That is too large to read whole."],
  ])("lets go of %s whose declared length is over the bound", async (_what, isIt, read, words) => {
    repository({ "a/SKILL.md": md("a") });
    const answer = safeFetch.getMockImplementation();
    const cancel = vi.fn();
    safeFetch.mockImplementation(async (url: string) =>
      isIt(url) ? new Response(new ReadableStream({ cancel }), { headers: { "content-length": "99999999" } }) : answer?.(url)
    );
    await expect(read()).rejects.toThrow(words);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("refuses one larger than it was said to be", async () => {
    const text = "x".repeat(SKILL_FILE_MAX_BYTES + 1);
    answers[`${RAW}/x.md`] = { body: text };
    await expect(readSourceFile(acme, C, "x.md", sha(text))).rejects.toThrow("x.md is too large");
  });

  it("reads through the API of another GitHub", async () => {
    vi.stubEnv("GITHUB_API_BASE_URL", "https://git.acme.example/api/v3");
    answers[`https://git.acme.example/api/v3/repos/acme/skills/git/blobs/${sha("x")}`] = { body: "x" };
    expect(await readSourceFile(acme, C, "x.md", sha("x"))).toBe("x");
  });
});

describe("the skills at the commit that was read", () => {
  it("reads the chosen one whole, from that commit and not from the branch", async () => {
    repository({ "a/SKILL.md": md("a"), "a/b.md": "B", "c/SKILL.md": md("c") });
    const { repository: from, place } = readPlace({ address: SITE, ref: "main", folder: "", commit: C });
    const read = await skillsAt("o1", from, place);
    expect(await read("a")).toEqual({ name: "a", description: "Does it", files: [{ path: "SKILL.md", text: md("a") }, { path: "b.md", text: "B" }] });
    await expect(read("nope")).rejects.toThrow("There is no such skill there");
    repository({ "b/SKILL.md": "No header." });
    await expect((await skillsAt("o1", from, place))("b")).rejects.toThrow("No description");
    repository({ "b/SKILL.md": `${md("b")}\`\`\`!\ndate\n\`\`\`\n` });
    await expect((await skillsAt("o1", from, place))("b")).rejects.toThrow("SKILL.md runs a command as it loads, on line 7");
    expect(asked.some((url) => url.includes("matching-refs") || url.startsWith(`${RAW}/c`))).toBe(false);
  });

  it.each([
    { address: "https://evil.example/a/b" },
    { address: `${SITE}/tree/main` },
    { commit: "main" },
    { folder: "../x" },
    { folder: undefined },
    { folder: "a\uD800" },
    { ref: "a/../b" },
    { ref: 3 },
  ])("refuses a place no look answered with: %j", (over) => {
    expect(() => readPlace({ address: SITE, folder: "", commit: C, ...over })).toThrow("Look for the skills again.");
  });
});

describe("the part of GitHub's hour an organisation has", () => {
  const place = { address: SITE, folder: "", commit: C };
  const inAn = () => new Date(Date.now() + 10 * 60_000 - 1000);
  const words = { status: 429, error: "Too many look-ups. Try again in 10 minutes." };
  beforeEach(() => {
    vi.stubEnv("ORGANISATION_DOMAIN", "board-planner.example");
    countInWindow.mockResolvedValue({ count: 1, resetAt: inAn() });
    liveWindow.mockResolvedValue(null);
    repository({ "a/SKILL.md": md("a") });
  });
  const adding = () => skillsAt("o1", { owner: "acme", repo: "skills" }, place).then(() => null, (error: unknown) => sourceFailure(error));

  it("counts each request to the API and no file", async () => {
    await look(SITE);
    expect(countInWindow.mock.calls).toEqual(Array(3).fill(["skills-github:o1", 60 * 60 * 1000]));
    expect(asked).toHaveLength(4);
  });

  it.each([
    [19, null, null],
    [20, words, null],
    [29, words, null],
    [30, words, words],
  ])("at %i requests refuses looking before adding", async (count, looked, added) => {
    liveWindow.mockResolvedValue({ count, resetAt: inAn() });
    expect(await look(SITE).then(() => null, sourceFailure)).toEqual(looked);
    expect(await adding()).toEqual(added);
  });

  it("asks GitHub nothing once it refuses, and counts nothing either", async () => {
    liveWindow.mockResolvedValue({ count: 20, resetAt: inAn() });
    await refusal(SITE);
    expect([asked, countInWindow.mock.calls]).toEqual([[], []]);
  });

  it("stops the ones that were begun at the same moment", async () => {
    countInWindow.mockResolvedValue({ count: 31, resetAt: inAn() });
    expect(await refusal(SITE)).toEqual(words);
    expect(asked).toEqual([]);
  });

  it("does not count an address that is none", async () => {
    await refusal("https://evil.example/a/b");
    expect([liveWindow.mock.calls, countInWindow.mock.calls]).toEqual([[], []]);
  });

  it("has no limit on a server with one organisation", async () => {
    vi.stubEnv("ORGANISATION_DOMAIN", "");
    await look(SITE);
    expect([liveWindow.mock.calls, countInWindow.mock.calls]).toEqual([[], []]);
  });
});

describe("what a failure is called", () => {
  it("ends one look as a whole, however many requests it has made", async () => {
    repository({ "a/SKILL.md": md("a") });
    const answer = safeFetch.getMockImplementation();
    safeFetch.mockImplementation(async (url: string, init: RequestInit) => {
      if (!url.includes("/git/trees/")) return answer?.(url);
      return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    });
    const error = await look(SITE, 30).catch((thrown: unknown) => thrown);
    expect(sourceFailure(error)).toEqual({ status: 502, error: "GitHub did not answer in time. Try again." });
  });

  it("ends the adding of several skills as a whole", async () => {
    repository({ "a/SKILL.md": md("a"), "b/SKILL.md": md("b") });
    const { repository: from, place } = readPlace({ address: SITE, ref: "main", folder: "", commit: C });
    const read = await skillsAt("o1", from, place, 60);
    await expect(read("a")).resolves.toMatchObject({ name: "a" });
    safeFetch.mockImplementation(
      (_url: string, { signal }: RequestInit) => new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)))
    );
    const error = await read("b").catch((thrown: unknown) => thrown);
    expect(sourceFailure(error)).toEqual({ status: 502, error: "GitHub did not answer in time. Try again." });
  });

  it("calls a tree cut off on the way a failure, and not too large", async () => {
    repository({});
    const answer = safeFetch.getMockImplementation();
    safeFetch.mockImplementation(async (url: string) => {
      if (!url.includes("/git/trees/")) return answer?.(url);
      const body = new ReadableStream({ pull: (controller) => controller.error(new TypeError("terminated")) });
      return new Response(body);
    });
    expect(await refusal(SITE)).toEqual({ status: 502, error: "GitHub could not be read. Try again." });
  });

  it("says when GitHub takes requests again", async () => {
    answers[API] = {
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 23 * 60 - 5) },
    };
    expect(await refusal(SITE)).toEqual({ status: 429, error: "GitHub takes no more requests now. Try again in 23 minutes." });
    expect(sourceFailure(new GitHubRateLimited("", new Date(1000)), 5000)?.error).toContain("in 1 minute.");
  });

  it("tells GitHub's failure from this instance's own", async () => {
    answers[API] = { status: 500 };
    expect(await refusal(SITE)).toEqual({ status: 502, error: "GitHub could not be read. Try again." });
    expect(sourceFailure(new Error("database"))).toBeNull();
  });
});
