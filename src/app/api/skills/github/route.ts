import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { machineRefusal } from "@/lib/machine-refusal";
import { withAdmin } from "@/lib/middleware";
import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { lookForSkills, sourceFailure, type Look } from "@/lib/skill-repository";
import { ALREADY_THERE, libraryUse } from "@/lib/skills";
import type { FoundSkills } from "@/types";

/** What a public repository has to add. Nothing is kept. */
export const POST = withAdmin(async (request, { user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  const read = await readAuthenticatedJsonBody<{ address?: unknown } | null>(request);
  if (!read.ok) return read.response;

  let look: Look;
  try {
    look = await lookForSkills(db.organisation, read.value?.address);
  } catch (error) {
    const failure = sourceFailure(error);
    if (!failure) throw error;
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
  await connectDB();
  const { names, skills, bytes } = await libraryUse(db);
  const found: FoundSkills = {
    ...look,
    skills: look.skills.map((skill) => (names.has(skill.name) ? { ...skill, problem: ALREADY_THERE } : skill)),
    library: { skills, bytes },
  };
  return NextResponse.json(found);
});
