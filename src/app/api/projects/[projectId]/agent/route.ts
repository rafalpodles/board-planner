import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { withProjectPermission } from "@/lib/middleware";
import { check } from "@/lib/grants";
import { isRunnable, normaliseComposition } from "@/lib/agent-rules";
import { logProjectAudit } from "@/lib/projectAudit";
import { auditValue } from "@/lib/settings-audit";

// Its own route rather than a field on the worker policy: policy travels in the assignment payload
// and this does not. Since BP-358 it does
// not ride the claim either: the task's own agent is the only thing a claim resolves, and this is
// the agent the task picker offers first.
export const PUT = withProjectPermission("project.read", async (request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  if (!(await check(db, user, projectId, "project.settings"))) {
    return NextResponse.json({ error: "Your role on this board does not let you change its default agent" }, { status: 403 });
  }

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.value;
  const raw = (body as { agentId?: unknown }).agentId;
  // Absent, null, or the wrong type is a malformed request and not a request to clear. Coercing
  // it to "" made `{}` and a typo'd key answer 200 and null the field — "did not say" and
  // "asked to clear" cannot be the same wire message on a route an API token can reach.
  if (typeof raw !== "string") {
    return NextResponse.json({ error: "agentId is required" }, { status: 400 });
  }
  const agentId = raw;

  // The empty string, and only that, clears it. A default that could be set and never unset left
  // a project stuck with a suggestion it had outgrown, and the picker with no way back (BP-458).
  if (!agentId) {
    await setDefaultAgent(db, projectId, null, String(user._id));
    return NextResponse.json({ ok: true });
  }

  const agent = await db.Agent.findById(agentId, "name scope project composition").lean();
  if (!agent) return NextResponse.json({ error: "No such agent" }, { status: 404 });
  if (agent.scope === "project" && String(agent.project) !== String(projectId)) {
    return NextResponse.json({ error: "That agent belongs to another project" }, { status: 400 });
  }
  if (agent.scope === "user") {
    return NextResponse.json(
      { error: "A personal agent cannot be a project's default" },
      { status: 400 }
    );
  }

  if (!isRunnable(normaliseComposition(agent.composition))) {
    return NextResponse.json(
      { error: "That agent has nothing in it yet, so offering it first would suggest one that cannot run" },
      { status: 400 }
    );
  }

  await setDefaultAgent(db, projectId, { id: agentId, name: agent.name }, String(user._id));
  return NextResponse.json({ ok: true });
});

async function setDefaultAgent(
  db: ScopedDb,
  projectId: string,
  next: { id: string; name: string } | null,
  userId: string
): Promise<void> {
  const before = await db.Project.findOneAndUpdate(
    { _id: projectId },
    { $set: { "worker.agent": next ? next.id : null } },
    { returnDocument: "before", projection: { "worker.agent": 1 } }
  ).lean<{ worker?: { agent?: unknown } } | null>();

  const previousId = before?.worker?.agent ? String(before.worker.agent) : "";
  if (!before || previousId === (next?.id.toLowerCase() ?? "")) return;

  // After the write, so a failed read costs the name and never the entry or the response
  const previous = previousId
    ? await db.Agent.findById(previousId, "name")
        .lean()
        .catch(() => ({ name: `agent ${previousId}` }))
    : null;
  const was = previousId ? (previous?.name ?? "a deleted agent") : "";
  logProjectAudit(
    db,
    projectId,
    userId,
    "settings_updated",
    `Default agent: ${auditValue(was)} → ${auditValue(next?.name)}`
  );
}
