import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { withProjectPermission } from "@/lib/middleware";
import { readJournal } from "@/lib/run-journal";

export const GET = withProjectPermission("project.read", async (request, { params, db }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) return NextResponse.json({ error: "Invalid task id" }, { status: 400 });

  const asked = new URL(request.url).searchParams;
  const after = Number(asked.get("after") ?? 0);
  if (!Number.isSafeInteger(after) || after < 0) return NextResponse.json({ error: "after must be an entry's number" }, { status: 400 });

  const journal = await readJournal(db, projectId, taskId, { after, latest: asked.get("latest") === "1" });
  return journal ? NextResponse.json(journal) : NextResponse.json({ error: "Task not found" }, { status: 404 });
});
