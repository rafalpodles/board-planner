import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { logInstanceAudit } from "@/lib/instanceAudit";
import { machineRefusal } from "@/lib/machine-refusal";
import { withAdmin, withAuth } from "@/lib/middleware";
import { readJsonBody } from "@/lib/request-body";
import { parseSkillDraft, SKILL_BODY_MAX_BYTES } from "@/lib/skill-rules";
import { createSkill, listSkills, toApiSkill } from "@/lib/skills";

export const GET = withAuth(async (_request, { db }) => {
  await connectDB();
  return NextResponse.json(await listSkills(db));
});

// An instance admin, as for a step: the text is written for an agent on somebody's machine (BP-345)
export const POST = withAdmin(async (request, { user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  await connectDB();
  const read = await readJsonBody<unknown>(request, SKILL_BODY_MAX_BYTES);
  if (!read.ok) return read.response;
  const parsed = parseSkillDraft(read.value);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const written = await createSkill(db, user._id, parsed.draft);
  if (!written.ok) return NextResponse.json({ error: written.error }, { status: written.status });
  await logInstanceAudit(db, {
    action: "skill_created",
    user: user._id,
    actorUsername: user.username,
    target: written.skill.name,
    detail: written.changes.join("; "),
  });
  return NextResponse.json(await toApiSkill(db, written.skill), { status: 201 });
});
