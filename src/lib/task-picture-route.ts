import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { connectDB } from "@/lib/db";
import { check } from "@/lib/grants";
import { resolveProjectId, withWorker } from "@/lib/middleware";
import { filesNamedBy, MAX_PICTURE_BYTES, readPicture } from "@/lib/task-pictures";

const RUN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FILE_ID = /^[0-9a-f]{24}$/i;

const notHeld = () => NextResponse.json({ error: "This machine does not hold that run of this task" }, { status: 403 });
// One answer for a file that is gone, one the task does not name and one of another board
const notFound = () => NextResponse.json({ error: "File not found" }, { status: 404 });

/** A picture of a task, for the machine running it and while it runs it. */
export const GET = withWorker(async (request, { params, worker, db }) => {
  if (!worker.enabled) return NextResponse.json({ error: "this worker may not run" }, { status: 403 });
  const { projectId: identifier, taskId, fileId } = await params;
  const runId = new URL(request.url).searchParams.get("runId") ?? "";
  if (!RUN_ID.test(runId) || !isValidObjectId(taskId)) return notHeld();
  await connectDB();

  const projectId = await resolveProjectId(db, identifier);
  const held =
    projectId &&
    (await db.Task.exists({ _id: taskId, project: projectId, "execution.workerId": String(worker._id), "execution.runId": runId }));
  if (!projectId || !held) return notHeld();

  const ownerId = (worker.owner as { _id?: unknown } | null)?._id ?? worker.owner;
  const owner = ownerId ? await db.User.findOne({ _id: String(ownerId), deactivatedAt: null }).select("role organisation").lean() : null;
  if (!owner || !(await check(db, owner, projectId, "project.read"))) {
    return NextResponse.json({ error: "This machine's owner may not read this board" }, { status: 403 });
  }

  if (!FILE_ID.test(fileId)) return notFound();
  const { files } = await filesNamedBy(db, { projectId, taskId });
  if (!files.some((file) => file.fileId === fileId.toLowerCase())) return notFound();

  const read = await readPicture(db, projectId, fileId);
  if (read.kind === "missing") return notFound();
  if (read.kind === "not-a-picture") {
    return NextResponse.json({ error: "Not a PNG, JPEG, GIF or WebP picture" }, { status: 415 });
  }
  if (read.kind === "too-large") {
    return NextResponse.json({ error: `Larger than ${MAX_PICTURE_BYTES / 1024 / 1024} MB` }, { status: 413 });
  }
  return new Response(new Uint8Array(read.bytes), {
    headers: {
      "Content-Type": read.type,
      "Content-Length": String(read.bytes.length),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "attachment",
    },
  });
});
