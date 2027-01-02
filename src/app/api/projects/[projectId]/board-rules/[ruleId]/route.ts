import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { connectDB } from "@/lib/db";
import { parseBoardRule } from "@/lib/board-rule-text";
import { changeBoardRule, removeBoardRule, rulesWithWorkers } from "@/lib/board-rules";
import { machineRefusal } from "@/lib/machine-refusal";
import { withProjectPermission } from "@/lib/middleware";
import { logProjectAudit } from "@/lib/projectAudit";
import { readAuthenticatedJsonBody } from "@/lib/request-body";

const noWas = () => NextResponse.json({ error: "was must be the rule's text as you read it" }, { status: 400 });
const noSuchRule = () => NextResponse.json({ error: "No such rule" }, { status: 404 });

export const PUT = withProjectPermission("agent.manage", async (request, { params, user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  const { projectId, ruleId } = await params;
  if (!isValidObjectId(ruleId)) return noSuchRule();
  await connectDB();
  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const { was } = read.value;
  if (typeof was !== "string") return noWas();
  const rule = parseBoardRule(read.value.text);
  if (!rule.ok) return NextResponse.json({ error: rule.error }, { status: 400 });

  const changed = await changeBoardRule(db, projectId, ruleId, user._id, was, rule.text);
  if (!changed.ok) return NextResponse.json({ error: changed.error }, { status: changed.status });
  await logProjectAudit(db, projectId, user._id, "board_rule_changed", changed.changed);
  return NextResponse.json(await rulesWithWorkers(db, projectId, changed.rules));
});

export const DELETE = withProjectPermission("agent.manage", async (request, { params, user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  const { projectId, ruleId } = await params;
  if (!isValidObjectId(ruleId)) return noSuchRule();
  await connectDB();
  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const { was } = read.value;
  if (typeof was !== "string") return noWas();

  const removed = await removeBoardRule(db, projectId, ruleId, was);
  if (!removed.ok) return NextResponse.json({ error: removed.error }, { status: removed.status });
  await logProjectAudit(db, projectId, user._id, "board_rule_removed", removed.changed);
  return NextResponse.json(await rulesWithWorkers(db, projectId, removed.rules));
});
