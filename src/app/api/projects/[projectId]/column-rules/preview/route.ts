import { NextResponse } from "next/server";
import { parseColumnRules, RULE_PATHS } from "@/lib/column-rules";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { previewRules } from "@/lib/rule-preview";
import { isGitRefName } from "@/lib/worker-policy";

/** What these rules would make of the tasks in review, before anybody saves them. It writes nothing. */
export const POST = withProjectPermission("column.manage", async (request, { params, db }) => {
  const { projectId } = await params;
  await connectDB();
  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const { columnRules, baseBranch } = read.value;
  if (baseBranch !== undefined && !(typeof baseBranch === "string" && isGitRefName(baseBranch))) {
    return NextResponse.json({ error: "baseBranch must be the name of a branch" }, { status: 400 });
  }
  const stored = await db.Project.findById(projectId, `key categories githubToken gitlabToken ${RULE_PATHS}`).lean();
  if (!stored) return NextResponse.json({ error: "Project not found" }, { status: 404 });
  const parsed = parseColumnRules(columnRules, stored as never);
  if ("error" in parsed) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const worker = baseBranch === undefined ? stored.worker : { ...stored.worker, policy: { ...stored.worker?.policy, baseBranch } };
  return NextResponse.json(await previewRules(db, projectId, { ...stored, worker, columnRules: parsed.rules } as never));
});
