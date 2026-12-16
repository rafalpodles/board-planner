import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { addField } from "@/lib/board-config/custom-fields";
import { respond } from "@/lib/board-config/respond";

export const GET = withProjectPermission("project.read", async (_request, { params, db }) => {
  const { projectId } = await params;
  await connectDB();

  const project = await db.Project.findById(projectId);
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  return NextResponse.json(project.customFields || []);
});

export const POST = withProjectPermission("field.edit", async (request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  return respond(await addField(db, projectId, user, read.value), 201);
});
