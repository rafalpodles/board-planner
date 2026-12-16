import { NextResponse } from "next/server";
import { canonicalObjectId } from "@/lib/object-id";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { addFieldOption } from "@/lib/board-config/custom-fields";
import { respond } from "@/lib/board-config/respond";

export const POST = withProjectPermission("field.edit", async (request, { params, user, db }) => {
  const { projectId, fieldId } = await params;
  await connectDB();

  if (!canonicalObjectId(fieldId)) return NextResponse.json({ error: "Field not found" }, { status: 404 });
  const body = (await request.json().catch(() => null)) as { value?: unknown; color?: unknown } | null;
  return respond(await addFieldOption(db, projectId, user, fieldId, body), 201);
});
