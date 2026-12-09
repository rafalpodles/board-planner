import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { NextResponse } from "next/server";
import { COMMENT_BODY_MAX_LENGTH, COMMENT_BODY_RULE } from "@/lib/identifiers";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { logActivity } from "@/lib/activity";
import { provenanceFields } from "@/lib/activity-source";
import { releaseUploads, uploadIdsIn } from "@/lib/upload-cleanup";

export const PUT = withProjectPermission("task.comment", async (request, { params, user, db }) => {
  const { projectId, taskId, commentId } = await params;
  await connectDB();

  const task = await db.Task.findOne({ _id: taskId, project: projectId });
  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  const comment = await db.Comment.findOne({ _id: commentId, task: taskId });
  if (!comment) {
    return NextResponse.json({ error: "Comment not found" }, { status: 404 });
  }

  if (comment.author.toString() !== user._id.toString()) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const { body } = read.value;
  if (!body || typeof body !== "string" || !body.trim()) {
    return NextResponse.json(
      { error: "Comment body is required" },
      { status: 400 }
    );
  }

  if (body.trim().length > COMMENT_BODY_MAX_LENGTH) {
    return NextResponse.json({ error: COMMENT_BODY_RULE }, { status: 400 });
  }

  const edit = provenanceFields();
  comment.body = body.trim();
  comment.editedSource = edit.source;
  comment.editedSourceDetail = edit.sourceDetail;
  await comment.save();

  const populated = await db.Comment.findById(comment._id).populate({
    path: "author",
    select: "username fullName",
  });

  await logActivity(db, projectId, taskId, user._id, "comment_edited");

  return NextResponse.json(populated);
});

const ALLOWED_EMOJIS = ["👍", "👎", "❤️", "👀", "🎉", "😄"];

export const PATCH = withProjectPermission("task.comment", async (request, { params, user, db }) => {
  const { projectId, taskId, commentId } = await params;
  await connectDB();

  const task = await db.Task.findOne({ _id: taskId, project: projectId });
  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  const comment = await db.Comment.findOne({ _id: commentId, task: taskId });
  if (!comment) {
    return NextResponse.json({ error: "Comment not found" }, { status: 404 });
  }

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const { emoji } = read.value;
  if (!emoji || !ALLOWED_EMOJIS.includes(emoji)) {
    return NextResponse.json({ error: "Invalid emoji" }, { status: 400 });
  }

  const userId = user._id.toString();
  const existing = comment.reactions.findIndex(
    (r) => r.emoji === emoji && r.user.toString() === userId
  );

  if (existing >= 0) {
    comment.reactions.splice(existing, 1);
  } else {
    comment.reactions.push({ emoji, user: user._id });
  }

  await comment.save();

  const populated = await db.Comment.findById(comment._id)
    .populate("author", "username fullName")
    .populate("reactions.user", "username fullName");

  return NextResponse.json(populated);
});

export const DELETE = withProjectPermission("task.comment", async (_request, { params, user, db }) => {
  const { projectId, taskId, commentId } = await params;
  await connectDB();

  const task = await db.Task.findOne({ _id: taskId, project: projectId });
  if (!task) {
    return NextResponse.json({ error: "Task not found" }, { status: 404 });
  }

  const comment = await db.Comment.findOne({ _id: commentId, task: taskId });
  if (!comment) {
    return NextResponse.json({ error: "Comment not found" }, { status: 404 });
  }

  if (comment.author.toString() !== user._id.toString()) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  await comment.deleteOne();
  await releaseUploads(db, projectId, uploadIdsIn(comment.body));

  await logActivity(db, projectId, taskId, user._id, "comment_deleted");

  return NextResponse.json({ message: "Comment deleted" });
});
