import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withAuth } from "@/lib/middleware";
import { accessibleProjectIds, check } from "@/lib/grants";
import { compositionRefusal, toApiAgent, visibleAgents } from "@/lib/agent-service";
import { normaliseComposition } from "@/lib/agent-rules";
import { chosenSkills } from "@/lib/agent-skills";
import { AgentComposition } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";

// The editor shows these before you save, but the editor is not the only way in.
async function refusalFor(db: ScopedDb, composition: AgentComposition) {
  const refusal = await compositionRefusal(db, composition);
  return refusal ? NextResponse.json(refusal, { status: 400 }) : null;
}

export const GET = withAuth(async (_request, { user, db }) => {
  await connectDB();

  // null means every project, which is what an instance admin gets
  const scoped = await accessibleProjectIds(db, user);
  const projectIds =
    scoped ?? (await db.Project.find({}, "_id").lean()).map((p) => String(p._id));

  const agents = await visibleAgents(db, user, projectIds);
  return NextResponse.json(agents.map((a) => toApiAgent(a as never)));
});

export const POST = withAuth(async (request, { user, db }) => {
  await connectDB();
  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.value;

  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) return NextResponse.json({ error: "A name is required" }, { status: 400 });

  const projectId = typeof body.projectId === "string" ? body.projectId : "";
  if (projectId) {
    // A project agent runs on that project's repository, so authoring one is an administrative act
    // on the project rather than something any member may do.
    if (!(await check(db, user, projectId, "agent.manage"))) {
      return NextResponse.json(
        { error: "Your role on this board does not let you add an agent to it" },
        { status: 403 }
      );
    }
  }

  if (body.followUp !== undefined && typeof body.followUp !== "boolean") {
    return NextResponse.json({ error: "followUp must be true or false" }, { status: 400 });
  }
  const composition = normaliseComposition(body.composition);
  const refusal = await refusalFor(db, composition);
  if (refusal) return refusal;
  const skills = await chosenSkills(db, body.skills ?? []);
  if ("error" in skills) return NextResponse.json({ error: skills.error }, { status: 400 });

  const agent = await db.Agent.create({
    name,
    description: typeof body.description === "string" ? body.description.trim() : "",
    scope: projectId ? "project" : "user",
    owner: projectId ? null : user._id,
    project: projectId || null,
    composition,
    skills: skills.ids,
    followUp: body.followUp === true,
    builtIn: false,
  });

  const created = await db.Agent.findById(agent._id).populate("project", "name key").lean();
  return NextResponse.json(toApiAgent(created as never), { status: 201 });
});
