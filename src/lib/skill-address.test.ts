import { describe, expect, it } from "vitest";
import { parseSkillAddress } from "./skill-address";

const SITE = "https://github.com";
const read = (raw: unknown, site = SITE) => {
  const parsed = parseSkillAddress(raw, site);
  return parsed.ok ? [parsed.value.owner, parsed.value.repo, ...parsed.value.rest] : parsed.error;
};

describe("the address of a repository of skills", () => {
  it.each([
    ["https://github.com/acme/skills", ["acme", "skills"]],
    ["  https://GitHub.com/acme/skills/ ", ["acme", "skills"]],
    ["https://github.com/acme/skills.git", ["acme", "skills"]],
    ["https://github.com/acme/skills?tab=readme#top", ["acme", "skills"]],
    ["https://github.com/acme/skills/tree/main", ["acme", "skills", "main"]],
    ["https://github.com/acme/skills/tree/team/v2/my%20skills/review/", ["acme", "skills", "team", "v2", "my skills", "review"]],
    ["https://github.com/acme/skills/blob/main/review/SKILL.md", ["acme", "skills", "main", "review"]],
    ["https://github.com/acme/skills/blob/main/SKILL.md", ["acme", "skills", "main"]],
  ])("reads %j", (raw, parts) => {
    expect(read(raw)).toEqual(parts);
  });

  it.each([
    "",
    null,
    3,
    "acme/skills",
    "github.com/acme/skills",
    "http://github.com/acme/skills",
    "https://evil.example/acme/skills",
    "https://github.com.evil.example/acme/skills",
    "https://github.com@evil.example/acme/skills",
    "https://user:pass@github.com/acme/skills",
    "https://github.com:8443/acme/skills",
    "https://raw.githubusercontent.com/acme/skills",
    "https://github.com/acme",
    "https://github.com//skills",
    "https://github.com/acme/..",
    "https://github.com/acme/skills/../../evil/repo",
    "https://github.com/acme/skills/tree/main/../x",
    "https://github.com/acme/skills/tree/main/%2e%2e/x",
    "https://github.com/acme/skills/tree/main/a%2F..%2Fb",
    "https://github.com/acme/skills/tree/main/a\\b",
    "https://github.com/acme/skills/tree/main/%00",
    "https://github.com/acme/skills/tree/main/%E0%A4%A",
    "https://github.com/acme/ski\nlls",
    `https://github.com/acme/skills/tree/${"x".repeat(1000)}`,
  ])("refuses %j", (raw) => {
    expect(read(raw)).toBe("Paste an address like https://github.com/owner/repository.");
  });

  it.each(["issues", "pull/7", "tree", "blob/main/README.md", "commit/abc"])("refuses a page that is no folder: %s", (page) => {
    expect(read(`https://github.com/acme/skills/${page}`)).toBe("Paste the address of a repository or of a folder in it.");
  });

  it("takes this instance's own GitHub and no other", () => {
    expect(read("https://git.acme.example/a/b", "https://git.acme.example")).toEqual(["a", "b"]);
    expect(read("https://github.com/a/b", "https://git.acme.example")).toContain("https://git.acme.example/owner/repository");
  });
});
