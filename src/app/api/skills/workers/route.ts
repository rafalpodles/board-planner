import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withAuth } from "@/lib/middleware";
import { workersWithout } from "@/lib/outdated-workers";
import { SKILLS } from "@/lib/worker-capabilities";

export const GET = withAuth(async (_request, { db }) => {
  await connectDB();
  return NextResponse.json({ outdatedWorkers: await workersWithout(db, SKILLS) });
});
