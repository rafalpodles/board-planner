import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withAuth } from "@/lib/middleware";
import { reviewQueue } from "@/lib/review-queue";

export const GET = withAuth(async (_request, { user, db }) => {
  await connectDB();
  return NextResponse.json(await reviewQueue(db, user));
});
