import { describe, expect, it } from "vitest";
import {
  frontmatterOf,
  inShort,
  isScript,
  LIBRARY_MAX_BYTES,
  LIBRARY_MAX_SKILLS,
  libraryProblem,
  parseSkillDraft,
  SKILL_BODY_MAX_BYTES,
  SKILL_DESCRIPTION_MAX,
  SKILL_ENTRY_FILE,
  SKILL_FILE_MAX_BYTES,
  SKILL_MAX_BYTES,
  SKILL_MAX_FILES,
  SKILL_NAME_MAX,
  SKILL_PATH_MAX,
  textBytes,
} from "./skill-rules";

const entry = (text = "Do it.") => ({ path: "SKILL.md", text });
const skill = (over: Record<string, unknown> = {}) => ({ name: "release-notes", description: "Writes them", files: [entry()], ...over });
const errorOf = (raw: unknown) => {
  const parsed = parseSkillDraft(raw);
  return parsed.ok ? null : parsed.error;
};
const withFile = (path: string, text = "x") => skill({ files: [entry(), { path, text }] });

describe("a skill's name", () => {
  it.each(["release-notes", "a", "v2", "x".repeat(64)])("takes %s", (name) => {
    expect(errorOf(skill({ name }))).toBeNull();
  });

  it.each(["", " ", "Release", "release_notes", "a b", "-a", "a-", "a--b", "../x", "a/b", ".", "..", "ż", "a\nb", "x".repeat(65), 3, null, undefined])(
    "refuses %j",
    (name) => {
      expect(errorOf(skill({ name }))).toMatch(/name/);
    }
  );

  it("keeps the name of a board's own rules free", () => {
    expect(errorOf(skill({ name: "board-rules" }))).toMatch(/is reserved/);
  });
});

describe("a skill's files", () => {
  it.each(["reference.md", "references/format.md", "a/b/c.txt", "_partials/x", "file..md"])("takes %s", (path) => {
    expect(errorOf(withFile(path))).toBeNull();
  });

  it.each(["", "/etc/passwd", "../x", "a/../b", "a//b", "a/", "./a", ".git/config", "a/.env", "-rf", "a\\b", "a b", "a\0b", "a:b", "x".repeat(201)])(
    "refuses a file called %j",
    (path) => {
      expect(errorOf(withFile(path))).toBeTruthy();
    }
  );

  it.each([
    ["the same file in another case", ["Notes.md", "notes.md"]],
    ["a name that is both a file and a folder", ["docs", "docs/a.md"]],
    ["a deeper folder that is a file", ["docs/a/b.md", "DOCS/A"]],
  ])("refuses %s", (_what, paths) => {
    expect(errorOf(skill({ files: [entry(), ...paths.map((path) => ({ path, text: "x" }))] }))).toMatch(/clashes/);
  });

  it("needs instructions in SKILL.md", () => {
    expect(errorOf(skill({ files: [] }))).toMatch(/SKILL\.md/);
    expect(errorOf(skill({ files: [entry(" \n")] }))).toMatch(/SKILL\.md/);
    expect(errorOf(skill({ files: [{ path: "other.md", text: "x" }] }))).toMatch(/SKILL\.md/);
  });

  it("refuses what is not text, and what is not a file", () => {
    expect(errorOf(withFile("a.bin", "\0\x01"))).toMatch(/not a text file/);
    expect(errorOf(skill({ files: [null] }))).toBeTruthy();
    expect(errorOf(skill({ files: [{ path: "SKILL.md", text: 3 }] }))).toBeTruthy();
    expect(errorOf(skill({ files: "SKILL.md" }))).toBeTruthy();
    expect(errorOf(null)).toBeTruthy();
  });

  it("keeps the text byte for byte", () => {
    const text = "---\nname: x\n---\r\n<script>alert(1)</script>\t\n";
    expect(parseSkillDraft(skill({ files: [entry(text)] }))).toMatchObject({ ok: true, draft: { files: [{ path: "SKILL.md", text }] } });
  });

  it("says which file name is not valid, and what one may hold", () => {
    expect(errorOf(withFile("my notes.md"))).toBe('"my notes.md" is not valid. Use letters, digits, dots, hyphens and underscores.');
  });
});

