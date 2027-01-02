import { NextResponse } from "next/server";
import { agentCount } from "@/lib/agent-skills";
import { connectDB } from "@/lib/db";
import { logInstanceAudit } from "@/lib/instanceAudit";
import { machineRefusal } from "@/lib/machine-refusal";
import { withAdmin } from "@/lib/middleware";
import { readJsonBody } from "@/lib/request-body";
import { sourceFailure } from "@/lib/skill-repository";
import { inShort, parseSkillDraft } from "@/lib/skill-rules";
import { parseShown, readShown, readUpdate } from "@/lib/skill-updates";
import { CHANGED_MEANWHILE, findSkill, toApiSkill, updateSkill } from "@/lib/skills";
import type { ScopedDb } from "@/lib/db-scope";
import type { ISkill } from "@/types";

const refusal = (error: string, status: number) => NextResponse.json({ error }, { status });
const changed = () => refusal("Somebody else changed this skill. Open it again.", 409);

async function installed(db: ScopedDb, skillId: string): Promise<ISkill | NextResponse> {
  const skill = await findSkill(db, skillId);
  if (!skill) return refusal("Skill not found", 404);
  return skill.source.kind === "github" ? skill : refusal("This skill does not follow GitHub", 409);
}

/** The newest version at the skill's source beside the stored one, to read before it is taken */
export const GET = withAdmin(async (_request, { params, user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  await connectDB();
  const skill = await installed(db, (await params).skillId);
  if (skill instanceof NextResponse) return skill;
  try {
    return NextResponse.json({ ...(await readUpdate(db.organisation, skill)), agents: await agentCount(db, String(skill._id)) });
  } catch (error) {
    const failure = sourceFailure(error);
    if (!failure) throw error;
    return refusal(failure.error, failure.status);
  }
});

/** Takes the version that was shown: the same commit, files and hashes, over the same stored version */
export const POST = withAdmin(async (request, { params, user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  await connectDB();
  const { skillId } = await params;
  const read = await readJsonBody<{ revision: number }>(request);
  if (!read.ok) return read.response;
  const { revision } = read.value;
  if (!Number.isInteger(revision)) return refusal("revision is required: the one the skill had when it was read", 400);
  const skill = await installed(db, skillId);
  if (skill instanceof NextResponse) return skill;
  if (skill.revision !== revision) return changed();

  let shown: Awaited<ReturnType<typeof readShown>>;
  try {
    shown = await readShown(db.organisation, skill.source, parseShown(read.value));
  } catch (error) {
    const failure = sourceFailure(error);
    if (!failure) throw error;
    return refusal(failure.error, failure.status);
  }
  const parsed = parseSkillDraft(shown.draft);
  if (!parsed.ok) return refusal(parsed.error, 400);
  const written = await updateSkill(db, skillId, user._id, revision, parsed.draft, shown.source);
  if (!written.ok) return written === CHANGED_MEANWHILE ? changed() : refusal(inShort(written.error), written.status);
  if (written.changes.length > 0) {
    await logInstanceAudit(db, {
      action: "skill_updated",
      user: user._id,
      actorUsername: user.username,
      target: written.skill.name,
      detail: written.changes.join("; "),
    });
  }
  return NextResponse.json(await toApiSkill(db, written.skill, true));
});
