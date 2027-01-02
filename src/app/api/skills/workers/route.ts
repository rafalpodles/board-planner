import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { machineRefusal } from "@/lib/machine-refusal";
import { withAuth } from "@/lib/middleware";
import { workersWithout } from "@/lib/outdated-workers";
import { SKILLS } from "@/lib/worker-capabilities";

// Whose machines a reader may learn of is the fleet's own rule; `own` is for a personal agent, which no other machine runs
export const GET = withAuth(async (request, { user, db }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  await connectDB();
  const everyones = user.role === "admin" && !new URL(request.url).searchParams.has("own");
  return NextResponse.json({ outdatedWorkers: await workersWithout(db, SKILLS, everyones ? {} : { owner: user._id }) });
});
