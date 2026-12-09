import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { assignableFilter, projectAudienceFilter } from "@/lib/grants";

// Everyone its editors may @mention, each marked with whether this board may hand them work: the same question
// decide() answers, asked as a query rather than as a filter over a list handed in. It replaces
// /api/users/list, which asked no question at all and gave every signed-in person the whole
// instance's roster.
//
// Machines are excluded: a worker identity is an author and an assignee, never someone a person
// picks from a list. Instance admins are included and hold no grant — leaving them out would take
// the only admin on a small instance out of every picker on it.
export const GET = withProjectPermission("project.read", async (_request, { params, db }) => {
  const { projectId } = await params;
  await connectDB();

  const people = { kind: { $ne: "machine" as const }, deactivatedAt: null };
  const [users, assignable] = await Promise.all([
    db.User.find({ ...(await projectAudienceFilter(db, projectId)), ...people }, "username fullName")
      .sort({ username: 1 })
      .lean(),
    db.User.find({ ...(await assignableFilter(db, projectId)), ...people }, "_id").lean(),
  ]);
  const canWork = new Set(assignable.map((u) => String(u._id)));

  return NextResponse.json(users.map((u) => ({ ...u, assignable: canWork.has(String(u._id)) })));
});
