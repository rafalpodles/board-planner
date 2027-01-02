import { isValidObjectId, Types } from "mongoose";
import type { ScopedDb } from "./db-scope";
import { agentLabel, type NamedAgent } from "./agent-label";
import { AGENT_SKILLS_MAX_BYTES, cannotBeUsed, instructionsOf, parseSkillDraft, SKILL_ENTRY_FILE } from "./skill-rules";
import { formatFileSize } from "./storage-size";
import type { ClaimedSkill, ISkill, Withheld } from "@/types";

const LIMIT = formatFileSize(AGENT_SKILLS_MAX_BYTES);

/** The skills an agent is to have, or why it may not */
export async function chosenSkills(db: ScopedDb, raw: unknown): Promise<{ ids: Types.ObjectId[] } | { error: string }> {
  if (!Array.isArray(raw) || !raw.every((id) => typeof id === "string" && isValidObjectId(id))) return { error: "skills must be a list of skill ids" };
  const ids = [...new Set(raw.map((id) => String(new Types.ObjectId(id as string))))];
  if (ids.length !== raw.length) return { error: "A skill is chosen twice" };
  const chosen = ids.map((id) => new Types.ObjectId(id));
  const known = await db.Skill.aggregate<{ bytes: number }>([
    { $match: { _id: { $in: chosen } } },
    { $project: { bytes: { $sum: { $map: { input: "$files", as: "file", in: { $strLenBytes: "$$file.text" } } } } } },
  ]);
  if (known.length !== ids.length) return { error: "A chosen skill is no longer in the library. Remove it." };
  const bytes = known.reduce((total, skill) => total + skill.bytes, 0);
  if (bytes > AGENT_SKILLS_MAX_BYTES) return { error: `An agent's skills may take at most ${LIMIT}. These take ${formatFileSize(bytes)}.` };
  for (const skill of await db.Skill.find({ _id: { $in: chosen } }, "name description files").lean<ISkill[]>()) {
    const parsed = parseSkillDraft(skill);
    if (!parsed.ok) return { error: cannotBeUsed(skill.name, parsed.error) };
  }
  return { ids: chosen };
}

/** As they are now, in the order they were chosen, and the names of those that break a rule made after they were */
export async function claimedSkills(db: ScopedDb, ids: readonly Types.ObjectId[]): Promise<{ skills: ClaimedSkill[]; skillsLeftOut: string[] }> {
  const rows = ids.length > 0 ? await db.Skill.find({ _id: { $in: ids } }, "name description source revision files").lean<ISkill[]>() : [];
  const byId = new Map(rows.map((row) => [String(row._id), row]));
  const skills: ClaimedSkill[] = [];
  const skillsLeftOut: string[] = [];
  for (const id of ids) {
    const row = byId.get(String(id));
    if (!row) continue;
    const parsed = parseSkillDraft(row);
    if (!parsed.ok) {
      skillsLeftOut.push(row.name);
      continue;
    }
    const { name, description, files } = parsed.draft;
    const given = files.map(({ path, text }) => ({ path, text: path === SKILL_ENTRY_FILE ? instructionsOf(text) : text }));
    skills.push({ id: String(id), name, description, source: row.source, revision: row.revision, files: given });
  }
  return { skills, skillsLeftOut };
}

// Its last few runs: a record can arrive after the task was claimed again
const WITHHELD_KEPT = 5;

/** What a run was not given, kept at its claim: when its record arrives, the agent may have other skills */
export async function keepWithheld(db: ScopedDb, taskId: string, runId: string, withheld: Withheld): Promise<void> {
  const { skillsUnsupported, skillsLeftOut, rulesUnsupported, rulesLeftOut } = withheld;
  if (!skillsUnsupported && !skillsLeftOut?.length && !rulesUnsupported && !rulesLeftOut) return;
  await db.Task.updateOne(
    { _id: taskId, "execution.runId": runId },
    { $push: { "execution.withheld": { $each: [{ runId, skillsUnsupported, skillsLeftOut, rulesUnsupported, rulesLeftOut }], $slice: -WITHHELD_KEPT } } },
    { timestamps: false }
  );
}

export const agentCount = (db: ScopedDb, skillId: string): Promise<number> => db.Agent.countDocuments({ skills: skillId });

export async function agentsWithSkill(db: ScopedDb, skillId: string) {
  return db.Agent.find({ skills: skillId }, "name scope owner skills")
    .sort({ name: 1 })
    .populate<{ owner: NamedAgent["owner"] }>("owner", "username")
    .lean();
}

/** Why a skill may not grow to these sizes: an agent that has it would be over its limit */
export async function outgrownAgent(db: ScopedDb, skillId: string, sizes: ReadonlyMap<string, number>, viewerId: string): Promise<string | null> {
  const agent = (await agentsWithSkill(db, skillId)).find(
    ({ skills = [] }) => skills.reduce((total, id) => total + (sizes.get(String(id)) ?? 0), 0) > AGENT_SKILLS_MAX_BYTES
  );
  return agent ? `Too large for ${agentLabel(agent, viewerId)}: an agent's skills may take at most ${LIMIT}` : null;
}
