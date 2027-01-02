import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRunner, Runner } from "./exec.js";
import { header, skillsAtCommit, skillsForRun } from "./repository-skills.js";
import { installedToolPath } from "./__fixtures__/tool-paths.js";

const gitPath = installedToolPath("git");
const text = (name: string, body = "body") => `---\nname: ${name}\ndescription: For ${name}\n---\n${body}\n`;

describe("the skills of a base commit", () => {
  let root: string;
  let repo: string;

  const git = (...args: string[]) =>
    execFileSync(gitPath, ["-C", repo, "-c", "user.name=w", "-c", "user.email=w@example.com", "-c", "protocol.file.allow=always", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const link = (path: string, target: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    symlinkSync(target, join(repo, path));
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "--quiet", "--allow-empty", "-m", "c");
    return git("rev-parse", "HEAD");
  };
  const read = async (sha = commit(), runner: Runner = createRunner()) => {
    const { skills, leftOut } = await skillsAtCommit(runner, gitPath, repo, sha);
    return {
      skills: skills.map(({ name, from, files }) => ({ name, from, files: files.map(({ path }) => path) })),
      leftOut: leftOut.map(({ what, why }) => `${what}: ${why}`),
    };
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "bp1261-repo-")));
    repo = join(root, "repo");
    execFileSync(gitPath, ["init", "--quiet", repo]);
    write("README.md", "hello\n");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("are those of both folders, with their files", async () => {
    write(".claude/skills/one/SKILL.md", text("one"));
    write(".claude/skills/one/references/a.md", "a");
    write(".agents/skills/two/SKILL.md", text("two"));
    write(".claude/skills/README.md", "not a skill");
    write(".claude/skills/empty/notes.md", "no SKILL.md, no skill");

    expect(await read()).toEqual({
      skills: [
        { name: "one", from: ".claude/skills/one", files: ["SKILL.md", "references/a.md"] },
        { name: "two", from: ".agents/skills/two", files: ["SKILL.md"] },
      ],
      leftOut: [],
    });
  });

  it("are not what the worktree holds now, committed or not", async () => {
    write(".claude/skills/one/SKILL.md", text("one", "as it was"));
    const base = commit();
    write(".claude/skills/one/SKILL.md", text("one", "changed by a step"));
    write(".claude/skills/planted/SKILL.md", text("planted"));
    commit();
    write(".claude/skills/one/SKILL.md", text("one", "and again"));

    const { skills } = await skillsAtCommit(createRunner(), gitPath, repo, base);

    expect(skills.map(({ name }) => name)).toEqual(["one"]);
    expect(skills[0].files[0].content.toString()).toContain("as it was");
  });

  it("are none in a repository without the folders, and git is asked once", async () => {
    let calls = 0;
    const real = createRunner();

    expect(await read(commit(), { run: (...args) => ((calls += 1), real.run(...args)) })).toEqual({ skills: [], leftOut: [] });
    expect(calls).toBe(1);
  });

  it("are read once where one folder is a link to the other, or one skill is", async () => {
    write(".agents/skills/one/SKILL.md", text("one"));
    link(".claude/skills", "../.agents/skills");

    expect(await read()).toEqual({ skills: [{ name: "one", from: ".claude/skills/one", files: ["SKILL.md"] }], leftOut: [] });

    git("rm", "--quiet", ".claude/skills");
    link(".claude/skills/one", "../../.agents/skills/one");
    expect((await read()).skills).toHaveLength(1);
  });

  it("follow a link to a file or a folder elsewhere in the repository", async () => {
    write("docs/guide.md", "the guide");
    write("docs/more/b.md", "b");
    write(".claude/skills/one/SKILL.md", text("one"));
    link(".claude/skills/one/guide.md", "../../../docs/guide.md");
    link(".claude/skills/one/more", "../../../docs/more");

    expect(await read()).toEqual({
      skills: [{ name: "one", from: ".claude/skills/one", files: ["SKILL.md", "guide.md", "more/b.md"] }],
      leftOut: [],
    });
  });

  it("leave out a link that leads out, to nothing or round, and say so", async () => {
    writeFileSync(join(root, "outside.md"), "the operator's");
    write(".claude/skills/one/SKILL.md", text("one"));
    link(".claude/skills/one/absolute.md", join(root, "outside.md"));
    link(".claude/skills/one/above.md", "../../../../outside.md");
    link(".claude/skills/one/gone.md", "nothing.md");
    link(".claude/skills/one/self", ".");
    link(".claude/skills/one/a", "b");
    link(".claude/skills/one/b", "a");
    link(".claude/skills/whole", root);

    const { skills, leftOut } = await read();

    expect(skills).toEqual([{ name: "one", from: ".claude/skills/one", files: ["SKILL.md"] }]);
    expect(leftOut.sort()).toEqual([
      ".claude/skills/one/a: a link that leads back to itself",
      ".claude/skills/one/above.md: a link that leads out of the repository",
      ".claude/skills/one/absolute.md: a link that leads out of the repository",
      ".claude/skills/one/b: a link that leads back to itself",
      ".claude/skills/one/gone.md: a link to nothing in the repository",
      ".claude/skills/one/self: a link that leads back to itself",
      ".claude/skills/whole: a link that leads out of the repository",
    ]);
  });

  it("do not grow without end through links to each other's folders", async () => {
    write(".claude/skills/one/SKILL.md", text("one"));
    for (const at of ["a", "b", "c", "d", "e", "f"]) {
      write(`.claude/skills/one/${at}/x.md`, at);
      for (const to of ["a", "b", "c", "d", "e", "f"]) if (to !== at) link(`.claude/skills/one/${at}/${to}`, `../${to}`);
    }

    const { skills, leftOut } = await read();

    expect(skills[0].files).toHaveLength(20);
    expect(leftOut).toContain(".claude/skills/one: only its first 200 entries were looked at");
  });

  it("are looked for in a bounded number of entries a folder, however few each skill has", async () => {
    for (let index = 0; index < 190; index += 1) write(`docs/${index}.md`, "x");
    for (let index = 10; index < 25; index += 1) {
      write(`.claude/skills/s${index}/SKILL.md`, text(`s${index}`));
      link(`.claude/skills/s${index}/more`, "../../../docs");
    }
    write(".agents/skills/two/SKILL.md", text("two"));

    const { skills, leftOut } = await skillsAtCommit(createRunner(), gitPath, repo, commit());

    // 1 + 2 + 190 entries each, so the eleventh ends at the limit and the twelfth is never opened
    expect(skills.map(({ name }) => name)).toEqual([...Array.from({ length: 11 }, (_, index) => `s${index + 10}`), "two"]);
    expect(leftOut).toContainEqual({ what: ".claude/skills", why: "only its first 2000 entries were looked at" });
  });

  it("are kept apart by checkout where the board calls two repositories the same", async () => {
    write(".claude/skills/one/SKILL.md", text("one", "the first"));
    const first = { path: repo, baseSha: commit(), repository: "app" };
    const other = join(root, "other");
    execFileSync(gitPath, ["clone", "--quiet", repo, other]);
    repo = other;
    write(".claude/skills/one/SKILL.md", text("one", "the second"));
    const notes: string[] = [];

    const skills = await skillsForRun(createRunner(), gitPath, [first, { path: other, baseSha: commit(), repository: "app" }], async (note) => void notes.push(note));

    expect(skills.map(({ checkout }) => checkout)).toEqual([first.path, other]);
    expect(notes).toEqual([]);
  });

  it("do not include one its author kept for people, in either folder, and the run says so once", async () => {
    const kept = "---\nname: one\n\"disable-model-invocation\" : True # people only\n---\n";
    write(".claude/skills/one/SKILL.md", kept);
    write(".agents/skills/one/SKILL.md", kept);
    write(".claude/skills/two/SKILL.md", "---\nname: two\ndisable-model-invocation: false\n---\n");
    const notes: string[] = [];

    const skills = await skillsForRun(createRunner(), gitPath, [{ path: repo, baseSha: commit() }], async (note) => void notes.push(note));

    expect(skills.map(({ name }) => name)).toEqual(["two"]);
    expect(notes).toHaveLength(1);
    expect(notes[0].match(/keeps it for people/g)).toHaveLength(1);
  });

  it("do not include the copy of one kept for people that goes by another name or is too long to take", async () => {
    write(".claude/skills/one/SKILL.md", "---\nname: ship\ndisable-model-invocation: yes\n---\n");
    write(".agents/skills/one/SKILL.md", text("release"));
    write(".claude/skills/two/SKILL.md", `---\nname: two\ndisable-model-invocation: on\n---\n${"x".repeat(70_000)}`);
    write(".agents/skills/two/SKILL.md", text("two"));
    write(".claude/skills/three/SKILL.md", `---\ndisable-model-invocation: true\ndescription: ${"x".repeat(70_000)}\n---\n`);
    write(".agents/skills/three/SKILL.md", text("three"));
    write(".claude/skills/four/SKILL.md", `${text("four")}${"x".repeat(70_000)}`);
    write(".agents/skills/four/SKILL.md", text("four"));
    const notes: string[] = [];

    const skills = await skillsForRun(createRunner(), gitPath, [{ path: repo, baseSha: commit() }], async (note) => void notes.push(note));

    expect(skills.map(({ from }) => from)).toEqual([".agents/skills/four"]);
    expect(notes[0].split("\n").slice(1).sort()).toEqual([
      "- `.agents/skills/one`: it shares a name with .claude/skills/one, which its author keeps for people to start",
      "- `.claude/skills/four/SKILL.md`: over the limit of 64 KB a file",
      "- `.claude/skills/four`: its SKILL.md cannot be handed over",
      ...["one", "three", "two"].map((name) => `- \`.claude/skills/${name}\`: its author keeps it for people to start (disable-model-invocation)`),
    ]);
  });

  it("are not taken to share a name when neither gives one", async () => {
    write(".claude/skills/one/SKILL.md", "---\nname:\ndisable-model-invocation: true\n---\n");
    write(".claude/skills/two/SKILL.md", '---\nname: " "\n---\n');
    write(".claude/skills/three/SKILL.md", "---\nname:\n---\n");

    expect((await skillsForRun(createRunner(), gitPath, [{ path: repo, baseSha: commit() }], async () => {})).map(({ name }) => name)).toEqual(["three", "two"]);
  });

  it("are looked at for whom they are for up to 1 MB of SKILL.md, and no further", async () => {
    const start = "---\ndisable-model-invocation: true\n---\n";
    for (const [name, bytes] of [["at", 1024 * 1024], ["over", 1024 * 1024 + 1]] as const) {
      write(`.claude/skills/${name}/SKILL.md`, start + "x".repeat(bytes - start.length));
      write(`.agents/skills/${name}/SKILL.md`, text(name));
    }

    expect((await skillsForRun(createRunner(), gitPath, [{ path: repo, baseSha: commit() }], async () => {})).map(({ name }) => name)).toEqual(["over"]);
  });

  it("say nothing of the files of one kept for people, or of its copy's", async () => {
    for (const folder of [".claude", ".agents"]) {
      write(`${folder}/skills/one/SKILL.md`, "---\nname: one\ndisable-model-invocation: true\n---\n");
      write(`${folder}/skills/one/logo.png`, Buffer.from([0]));
      link(`${folder}/skills/one/gone.md`, "nothing.md");
    }
    const notes: string[] = [];

    await skillsForRun(createRunner(), gitPath, [{ path: repo, baseSha: commit() }], async (note) => void notes.push(note));

    expect(notes[0].split("\n").slice(1)).toEqual(["- `.claude/skills/one`: its author keeps it for people to start (disable-model-invocation)"]);
  });

  it("do not include one whose header cannot be read, which may say it is for people", async () => {
    write(".claude/skills/one/SKILL.md", "---\n  name: one\n  disable-model-invocation: true\n---\n");
    write(".claude/skills/two/SKILL.md", "---\n{name: two, disable-model-invocation: true}\n---\n");

    expect(await read()).toEqual({
      skills: [],
      leftOut: ["one", "two"].map((name) => `.claude/skills/${name}: its header cannot be read, and may say that it is for people: start the file with ---, put each key at the start of a line and close it with ---`),
    });
  });

  it("leave out a binary, a file over the limit, which is never read, and a submodule", async () => {
    write(".claude/skills/one/SKILL.md", text("one"));
    write(".claude/skills/one/logo.png", Buffer.from([0x89, 0x50, 0, 1]));
    write(".claude/skills/one/long.md", "x".repeat(64 * 1024 + 1));
    const sha = commit();
    git("update-index", "--add", "--cacheinfo", `160000,${sha},.claude/skills/shared`);
    git("commit", "--quiet", "-m", "submodule");
    const long = git("rev-parse", "HEAD:.claude/skills/one/long.md");
    const real = createRunner();
    const asked: string[] = [];
    const runner: Runner = { run: (command, args, options) => (args.includes("--batch") && asked.push(options.stdin ?? ""), real.run(command, args, options)) };

    expect(await read(git("rev-parse", "HEAD"), runner)).toEqual({
      skills: [{ name: "one", from: ".claude/skills/one", files: ["SKILL.md"] }],
      leftOut: [
        ".claude/skills/shared: a submodule, which the worker does not read",
        ".claude/skills/one/long.md: over the limit of 64 KB a file",
        ".claude/skills/one/logo.png: not a text file",
      ],
    });
    expect(asked.join("")).not.toContain(long);
  });

  it("take the folder's name where the header gives none that can be used", async () => {
    write(".claude/skills/one/SKILL.md", "---\nname: Not A Name!\n---\n");
    write(".claude/skills/two/SKILL.md", "no header at all\n");

    expect((await read()).skills.map(({ name }) => name)).toEqual(["one", "two"]);
  });

  it("are none, and the run says why, when git cannot answer", async () => {
    const { skills, leftOut } = await read("0".repeat(40));

    expect(skills).toEqual([]);
    expect(leftOut).toEqual([expect.stringMatching(/^every skill: `git ls-tree` failed/)]);
  });

  it("say on the task once what was left out, over every repository of the run", async () => {
    write(".claude/skills/one/SKILL.md", text("one"));
    write(".claude/skills/one/logo.png", Buffer.from([0]));
    const baseSha = commit();
    const web = join(root, "web");
    execFileSync(gitPath, ["clone", "--quiet", repo, web]);
    const notes: string[] = [];
    const noted = async (note: string) => void notes.push(note);

    const skills = await skillsForRun(createRunner(), gitPath, [{ path: repo, baseSha, repository: "api" }, { path: web, baseSha, repository: "web" }], noted);

    expect(skills.map(({ name, repository }) => `${repository}/${name}`)).toEqual(["api/one", "web/one"]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("- `api: .claude/skills/one/logo.png`: not a text file");
    expect(notes[0]).toContain("- `web: .claude/skills/one/logo.png`: not a text file");
  });

  it("say nothing when everything was taken", async () => {
    write(".claude/skills/one/SKILL.md", text("one"));
    const notes: string[] = [];

    await skillsForRun(createRunner(), gitPath, [{ path: repo, baseSha: commit() }], async (note) => void notes.push(note));

    expect(notes).toEqual([]);
  });
});

