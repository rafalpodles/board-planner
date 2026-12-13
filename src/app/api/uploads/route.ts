import { NextResponse } from "next/server";
import { readFormBody } from "@/lib/request-body";
import { Readable } from "stream";
import { connectDB } from "@/lib/db";
import { withAuth, resolveProjectId } from "@/lib/middleware";
import { check } from "@/lib/grants";
import { organisationUploads } from "@/lib/upload-ownership";
import { storageLimitOf, storageLimitRefusal } from "@/lib/organisation-limits";

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB
// The whole multipart envelope, not the file: part headers, the boundary and the projectId field
// come to a few hundred bytes, so the slack is generous rather than tuned. Its job is to bound
// what the process allocates, which the file-size check below cannot do — that one runs after
// formData() has already materialised every part.
const MAX_UPLOAD_REQUEST_BYTES = MAX_FILE_SIZE + 64 * 1024;
const TOO_LARGE = "File too large. Maximum size is 5MB.";

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/svg+xml",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "text/html",
  "application/json",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

export const POST = withAuth(async (request, { user, db }) => {
  await connectDB();

  // Counted through, not just declared. The file.size check further down cannot be the bound:
  // it runs twenty-nine lines and several round trips after the body has been materialised, so
  // the 5 MB limit governs what reaches GridFS rather than what the process allocates — and a
  // request that simply omits Content-Length walked past a header check on its own.
  const read = await readFormBody(request, MAX_UPLOAD_REQUEST_BYTES, { drainRefused: true });
  if (!read.ok) {
    // Translated, not passed through: this refusal is read by somebody who has just dragged a file
    // in, and a byte count with no unit tells them nothing. The reader bounds the allocation; the
    // sentence is this route's job, because only this route knows what the request was.
    return read.reason === "too-large"
      ? NextResponse.json({ error: TOO_LARGE }, { status: 413 })
      : read.response;
  }
  const formData = read.value;
  const file = formData.get("file") as File | null;
  const projectId = String(formData.get("projectId") || "");

  if (!file) {
    return NextResponse.json({ error: "No file provided" }, { status: 400 });
  }

  // Recorded so the read side has an owner to check. Without it a file id is a bearer token for
  // anyone who guesses it.
  if (!projectId) {
    return NextResponse.json({ error: "projectId is required" }, { status: 400 });
  }
  // Callers hold a project key; grants are keyed on the id
  const project = await resolveProjectId(db, projectId);
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }
  // check() calls, not permissionsIn(): e2e/owner-gated-routes.ts reads every permissionsIn() as an owner gate
  if (
    !(await check(db, user, project, "task.edit")) &&
    !(await check(db, user, project, "task.edit.own")) &&
    !(await check(db, user, project, "task.edit.assigned")) &&
    !(await check(db, user, project, "task.create")) &&
    !(await check(db, user, project, "task.comment"))
  ) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  if (!ALLOWED_MIME_TYPES.has(file.type)) {
    return NextResponse.json(
      { error: `File type "${file.type}" is not allowed.` },
      { status: 400 }
    );
  }

  if (file.size > MAX_FILE_SIZE) {
    return NextResponse.json(
      { error: TOO_LARGE },
      { status: 413 }
    );
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const uploads = organisationUploads(db);
  if (!uploads) {
    return NextResponse.json(
      { error: "Database not connected" },
      { status: 500 }
    );
  }
  const overStorage = storageLimitRefusal(await uploads.bytesStored(), file.size, await storageLimitOf(db));
  if (overStorage) return overStorage;

  const uploadStream = uploads.upload(file.name, {
    contentType: file.type,
    originalName: file.name,
    size: file.size,
    project: project,
    uploadedBy: String(user._id),
  });

  await new Promise<void>((resolve, reject) => {
    const readable = Readable.from(buffer);
    readable.pipe(uploadStream);
    uploadStream.on("finish", resolve);
    uploadStream.on("error", reject);
  });

  const fileId = uploadStream.id.toString();
  const isImage = file.type.startsWith("image/");

  return NextResponse.json({
    fileId,
    fileName: file.name,
    contentType: file.type,
    size: file.size,
    url: `/api/uploads/${fileId}`,
    markdown: isImage
      ? `![${file.name}](/api/uploads/${fileId})`
      : `[${file.name}](/api/uploads/${fileId})`,
  });
});
