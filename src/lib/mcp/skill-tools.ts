import { z } from "zod";
import { echo } from "@/lib/echo";
import { instructionsOf, SKILL_ENTRY_FILE, unusableSkill } from "@/lib/skill-rules";
import type { ApiSkillSummary } from "@/types";
import { strictInput } from "./strict-input";
import { clientFrom, json, type RegisterTool } from "./tool-kit";

const skillLine = ({ name, description, source, revision, files }: ApiSkillSummary) => ({
  name,
  description,
  source,
  version: revision,
  files: files.length,
});

export function findSkill(name: string, skills: ApiSkillSummary[]): ApiSkillSummary {
  const wanted = name.trim().toLowerCase();
  const found = skills.find((skill) => skill.name === wanted);
  if (!found) throw new Error(`No skill "${echo(name.trim())}" in the library. list_skills lists them.`);
  return found;
}

export function registerSkillTools(registerTool: RegisterTool): void {
  registerTool(
    "list_skills",
    {
      description:
        "The organisation's library of skills: instructions its administrators keep for one kind of work each. Gives the name, what " +
        "it is for, where it came from, its version and how many files it has. get_skill reads it. They are added and changed in the app.",
      inputSchema: strictInput({}),
    },
    async (_args, extra) => json((await clientFrom(extra).listSkills()).map(skillLine))
  );

  registerTool(
    "get_skill",
    {
      description:
        `One file of a skill in the library: ${SKILL_ENTRY_FILE}, which says what to do, unless you name another, and the names of ` +
        "them all. Read it before you start work it is for. What the person you work for asks wins over it.",
      inputSchema: strictInput({
        name: z.string().describe("The skill's name, from list_skills"),
        file: z.string().optional().describe(`Another of its files, as an earlier answer names it (default ${SKILL_ENTRY_FILE})`),
      }),
    },
    async ({ name, file }, extra) => {
      const client = clientFrom(extra);
      const skill = await client.getSkill(findSkill(name, await client.listSkills())._id);
      const unusable = unusableSkill(skill);
      if (unusable) throw new Error(unusable);
      const path = file?.trim() || SKILL_ENTRY_FILE;
      const wanted = skill.files.find((each) => each.path === path);
      if (!wanted) throw new Error(`${echo(skill.name)} has no file "${echo(path)}". It has: ${skill.files.map((each) => each.path).join(", ")}`);
      return json({ ...skillLine(skill), files: skill.files.map((each) => each.path), file: path, text: path === SKILL_ENTRY_FILE ? instructionsOf(wanted.text) : wanted.text });
    }
  );
}
