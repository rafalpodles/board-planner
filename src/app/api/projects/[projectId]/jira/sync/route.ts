import { NextResponse } from "next/server";
import { requireEntitlement, withProjectPermission } from "@/lib/middleware";
import { jira } from "@/ee/connectors/jira/definition";
import { jiraSyncState, syncProjectWithJira } from "@/ee/connectors/jira/sync";

export const GET = withProjectPermission(
  "integration.manage",
  requireEntitlement(jira.feature, async (_request, { params, db }) => NextResponse.json(await jiraSyncState(db, (await params).projectId)))
);

export const POST = withProjectPermission(
  "integration.manage",
  requireEntitlement(jira.feature, async (_request, { params, db }) => syncProjectWithJira(db, (await params).projectId))
);