describe("the header of a SKILL.md", () => {
  it.each([
    ["---\nname: a\ndescription: plain: with a colon # and a comment\n---\n", "plain: with a colon"],
    ['---\ndescription: "said \\"so\\"" # c\nname: a\n---\n', 'said "so"'],
    ["---\nname: a\ndescription: 'it''s'\n---\n", "it's"],
    ["---\nname: a\ndescription: >-\n  over\n  lines\n\n  more\nother: x\n---\n", "over lines more"],
    ["---\nname: a\ndescription: |\n  # kept\n  as is\n---\n", "# kept as is"],
    ["---\nname: a\ndescription: goes on\n  below\n---\n", "goes on below"],
    ["\uFEFF---\r\nname: a\r\ndescription: windows\r\n---\r\n", "windows"],
    ['---\n"name": a\n\'description\' : quoted keys\n---\n', "quoted keys"],
    ["---\nname: a\ndescription: # only a comment\n---\n", ""],
    ["---\nname: a\nmetadata:\n  description: nested\ndescription: top\n---\n", "top"],
  ])("gives the name and description of %j", (source, description) => {
    expect(header(source)).toEqual({ name: "a", description });
  });

  it.each([
    ["a long gap", `${" ".repeat(30_000)}${"a".repeat(30_000)}\u2028x`],
    ["many comments", `a${" #".repeat(30_000)}\u2028x`],
    ["an open quote", `"${"\\a".repeat(30_000)}`],
  ])("is read in no time with %s in it", (_, value) => {
    const started = performance.now();

    header(`---\nname: a\ndescription: ${value}\n---\n`);

    expect(performance.now() - started).toBeLessThan(300);
  });

  it.each(["", "name: a\n", "text\n---\nname: a\n---\n", "---\n---\n", "---\n# a comment\n\n---\n"])("is nothing in %j", (source) => {
    expect(header(source)).toEqual({});
  });

  it.each([
    "---\n  name: a\n---\n",
    "---\n# a comment\n\tname: a\n---\n",
    "---\n{name: a}\n---\n",
    "---\n? name\n: a\n---\n",
    "---\nname\n---\n",
    "--- {name: a}\n---\n",
    "\n---\nname: a\n---\n",
    "---\nname: a\n",
  ])("cannot be read in %j", (source) => {
    expect(header(source)).toBeNull();
  });

  it("is read from the start of a longer text, closed or not", () => {
    expect(header("---\nname: a\n", true)).toEqual({ name: "a" });
  });
});
