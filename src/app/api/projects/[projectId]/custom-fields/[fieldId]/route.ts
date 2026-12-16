import { NextResponse } from "next/server";
import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { check } from "@/lib/grants";
import { deleteField, updateField } from "@/lib/board-config/custom-fields";
import { respond } from "@/lib/board-config/respond";
import { canonicalObjectId } from "@/lib/object-id";

export const PATCH = withProjectPermission("field.edit", async (request, { params, user, db }) => {
  const { projectId, fieldId } = await params;
  await connectDB();

  if (!canonicalObjectId(fieldId)) {
    return NextResponse.json({ error: "Field not found" }, { status: 404 });
  }
  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  return respond(
    await updateField(db, projectId, user, fieldId, read.value, () => check(db, user, projectId, "field.delete"))
  );
});

export const DELETE = withProjectPermission("field.delete", async (_request, { params, user, db }) => {
  const { projectId, fieldId } = await params;
  await connectDB();

  return respond(await deleteField(db, projectId, user, fieldId));
});
