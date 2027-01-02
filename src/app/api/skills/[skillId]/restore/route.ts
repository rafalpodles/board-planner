import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { logInstanceAudit } from "@/lib/instanceAudit";
import { machineRefusal } from "@/lib/machine-refusal";
import { withAdmin } from "@/lib/middleware";
import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { CHANGED_MEANWHILE, restoreSkill, toApiSkill } from "@/lib/skills";

export const POST = withAdmin(async (request, { params, user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  await connectDB();
  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const { revision } = read.value ?? {};
  if (!Number.isInteger(revision)) {
    return NextResponse.json({ error: "revision is required: the one the skill had when it was read" }, { status: 400 });
  }
  const written = await restoreSkill(db, (await params).skillId, user._id, revision);
  if (!written.ok) {
    const error = written === CHANGED_MEANWHILE ? "Somebody else changed this skill. Open it again." : written.error;
    return NextResponse.json({ error }, { status: written.status });
  }
  await logInstanceAudit(db, {
    action: "skill_updated",
    user: user._id,
    actorUsername: user.username,
    target: written.skill.name,
    detail: written.changes.join("; "),
  });
  return NextResponse.json(await toApiSkill(db, written.skill, true));
});
