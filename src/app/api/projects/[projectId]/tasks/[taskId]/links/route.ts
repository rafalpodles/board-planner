import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { connectDB } from "@/lib/db";
import { withTaskPermission } from "@/lib/middleware";
import { addTaskLink, removeTaskLink } from "@/lib/task-links";
import { taskVerdict } from "@/lib/task-permission";
import { DEPENDENCY_TYPES, DependencyType } from "@/types";

interface ParsedBody {
  targetTaskId: string;
  type: DependencyType;
}

async function parse(request: Request): Promise<ParsedBody | NextResponse> {
  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.value;
  // blockedByTaskId is the pre-CP-143 field name, still accepted
  const targetTaskId: unknown = body.taskId || body.blockedByTaskId;
  const type: DependencyType = body.type || "blocked_by";

  if (typeof targetTaskId !== "string" || !isValidObjectId(targetTaskId)) {
    return NextResponse.json({ error: "taskId is required" }, { status: 400 });
  }
  if (!DEPENDENCY_TYPES.includes(type)) {
    return NextResponse.json(
      { error: `type must be one of: ${DEPENDENCY_TYPES.join(", ")}` },
      { status: 400 }
    );
  }
  return { targetTaskId, type };
}

// Add a dependency. "blocked_by" lands in blockedBy (the relation that drives
// cycle detection); the rest go into the typed relations array.
export const POST = withTaskPermission("edit", async (request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  await connectDB();

  const parsed = await parse(request);
  if (parsed instanceof NextResponse) return parsed;
  if (parsed.type === "parent_of") {
    const child = await taskVerdict(db, user, projectId, parsed.targetTaskId, "edit");
    if (child.kind === "refused") {
      return NextResponse.json({ error: "Your role on this board does not let you change that task's parent." }, { status: 403 });
    }
  }

  const result = await addTaskLink(
    db,
    projectId,
    taskId,
    parsed.targetTaskId,
    parsed.type,
    String(user._id)
  );
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

  return NextResponse.json({ message: "Dependency added" });
});

// Remove a dependency of any kind
export const DELETE = withTaskPermission("edit", async (request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  await connectDB();

  const parsed = await parse(request);
  if (parsed instanceof NextResponse) return parsed;

  const result = await removeTaskLink(
    db,
    projectId,
    taskId,
    parsed.targetTaskId,
    parsed.type,
    String(user._id)
  );
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });

  return NextResponse.json({ message: "Dependency removed" });
});
