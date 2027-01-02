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

  it("a character nobody would see, in any file, with its line", () => {
    expect(errorOf(withFile("run.sh", "#!/bin/sh\necho a\u202Eb\n"))).toBe("run.sh has hidden characters on line 2");
    expect(errorOf(withFile("run.sh", "\uFEFFecho \u{1F469}\u200D\u{1F4BB}\r\n\f"))).toBeNull();
  });
});

it("tells a script by its name or its first line", () => {
  const scripts = ["a.py", "x/b.SH", "Makefile", "c.tsx"].map((path) => isScript(path));
  expect([...scripts, isScript("tool", "#!/usr/bin/env node")]).toEqual(Array(5).fill(true));
  expect([isScript("a.md"), isScript("part.xsd"), isScript("py"), isScript("tool", "text #!")]).toEqual(Array(4).fill(false));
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