describe("what a skill may not hold", () => {
  it.each(["CLAUDE.md", "references/claude.md", "a/AGENTS.md", "AGENTS.override.md", "CLAUDE.local.md", "GEMINI.md", "other/SKILL.md", "skill.md", "agents/openai.yaml", "hooks/hooks.json", "monitors/Monitors.json"])(
    "%s, which an agent would load by itself",
    (path) => {
      expect(errorOf(path === "skill.md" ? skill({ files: [entry(), { path, text: "x" }] }) : withFile(path))).toBe(`${path} is a name agents load on their own. Choose another.`);
    }
  );

  it.each([".env", ".mcp.json", ".claude/settings.json", ".claude-plugin/plugin.json", "a/.envrc", ".git/hooks/pre-commit"])("%s, whose name begins with a dot", (path) => {
    expect(errorOf(withFile(path))).toMatch(/is not valid/);
  });

  it.each(["agents/grader.md", "x/agents/openai.yaml", "docs/hooks.json", "scripts/run.py", "Makefile", "part.xsd"])("is not %s", (path) => {
    expect(errorOf(withFile(path))).toBeNull();
  });

  it.each([
    ["a control character", "a\x1Bb"],
    ["a form feed after an indentation", "    \fprint(1)"],
    ["a form feed after text", "a\f"],
    ["a second form feed", "\f\fa"],
    ["a next line", "a\x85b"],
    ["a line separator", "# a\u2028b"],
    ["a paragraph separator", "# a\u2029b"],
    ["a carriage return alone", "# a\rb"],
    ["a carriage return before a line end", "# a\r\r\nb"],
    ["a mark that turns text round", "a\u202Eb"],
    ["a soft hyphen", "a\u00ADb"],
    ["a space of no width", "a\u200Bb"],
    ["a filler letter", "a\u3164b"],
    ["a Khmer vowel nobody draws", "a\u17B4b"],
    ["a mark of musical notation", "a\u{1D173}b"],
    ["a reserved one", "a\uFFF0b"],
    ["an annotation mark", "a\uFFF9b"],
    ["a blank Braille pattern", "a\u2800b"],
    ["a value that is no character", "a\uFFFEb"],
    ["an object's place", "a\uFFFCb"],
    ["a blank of Apple's fonts", "a\uF860b"],
    ["another blank of Apple's fonts", "a\uF861b"],
    ["a tag", "\u{1F3F4}\u{E0067}"],
    ["a selector of another shape", "\u8FBB\u{E0100}"],
    ["a byte order mark inside", "a\uFEFFb"],
    ["an emoji's mark without an emoji", "a\uFE0Fb"],
    ["an emoji's mark after a bare digit", "1\uFE0Fb"],
    ["a second mark", "\u2764\uFE0F\uFE0F"],
    ["a joiner between letters", "a\u200Db"],
    ["a joiner with nothing to join", "\u{1F469}\u200D b"],
    ["a joiner after no emoji", "a\u200D\u{1F4BB}"],
    ["a joiner between Cyrillic letters", "\u0430\u200D\u0431"],
    ["a mark that keeps Latin letters apart", "a\u200Cb"],
    ["two marks that keep Persian letters apart", "\u06CC\u200C\u200C\u062E"],
    ["a mark after a Persian word", "\u06CC\u200C \u062E"],
    ["a mark between a Persian letter and a Latin one", "\u06CC\u200Cb"],
    ["a joiner between a Latin letter and a Persian one", "a\u200D\u062E"],
    ["a mark after an emoji's own", "\u2764\uFE0F\u200C\u062E"],
    ["a mark after punctuation", ".\u200C\u062E"],
    ["a mark before a Persian word", " \u200C\u062E"],
    ["a mark between a Persian letter and a digit", "\u06CC\u200C1"],
    ["a mark between Arabic punctuation", "\u061F\u200C\u061F"],
  ])("%s, in any file, with its line", (_what, hidden) => {
    expect(errorOf(withFile("run.sh", `#!/bin/sh\r\n${hidden}\n`))).toBe("run.sh has hidden characters on line 2");
  });

  it("a hidden character in the description", () => {
    expect(errorOf(skill({ description: "a\u{E0041}b" }))).toBe("The description has hidden characters");
  });

  it("is not an emoji, a line end, a tab, a form feed that begins a line or a byte order mark at the start", () => {
    const emoji = "\u{1F469}\u{1F3FD}\u200D\u{1F4BB} \u2764\uFE0F\u200D\u{1F525} \u2764\uFE0E 1\uFE0F\u20E3 #\uFE0F\u20E3 \u{1F3F4}\u200D\u2620\uFE0F \u{1F1F5}\u{1F1F1} \u00A9\uFE0F";
    expect(errorOf(withFile("run.sh", `\uFEFF${emoji}\r\n\n\f\n\fdef a():\r\n\f    b\n\ta\u0645\u06CC z\u0301\u00A0`))).toBeNull();
    expect(errorOf(withFile("LICENSE", "\fText"))).toBeNull();
    expect(errorOf(skill({ description: emoji }))).toBeNull();
  });

  it("is not an icon of private use, which a terminal's font draws", () => {
    expect(errorOf(withFile("prompt.sh", "\uE0B0 \uF8FF \u{F0001}"))).toBeNull();
  });

  it.each([
    ["Persian", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"],
    ["Persian with a vowel mark", "\u0645\u06CC\u0650\u200C\u062E"],
    ["Persian after a Latin name", "API\u200C\u0647\u0627"],
    ["Persian after a number", "\u06F2\u06F0\u200C\u0633\u0627\u0644\u0647 20\u200C\u0633\u0627\u0644\u0647"],
    ["Hindi", "\u0915\u094D\u200D\u0937 \u0915\u094D\u200C\u0937"],
    ["Sinhala", "\u0DC1\u0DCA\u200D\u0DBB\u0DD3"],
    ["an emoji of several", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"],
  ])("is not a joiner that %s is spelled with, in a file and in the description, which keeps it", (_what, text) => {
    expect(errorOf(withFile("run.sh", text))).toBeNull();
    expect(parseSkillDraft(skill({ description: text }))).toMatchObject({ ok: true, draft: { description: text } });
    expect(frontmatterOf(`---\ndescription: ${text}\n---\n`).description).toBe(text);
  });
});

describe("what an agent would run as it loads a skill", () => {
  const at = (text: string) => errorOf(skill({ files: [entry(text)] }));
  const header = (...lines: string[]) => at(["---", ...lines, "---", "Do it."].join("\n"));

  it.each([
    ["at the start", "!`date`"],
    ["after a word", "Today: !`date`"],
    ["after a tab", "-\t!`date`"],
    ["over two lines", "x !`date\n-u`"],
    ["with something filled in between", "!$ARGUMENTS`date`"],
    ["with something filled in before", "$1!`date`"],
    ["with several filled in", "!${CLAUDE_EFFORT}$ARGUMENTS[0]$2`date`"],
    ["as a block", "```!\ndate\n```"],
    ["as a block on a line", "a ```! date ```"],
    ["as a longer block", "````!\ndate\n````"],
    ["as a block with something filled in", "``$1`!\ndate\n```"],
    ["as a block with something filled in earlier", "`$1``!\ndate\n```"],
    ["as a block with something filled in last", "```$1!\ndate\n```"],
  ])("is refused with its line: a command %s", (_what, command) => {
    expect(at(`# Title\r\n\r\n${command}\n`)).toBe("SKILL.md runs a command as it loads, on line 3");
    expect(header("name: x", `note: x ${command.replaceAll("\n", " ")}`)).toBe("SKILL.md runs a command as it loads, on line 3");
  });

  it.each(["KEY=!`date`", "`!`", "Stop! `date`", "a ! `date`", "```sh\n! date\n```", "`$name!`", "`return !$user` and `$user`", "`test !$pid`", "`a !$1`", "`git commit !`", "Stop !`", "!`` x", "if (!done) `x`", "```\n!x\n```", "![picture](a.md)"])("is not %j", (text) => {
    expect(at(text)).toBeNull();
  });

  it("is refused in the description too, which an agent gets in the header", () => {
    expect(errorOf(skill({ description: "Does it --- !`date`" }))).toBe("The description runs a command as it loads");
    expect(frontmatterOf('---\ndescription: "\\u0021`date`"\n---\n').description).toBe("!`date`");
  });

  it("is looked for behind a named argument where the header names some", () => {
    for (const command of ["!$user`date`", "$user!`date`", "``$user`!\ndate\n```"]) {
      expect(at(command)).toBeNull();
      expect(header("name: x", "arguments: [user]", "---", "", command, "---")).toBe("SKILL.md runs a command as it loads, on line 6");
      expect(header("metadata:", "  arguments: 1", "---", "", command, "---")).toBeNull();
    }
  });

  it("is only looked for in SKILL.md, the one file that is filled in", () => {
    expect(errorOf(withFile("more.md", "!`date`"))).toBeNull();
  });

  it.each([
    ["plain", ["name: x", "hooks:", "  PreToolUse: []"], "SKILL.md sets up hooks on line 3"],
    ["with a space", ["hooks : {}"], "SKILL.md sets up hooks on line 2"],
    ["in capitals", ["Hooks: {}"], "SKILL.md sets up hooks on line 2"],
    ["after a comment and an empty line", ["# a", "", "hooks:"], "SKILL.md sets up hooks on line 4"],
    ["in quotes", ["name: x", '"hooks": {}'], "SKILL.md has an unclear header on line 3"],
    ["as an escape", ["name: x", '"\\x68ooks": {}'], "SKILL.md has an unclear header on line 3"],
    ["as a complex key", ["? hooks", ": {}"], "SKILL.md has an unclear header on line 2"],
    ["in braces", ["{name: x, hooks: {}}"], "SKILL.md has an unclear header on line 2"],
    ["merged in", ["metadata: &m", "  hooks: {}", "<<: *m"], "SKILL.md has an unclear header on line 4"],
    ["after a dash that is no list", ["name: x", "-hooks: {}"], "SKILL.md has an unclear header on line 3"],
    ["after a form feed", ["name: x", "\fhooks: {}"], "SKILL.md has an unclear header on line 3"],
    ["all indented", ["  name: x", "  hooks: {}"], "SKILL.md has an unclear header on line 2"],
  ])("is refused: hooks %s", (_what, lines, error) => {
    expect(header(...lines)).toBe(error);
    expect(at(["\uFEFF---  ", ...lines, "--- ", "Do it."].join("\r\n"))).toBe(error);
  });

  it.each(["---\nname: x\nhooks: {}\n", "---\nhooks: {} ---\n", "\n---\nhooks: {}\n---\n"])("is refused with a header that has no clear end or start: %j", (text) => {
    expect(at(text)).toBe("SKILL.md has an unclear header on line 1");
  });

  it("is not in any other field, which stays as it was written", () => {
    const fields = ["name: x", "description: >", "  Uses hooks: many.", "", "  More.", "allowed-tools: Read", "metadata:", "  hooks: 3", "tags:", "- hooks: a", "license: MIT # hooks:"];
    expect(header(...fields)).toBeNull();
    expect(at("No header.\n\nhooks: {}\n\n---\n")).toBeNull();
  });
});

it("tells a script by its name or its first line", () => {
  const scripts = ["a.py", "x/b.SH", "Makefile", "c.tsx", "Open.command", "a.bats", "x/Dockerfile", "Dockerfile.dev"].map((path) => isScript(path));
  expect([...scripts, isScript("tool", "#!/usr/bin/env node")]).toEqual(Array(9).fill(true));
  expect([isScript("a.md"), isScript("part.xsd"), isScript("py"), isScript("Dockerfile/a.md"), isScript("tool", "text #!")]).toEqual(Array(5).fill(false));
});

describe("the limits", () => {
  it("counts a file in bytes, not characters, and names the number", () => {
    expect(errorOf(skill({ files: [entry("x".repeat(SKILL_FILE_MAX_BYTES))] }))).toBeNull();
    expect(errorOf(skill({ files: [entry("x".repeat(SKILL_FILE_MAX_BYTES + 1))] }))).toBe(
      "SKILL.md is too large: at most 256 KB"
    );
    expect(errorOf(skill({ files: [entry("ż".repeat(SKILL_FILE_MAX_BYTES / 2 + 1))] }))).toMatch(/at most 256 KB/);
  });

  it("takes eighty files and refuses the eighty-first", () => {
    const files = (count: number) => [entry(), ...Array.from({ length: count - 1 }, (_, i) => ({ path: `f${i}.md`, text: "" }))];
    expect(errorOf(skill({ files: files(SKILL_MAX_FILES) }))).toBeNull();
    expect(errorOf(skill({ files: files(SKILL_MAX_FILES + 1) }))).toBe("A skill may hold at most 80 files");
  });

  it("takes 2 MB a skill and no more", () => {
    const full = [0, 1, 2, 3, 4, 5, 6].map((i) => ({ path: `f${i}.md`, text: "x".repeat(SKILL_FILE_MAX_BYTES) }));
    const files = [entry("x".repeat(SKILL_FILE_MAX_BYTES)), ...full];
    expect(8 * SKILL_FILE_MAX_BYTES).toBe(SKILL_MAX_BYTES);
    expect(errorOf(skill({ files }))).toBeNull();
    expect(errorOf(skill({ files: [...files, { path: "one.md", text: "x" }] }))).toMatch(/at most 2 MB/);
  });

  it("gives a request room for the largest skill, however its text is escaped", () => {
    const files = Array.from({ length: SKILL_MAX_FILES }, (_, i) => ({
      path: i === 0 ? SKILL_ENTRY_FILE : `${i}`.padEnd(SKILL_PATH_MAX, "x"),
      text: `"\\\r\n`.repeat(SKILL_MAX_BYTES / SKILL_MAX_FILES / 4),
    }));
    const largest = { name: "n".repeat(SKILL_NAME_MAX), description: "\u{1F600}".repeat(SKILL_DESCRIPTION_MAX / 2), files };
    expect(errorOf(largest)).toBeNull();
    const size = textBytes(JSON.stringify({ ...largest, revision: Number.MAX_SAFE_INTEGER }));
    expect(size).toBeLessThanOrEqual(SKILL_BODY_MAX_BYTES);
    expect(SKILL_BODY_MAX_BYTES - size).toBeLessThan(64 * 1024);
  });

  it("takes thirty skills and 10 MB in the library", () => {
    expect(libraryProblem(LIBRARY_MAX_SKILLS, LIBRARY_MAX_BYTES)).toBeNull();
    expect(libraryProblem(LIBRARY_MAX_SKILLS + 1, 0)).toBe("The library may hold at most 30 skills");
    expect(libraryProblem(1, LIBRARY_MAX_BYTES + 1)).toMatch(/at most 10 MB/);
  });

  it("needs a description of at most 1024 characters, on one line", () => {
    expect(errorOf(skill({ description: " \n" }))).toMatch(/needs a description/);
    expect(errorOf(skill({ description: "x".repeat(1025) }))).toMatch(/1024/);
    expect(parseSkillDraft(skill({ description: " Two\nlines\u202e " }))).toMatchObject({ draft: { description: "Two lines" } });
  });
});

describe("inShort", () => {
  it("has the two refusals of a limit in a few words, with the number", () => {
    expect([libraryProblem(31, 0), libraryProblem(1, LIBRARY_MAX_BYTES + 1)].map((problem) => inShort(problem ?? ""))).toEqual([
      "No room: at most 30 skills",
      "No room: at most 10 MB",
    ]);
  });
});

describe("frontmatterOf", () => {
  it.each([
    ["---\nname: release-notes\ndescription: Writes the notes: short\n---\nBody", "release-notes", "Writes the notes: short"],
    ["---\r\nname: 'a'\r\ndescription: \"b c\"\r\n---\r\nBody", "a", "b c"],
    ["---\nname: a\ndescription: >\n  folded over\n\n  two lines\nlicense: MIT\n---\n", "a", "folded over two lines"],
    ["---\nname: a\ndescription: |-\n  kept\n  lines\n---\n", "a", "kept lines"],
    ["---\ndescription:\n  plain text\n  that goes on\nname: a\n---\n", "a", "plain text that goes on"],
    ['---\nname: a\ndescription: "say \\"yes\\"\n  twice"\n---\n', "a", 'say "yes" twice'],
    ["---\nname: a # the name\ndescription: 'it''s'\n---\n", "a", "it's"],
    ["---\nname: [a]\ndescription: {b: c}\n---\n", "", ""],
    ["\uFEFF---\nname: a\ndescription: b\n---\n", "a", "b"],
    ["name: a\n---\n", "", ""],
    ["# Title\n\n---\nname: a\n---\n", "", ""],
  ])("reads %j", (text, name, description) => {
    expect(frontmatterOf(text)).toEqual({ name, description });
  });
});
