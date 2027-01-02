import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { stillUsedBy } from "@/lib/agent-label";
import { agentsWithSkill } from "@/lib/agent-skills";
import { connectDB } from "@/lib/db";
import { logInstanceAudit } from "@/lib/instanceAudit";
import { machineRefusal } from "@/lib/machine-refusal";
import { withAdmin, withAuth } from "@/lib/middleware";
import { readJsonBody } from "@/lib/request-body";
import { parseSkillDraft, SKILL_BODY_MAX_BYTES } from "@/lib/skill-rules";
import { deleteSkill, findSkill, skillSize, toApiSkill, updateSkill } from "@/lib/skills";

const notFound = () => NextResponse.json({ error: "Skill not found" }, { status: 404 });
const revisionRequired = () =>
  NextResponse.json({ error: "revision is required: the one the skill had when it was read" }, { status: 400 });

export const GET = withAuth(async (_request, { params, user, db }) => {
  await connectDB();
  const skill = await findSkill(db, (await params).skillId);
  return skill ? NextResponse.json(await toApiSkill(db, skill, user.role === "admin" && !user.viaMachineCredential)) : notFound();
});

export const PUT = withAdmin(async (request, { params, user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  await connectDB();
  const { skillId } = await params;
  const read = await readJsonBody<{ revision: number }>(request, SKILL_BODY_MAX_BYTES);
  if (!read.ok) return read.response;
  const { revision } = read.value;
  if (!Number.isInteger(revision)) return revisionRequired();
  const parsed = parseSkillDraft(read.value);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const written = await updateSkill(db, skillId, user._id, revision, parsed.draft);
  if (!written.ok) return NextResponse.json({ error: written.error }, { status: written.status });
  if (written.changes.length > 0) {
    await logInstanceAudit(db, {
      action: "skill_updated",
      user: user._id,
      actorUsername: user.username,
      target: written.skill.name,
      detail: written.changes.join("; "),
    });
  }
  return NextResponse.json(await toApiSkill(db, written.skill));
});

export const DELETE = withAdmin(async (request, { params, user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  await connectDB();
  const { skillId } = await params;
  const read = await readJsonBody<{ revision: number }>(request);
  if (!read.ok) return read.response;
  const { revision } = read.value;
  if (!Number.isInteger(revision)) return revisionRequired();

  const users = isValidObjectId(skillId) ? await agentsWithSkill(db, skillId) : [];
  if (users.length > 0) return NextResponse.json({ error: stillUsedBy(users, String(user._id)) }, { status: 409 });

  const removed = await deleteSkill(db, skillId, revision);
  if (!removed.ok) return NextResponse.json({ error: removed.error }, { status: removed.status });
  await logInstanceAudit(db, {
    action: "skill_deleted",
    user: user._id,
    actorUsername: user.username,
    target: removed.skill.name,
    detail: skillSize(removed.skill),
  });
  return NextResponse.json({ ok: true });
});
