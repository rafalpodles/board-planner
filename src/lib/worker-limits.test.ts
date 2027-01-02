import { expect, it } from "vitest";
import { BOARD_RULE_MAX_LENGTH, BOARD_RULES_MAX } from "./board-rule-text";
import { AGENT_SKILLS_MAX_BYTES, LIBRARY_MAX_SKILLS, SKILL_DESCRIPTION_MAX, SKILL_ENTRY_FILE, SKILL_FILE_MAX_BYTES, SKILL_MAX_BYTES, SKILL_MAX_FILES, SKILL_NAME_MAX } from "./skill-rules";

const [SKILLS, RULES] = ["skills", "board-rules"].map((file) => `../../worker/src/${file}`);

it("hands a run whole what the library let somebody save", async () => {
  const { SKILL_ENTRY, SKILL_LIMITS } = await import(SKILLS);
  expect(SKILL_LIMITS).toMatchObject({ fileBytes: SKILL_FILE_MAX_BYTES, files: SKILL_MAX_FILES, skillBytes: SKILL_MAX_BYTES, chosenBytes: AGENT_SKILLS_MAX_BYTES });
  expect(SKILL_ENTRY).toBe(SKILL_ENTRY_FILE);
});

it.each(["約", "\u{1F600}"])("gives a run every skill the library may hold, with the longest descriptions of %s", async (letter) => {
  const { admitSkills } = await import(SKILLS);
  const skills = Array.from({ length: LIBRARY_MAX_SKILLS }, (_, n) => ({
    name: `${n}`.padStart(SKILL_NAME_MAX, "a"),
    description: letter.repeat(SKILL_DESCRIPTION_MAX / letter.length),
    from: "skill library",
    chosen: true,
    files: [{ path: SKILL_ENTRY_FILE, content: Buffer.from("x") }],
  }));

  expect(admitSkills(skills)).toMatchObject({ skills: { length: LIBRARY_MAX_SKILLS }, leftOut: [] });
});

it("tells a run every rule a board may have", async () => {
  const { MAX_RULE_CHARS, MAX_RULES } = await import(RULES);
  expect([MAX_RULES, MAX_RULE_CHARS]).toEqual([BOARD_RULES_MAX, BOARD_RULE_MAX_LENGTH]);
});
