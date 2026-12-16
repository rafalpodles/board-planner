import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { addCategory, deleteCategory, updateCategory } from "@/lib/board-config/categories";
import { respond } from "@/lib/board-config/respond";

export const POST = withProjectPermission("category.edit", async (request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  return respond(await addCategory(db, projectId, user, read.value), 201);
});

export const PATCH = withProjectPermission("category.edit", async (request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  return respond(await updateCategory(db, projectId, user, read.value));
});

export const DELETE = withProjectPermission("category.delete", async (request, { params, user, db }) => {
  const { projectId } = await params;
  await connectDB();

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  return respond(await deleteCategory(db, projectId, user, read.value.name));
});
