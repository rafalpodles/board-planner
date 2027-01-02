import { isValidObjectId, Types } from "mongoose";
import type { ScopedDb } from "./db-scope";
import type { NamedAgent } from "./agent-label";
import type { ClaimedSkill, ISkill } from "@/types";

/** The skills an agent is to have, or why it may not. Any number of them fits a claim, since the library itself is limited. */
export async function chosenSkills(db: ScopedDb, raw: unknown): Promise<{ ids: Types.ObjectId[] } | { error: string }> {
  if (!Array.isArray(raw) || !raw.every((id) => typeof id === "string" && isValidObjectId(id))) return { error: "skills must be a list of skill ids" };
  const ids = [...new Set(raw.map((id) => String(new Types.ObjectId(id as string))))];
  if (ids.length !== raw.length) return { error: "A skill is chosen twice" };
  const known = await db.Skill.countDocuments({ _id: { $in: ids } });
  if (known !== ids.length) return { error: "A chosen skill is no longer in the library. Remove it." };
  return { ids: ids.map((id) => new Types.ObjectId(id)) };
}

/** As they are now, in the order they were chosen */
export async function claimedSkills(db: ScopedDb, ids: readonly Types.ObjectId[]): Promise<ClaimedSkill[]> {
  if (ids.length === 0) return [];
  const rows = await db.Skill.find({ _id: { $in: ids } }, "name description source revision files").lean<ISkill[]>();
  const byId = new Map(rows.map((row) => [String(row._id), row]));
  return ids.flatMap((id) => {
    const skill = byId.get(String(id));
    if (!skill) return [];
    const { name, description, source, revision, files } = skill;
    return [{ id: String(id), name, description, source, revision, files: files.map(({ path, text }) => ({ path, text })) }];
  });
}

export const agentCount = (db: ScopedDb, skillId: string): Promise<number> => db.Agent.countDocuments({ skills: skillId });

export async function agentsWithSkill(db: ScopedDb, skillId: string) {
  return db.Agent.find({ skills: skillId }, "name scope owner")
    .sort({ name: 1 })
    .populate<{ owner: NamedAgent["owner"] }>("owner", "username")
    .lean();
}
