import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { escapeRegex } from "@/lib/github";

const MIN_QUERY = 2;
const MAX_RESULTS = 10;

export const GET = withProjectPermission("member.manage", async (request, { params, db }) => {
  const q = new URL(request.url).searchParams.get("q")?.trim() ?? "";
  if (q.length < MIN_QUERY) {
    return NextResponse.json([]);
  }

  const { projectId } = await params;
  await connectDB();

  const grants = await db.Grant.find({ objectType: "project", object: projectId })
    .select("subject")
    .lean();
  const grantedIds = grants.map((g) => g.subject);

  const pattern = new RegExp(escapeRegex(q), "i");
  const users = await db.User.find({
    kind: { $ne: "machine" },
    deactivatedAt: null,
    _id: { $nin: grantedIds },
    $or: [{ username: pattern }, { fullName: pattern }],
  })
    .select("username fullName")
    .sort({ username: 1 })
    .limit(MAX_RESULTS)
    .lean();

  return NextResponse.json(
    users.map((u) => ({ _id: String(u._id), username: u.username, fullName: u.fullName }))
  );
});
