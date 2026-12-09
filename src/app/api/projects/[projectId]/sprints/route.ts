import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { checkSprintFields } from "@/lib/sprint-fields";
import { NextResponse } from "next/server";
import mongoose from "mongoose";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { columnIdsWithRole } from "@/lib/columns";
import { isObjectIdSegment } from "@/lib/urls";
import { NOT_ARCHIVED } from "@/lib/task-archive";

export const GET = withProjectPermission("project.read", async (_request, { params, db }) => {
  const { projectId } = await params;
  await connectDB();

  const sprints = await db.Sprint.find({ project: projectId })
    .sort({ startDate: -1 })
    .lean();

  // Attach task counts
  const sprintIds = sprints.map((s) => s._id);
  if (sprintIds.length === 0) return NextResponse.json([]);

  // Resolved once for the whole list rather than per sprint: every sprint here belongs to the same
  // project, so they share a board
  const project = await db.Project.findById(projectId, "columns estimateFieldId").lean();
  const doneIds = columnIdsWithRole(project, "done");
  const estimateFieldId = project?.estimateFieldId || "";
  // This pipeline runs on the board's poll, so one legacy value must not be able to throw and
  // take the poll down with it (onError) — and a bare $sum would instead silently ignore a
  // value stored as a string and produce a total that looks right and is wrong (onNull covers
  // the same case for a task that never got a value at all). The schema doesn't constrain this
  // field, so a non-hex value is treated as no designation rather than trusted into the $convert
  // path, where a leading "$" would parse as an operator and throw before onError ever applies.
  const estimate = estimateFieldId && isObjectIdSegment(estimateFieldId)
    ? {
        $convert: {
          input: `$customFieldValues.${estimateFieldId}`,
          to: "double",
          onError: 0,
          onNull: 0,
        },
      }
    : null;

  const counts = await db.Task.aggregate([
    { $match: { project: new mongoose.Types.ObjectId(projectId), sprint: { $in: sprintIds }, ...NOT_ARCHIVED } },
    {
      $group: {
        _id: "$sprint",
        total: { $sum: 1 },
        done: { $sum: { $cond: [{ $in: ["$status", doneIds] }, 1, 0] } },
        ...(estimate
          ? {
              estimateTotal: { $sum: estimate },
              estimateDone: { $sum: { $cond: [{ $in: ["$status", doneIds] }, estimate, 0] } },
            }
          : {}),
      },
    },
  ]);

  const countMap = new Map(counts.map((c) => [String(c._id), c]));

  const result = sprints.map((s) => {
    const c = countMap.get(String(s._id));
    return {
      ...s,
      taskCount: c?.total || 0,
      doneCount: c?.done || 0,
      ...(estimate
        ? { estimateTotal: c?.estimateTotal || 0, estimateDone: c?.estimateDone || 0 }
        : {}),
    };
  });

  return NextResponse.json(result);
});

export const POST = withProjectPermission("sprint.edit", async (request, { params, db }) => {
  const { projectId } = await params;
  await connectDB();

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.value;

  if (!body.name || !body.startDate || !body.endDate) {
    return NextResponse.json(
      { error: "Name, startDate, and endDate are required" },
      { status: 400 }
    );
  }

  const checked = checkSprintFields({ ...body, goal: body.goal || undefined, status: body.status || undefined });
  if (!checked.ok) {
    return NextResponse.json({ error: checked.error }, { status: 400 });
  }
  const { updates } = checked;

  const sprint = await db.Sprint.create({
    project: projectId,
    name: updates.name,
    startDate: updates.startDate,
    endDate: updates.endDate,
    goal: updates.goal ?? "",
    status: updates.status ?? "planned",
  });

  return NextResponse.json(sprint, { status: 201 });
});
