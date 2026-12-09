import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { columnIdsWithRole } from "@/lib/columns";
import { normalizeOptions } from "@/lib/custom-fields";
import { TASK_STATUSES } from "@/types";
import mongoose from "mongoose";
import { NOT_ARCHIVED } from "@/lib/task-archive";

const WEEK_MS = 7 * 86400000;
const WEEKS = 8;

export const GET = withProjectPermission("project.read", async (_request, { params, db }) => {
  const { projectId } = await params;
  await connectDB();

  const projectOid = new mongoose.Types.ObjectId(projectId);
  // One window definition for both the buckets and their labels, so a count can
  // never land under a week it does not belong to
  const now = Date.now();
  const weekStarts = Array.from({ length: WEEKS }, (_, i) => now - (WEEKS - i) * WEEK_MS);
  const since = new Date(weekStarts[0]);

  // Difficulty is an ordinary project field since CP-213. Reading the old column
  // here would report values frozen at the moment CP-214 removed the dual-write.
  const project = await db.Project.findById(projectId, "customFields columns").lean();
  const difficultyField = (project?.customFields || []).find(
    (f) => f.name.toLowerCase() === "difficulty"
  );
  // Columns are project-defined since BP-128, so "finished" is a role and not the id `done`.
  // A board that renamed or replaced its last column read 0 completed, 0% and an empty
  // velocity chart — three headline numbers, all of them silently wrong (BP-446).
  const doneIds = columnIdsWithRole(project, "done");
  // An option's stored value is its id, which survives a rename while `value` moves; and an
  // option minted by the editor since CP-211 carries `slug-xxxxxx`. Either reaches the chart
  // as a label nobody recognises unless it is resolved here (BP-447).
  // Through `normalizeOptions`, which every other reader of these options goes through: the field
  // is `Mixed` so that pre-CP-211 shapes survive, and a bare `{id}` or a plain string reaches here
  // intact. Mapping them by hand labelled those tasks the literal "undefined" — and merged two
  // such options into one bar with their counts added together.
  const difficultyLabels = new Map(
    normalizeOptions(difficultyField?.options as Parameters<typeof normalizeOptions>[0]).map(
      (o) => [o.id, o.value] as const
    )
  );
  const difficultyPath = difficultyField ? `$customFieldValues.${difficultyField._id}` : null;

  const [breakdowns, recentTasks, fieldUsage] = await Promise.all([
    db.Task.aggregate([
      { $match: { project: projectOid, ...NOT_ARCHIVED } },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          done: { $sum: { $cond: [{ $in: ["$status", doneIds] }, 1, 0] } },
          statusPairs: { $push: "$status" },
          categoryPairs: { $push: "$category" },
          ...(difficultyPath ? { difficultyPairs: { $push: difficultyPath } } : {}),
          assigneePairs: { $push: "$assignee" },
        },
      },
    ]),
    db.Task.find(
      {
        project: projectOid,
        ...NOT_ARCHIVED,
        $or: [
          { createdAt: { $gte: since } },
          { status: { $in: doneIds }, updatedAt: { $gte: since } },
        ],
      },
      "createdAt updatedAt status"
    ).lean(),
    // What "used by N tasks" costs before a field is deleted. $objectToArray keeps this
    // to operators MongoDB 4.4 has.
    db.Task.aggregate([
      { $match: { project: projectOid } },
      { $project: { pairs: { $objectToArray: { $ifNull: ["$customFieldValues", {}] } } } },
      { $unwind: "$pairs" },
      { $match: { "pairs.v": { $nin: [null, "", []] } } },
      { $group: { _id: "$pairs.k", count: { $sum: 1 } } },
    ]),
  ]);

  const customFieldUsage: Record<string, number> = {};
  for (const row of fieldUsage as { _id: string; count: number }[]) {
    customFieldUsage[row._id] = row.count;
  }

  const data = breakdowns[0] || { total: 0, done: 0, statusPairs: [], categoryPairs: [], difficultyPairs: [], assigneePairs: [] };

  // Count breakdowns from arrays
  const statusBreakdown: Record<string, number> = {};
  for (const s of TASK_STATUSES) statusBreakdown[s] = 0;
  for (const s of data.statusPairs) statusBreakdown[s] = (statusBreakdown[s] || 0) + 1;

  const categoryBreakdown: Record<string, number> = {};
  for (const c of data.categoryPairs) categoryBreakdown[c] = (categoryBreakdown[c] || 0) + 1;

  // A project that renamed or removed the field has no split to show, which the
  // chart renders as its empty state rather than as zeroes
  const difficultyBreakdown: Record<string, number> = {};
  for (const d of data.difficultyPairs || []) {
    if (d === null || d === undefined || d === "") continue;
    // Falls back to the stored id: an option deleted from the field still labels its tasks
    // with something a reader can act on rather than dropping them off the chart
    const label = difficultyLabels.get(String(d)) ?? String(d);
    difficultyBreakdown[label] = (difficultyBreakdown[label] || 0) + 1;
  }

  // assigneePairs is already in hand, so names are the only thing still missing
  const assigneeCounts = new Map<string, number>();
  for (const assignee of data.assigneePairs) {
    const id = assignee ? assignee.toString() : "";
    assigneeCounts.set(id, (assigneeCounts.get(id) || 0) + 1);
  }
  const assigneeIds = [...assigneeCounts.keys()].filter(Boolean);
  const users = assigneeIds.length
    ? await db.User.find({ _id: { $in: assigneeIds } }, "fullName username").lean()
    : [];
  const nameById = new Map(
    users.map((u) => [u._id.toString(), u.fullName || u.username])
  );

  const assigneeBreakdown: Record<string, number> = {};
  for (const [id, count] of assigneeCounts) {
    const name = id ? nameById.get(id) || "Unknown" : "Unassigned";
    assigneeBreakdown[name] = (assigneeBreakdown[name] || 0) + count;
  }

  const weekIndexOf = (date: Date | undefined): number => {
    if (!date) return -1;
    const index = Math.floor((date.getTime() - weekStarts[0]) / WEEK_MS);
    if (index < 0) return -1;
    // The newest window is closed at the top, so a timestamp at or slightly past
    // `now` — clock skew between the database and this process — still counts
    return Math.min(index, WEEKS - 1);
  };

  const createdPerWeek = new Array(WEEKS).fill(0);
  const completedPerWeek = new Array(WEEKS).fill(0);
  for (const task of recentTasks) {
    const createdIndex = weekIndexOf(task.createdAt);
    if (createdIndex >= 0) createdPerWeek[createdIndex]++;
    if (doneIds.includes(task.status)) {
      const completedIndex = weekIndexOf(task.updatedAt);
      if (completedIndex >= 0) completedPerWeek[completedIndex]++;
    }
  }

  const velocity: { week: string; count: number }[] = [];
  const createdOverTime: { week: string; created: number; completed: number }[] = [];
  for (let i = 0; i < WEEKS; i++) {
    const weekStart = new Date(weekStarts[i]);
    const label = `${weekStart.getMonth() + 1}/${weekStart.getDate()}`;
    velocity.push({ week: label, count: completedPerWeek[i] });
    createdOverTime.push({
      week: label,
      created: createdPerWeek[i],
      completed: completedPerWeek[i],
    });
  }

  return NextResponse.json({
    total: data.total,
    done: data.done,
    statusBreakdown,
    categoryBreakdown,
    assigneeBreakdown,
    difficultyBreakdown,
    velocity,
    createdOverTime,
    customFieldUsage,
  });
});
