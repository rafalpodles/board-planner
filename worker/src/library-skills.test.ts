import { describe, expect, it } from "vitest";
import { parseLibrarySkills } from "./library-skills.js";
import { admitSkills } from "./skills.js";

const claimed = {
  id: "s1",
  name: "deploy",
  description: "How to deploy",
  source: { kind: "github", address: "https://github.com/acme/skills", ref: "main", path: "deploy", commit: "c".repeat(40) },
  revision: 3,
  files: [{ path: "SKILL.md", text: "zrób to\n" }, { path: "scripts/run.sh", text: "#!/bin/sh\n" }],
};

describe("the skills a claim hands over", () => {
  it("are read whole, with where they came from and their version, and may all be given", () => {
    const skills = parseLibrarySkills([claimed]);

    expect(skills).toEqual([
      {
        name: "deploy",
        description: "How to deploy",
        from: "skill library/deploy",
        chosen: true,
        origin: claimed.source,
        revision: 3,
        files: [{ path: "SKILL.md", content: Buffer.from("zrób to\n") }, { path: "scripts/run.sh", content: Buffer.from("#!/bin/sh\n") }],
      },
    ]);
    expect(admitSkills(skills)).toEqual({ skills, leftOut: [] });
  });

  it("are none from a server that sends none, and lose only what cannot be read", () => {
    for (const nothing of [undefined, null, "deploy", {}]) expect(parseLibrarySkills(nothing)).toEqual([]);
    expect(parseLibrarySkills([null, 7, { name: "x" }, { files: [] }, { ...claimed, source: null, revision: "3", files: [null, { path: "a" }, claimed.files[0]] }])).toMatchObject([
      { name: "deploy", origin: { kind: "manual", address: "", commit: "" }, files: [{ path: "SKILL.md" }] },
    ]);
  });
});
