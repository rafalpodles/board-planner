import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { parseBoardRule } from "@/lib/board-rule-text";
import { addBoardRule, boardRules, rulesWithWorkers } from "@/lib/board-rules";
import { machineRefusal } from "@/lib/machine-refusal";
import { withProjectPermission } from "@/lib/middleware";
import { logProjectAudit } from "@/lib/projectAudit";
import { readAuthenticatedJsonBody } from "@/lib/request-body";

export const GET = withProjectPermission("project.read", async (_request, { params, db }) => {
  const { projectId } = await params;
  await connectDB();
  const rules = await boardRules(db, projectId);
  return rules ? NextResponse.json(await rulesWithWorkers(db, projectId, rules)) : NextResponse.json({ error: "Project not found" }, { status: 404 });
});

export const POST = withProjectPermission("agent.manage", async (request, { params, user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  const { projectId } = await params;
  await connectDB();
  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const rule = parseBoardRule(read.value.text);
  if (!rule.ok) return NextResponse.json({ error: rule.error }, { status: 400 });

  const added = await addBoardRule(db, projectId, user._id, rule.text);
  if (!added.ok) return NextResponse.json({ error: added.error }, { status: added.status });
  await logProjectAudit(db, projectId, user._id, "board_rule_added", added.changed);
  return NextResponse.json(await rulesWithWorkers(db, projectId, added.rules), { status: 201 });
});
