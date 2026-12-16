import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { addColumn, replaceColumns } from "@/lib/board-config/columns";
import { respond } from "@/lib/board-config/respond";

export const GET = withProjectPermission("column.manage", async (_request, { params, db }) => {
  const { projectId } = await params;
  await connectDB();

  const project = await db.Project.findById(projectId, "columns");
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }
  return NextResponse.json(project.columns || []);
});

export const POST = withProjectPermission("column.manage", async (request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  const body = (await request.json().catch(() => null)) as
    | { label?: unknown; role?: unknown; color?: unknown }
    | null;
  return respond(await addColumn(db, projectId, user, body), 201);
});

export const PUT = withProjectPermission("column.manage", async (request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  return respond(await replaceColumns(db, projectId, user, read.value.columns));
});
