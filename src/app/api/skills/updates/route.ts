import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { machineRefusal } from "@/lib/machine-refusal";
import { withAdmin } from "@/lib/middleware";
import { sourceFailure } from "@/lib/skill-repository";
import { checkSkills } from "@/lib/skill-updates";
import { installedSkills } from "@/lib/skills";

/** Asks GitHub which installed skills have other text there now. Nothing is kept or changed. */
export const POST = withAdmin(async (_request, { user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  await connectDB();
  try {
    return NextResponse.json({ checks: await checkSkills(db.organisation, await installedSkills(db)) });
  } catch (error) {
    const failure = sourceFailure(error);
    if (!failure) throw error;
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
});
