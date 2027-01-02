import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { logInstanceAudit } from "@/lib/instanceAudit";
import { machineRefusal } from "@/lib/machine-refusal";
import { withAdmin } from "@/lib/middleware";
import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { readPlace, skillsAt, SkillSourceRefused, sourceFailure } from "@/lib/skill-repository";
import { inShort, LIBRARY_MAX_SKILLS, parseSkillDraft } from "@/lib/skill-rules";
import { ALREADY_THERE, createSkill } from "@/lib/skills";
import type { SkillAddResult } from "@/types";

/** Adds the chosen skills at the commit the person read, each on its own: one refused stops no other */
export const POST = withAdmin(async (request, { user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  const read = await readAuthenticatedJsonBody<{ paths?: unknown } | null>(request);
  if (!read.ok) return read.response;
  const paths = read.value?.paths;
  if (!Array.isArray(paths) || paths.length === 0 || paths.length > LIBRARY_MAX_SKILLS || !paths.every((path) => typeof path === "string")) {
    return NextResponse.json({ error: `Choose the skills to add, at most ${LIBRARY_MAX_SKILLS}` }, { status: 400 });
  }

  const results: SkillAddResult[] = [];
  try {
    const { repository, place } = readPlace(read.value);
    const readSkill = await skillsAt(db.organisation, repository, place);
    await connectDB();
    for (const path of new Set<string>(paths)) {
      try {
        const parsed = parseSkillDraft(await readSkill(path));
        if (!parsed.ok) throw new SkillSourceRefused(400, parsed.error);
        const { address, ref, commit } = place;
        const written = await createSkill(db, user._id, parsed.draft, { kind: "github", address, ref, path, commit });
        if (!written.ok) throw new SkillSourceRefused(written.status, written.status === 409 ? ALREADY_THERE : inShort(written.error));
        await logInstanceAudit(db, {
          action: "skill_created",
          user: user._id,
          actorUsername: user.username,
          target: written.skill.name,
          detail: written.changes.join("; "),
        });
        results.push({ path, added: true });
      } catch (error) {
        const failure = sourceFailure(error);
        if (!failure) throw error;
        results.push({ path, added: false, error: failure.error });
        // GitHub itself said no: the next ones would only wait for the same answer
        if (!(error instanceof SkillSourceRefused)) break;
      }
    }
  } catch (error) {
    const failure = sourceFailure(error);
    if (!failure) throw error;
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
  return NextResponse.json({ results });
});
