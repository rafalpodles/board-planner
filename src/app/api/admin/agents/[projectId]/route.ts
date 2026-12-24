import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { connectDB } from "@/lib/db";
import { withAdmin } from "@/lib/middleware";
import { refuseModel } from "@/lib/model-check";
import { logProjectAudit } from "@/lib/projectAudit";
import { describeSettingsChanges } from "@/lib/settings-audit";
import { projectWriteImages } from "@/lib/project-write-images";
import { changedLine } from "@/lib/audit-readable";

const MAX_MODEL_LENGTH = 100;

// Deliberately narrow: this endpoint exists so an instance admin can govern
// agents, not as a second way to write arbitrary project config
export const PATCH = withAdmin(async (request, { params, user, db }) => {
  // A machine credential must not reach a kill switch. An unscoped admin API token keeps
  // role: "admin" and so passes withAdmin; the counterpart to this action is already gated
  // this way, and the asymmetry was the bug (BP-306).
  if (user.viaMachineCredential) {
    return NextResponse.json({ error: "Interactive admin session required" }, { status: 403 });
  }

  const { projectId } = await params;
  if (!isValidObjectId(projectId)) {
    return NextResponse.json({ error: "Invalid project id" }, { status: 400 });
  }

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.value;
  const updates: Record<string, unknown> = {};

  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") {
      return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
    }
    updates["pm.enabled"] = body.enabled;
  }

  if (body.lockedByInstance !== undefined) {
    if (typeof body.lockedByInstance !== "boolean") {
      return NextResponse.json({ error: "lockedByInstance must be a boolean" }, { status: 400 });
    }
    updates["pm.lockedByInstance"] = body.lockedByInstance;
  }

  if (body.model !== undefined) {
    if (typeof body.model !== "string" || body.model.length > MAX_MODEL_LENGTH) {
      return NextResponse.json(
        { error: `model must be a string up to ${MAX_MODEL_LENGTH} chars` },
        { status: 400 }
      );
    }
    const refused = await refuseModel(db, body.model);
    if (refused) return NextResponse.json({ error: refused }, { status: 400 });
    updates["pm.model"] = body.model.trim();
  }

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: "Nothing to update" }, { status: 400 });
  }

  await connectDB();
  const beforeImage = await db.Project.findByIdAndUpdate(projectId, { $set: updates }, {
    returnDocument: "before",
  }).lean();
  if (!beforeImage) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }
  let project: {
    _id: unknown;
    key?: string;
    pm?: { enabled?: unknown; lockedByInstance?: unknown; model?: unknown };
  } = {
    ...beforeImage,
    pm: {
      ...beforeImage.pm,
      ...Object.fromEntries(
        Object.entries(updates).map(([key, value]) => [key.slice("pm.".length), value])
      ),
    },
  };
  let changes: string[];
  try {
    const images = projectWriteImages(beforeImage, updates);
    project = images.after.toObject();
    changes = describeSettingsChanges(images.before, project, Object.keys(updates));
  } catch {
    changes = [changedLine(Object.keys(updates))];
  }
  if (changes.length > 0) {
    await logProjectAudit(db, projectId, String(user._id), "settings_updated", [
      "Admin console",
      ...changes,
    ]);
  }

  return NextResponse.json({
    _id: String(project._id),
    key: project.key,
    enabled: !!project.pm?.enabled,
    lockedByInstance: !!project.pm?.lockedByInstance,
    model: project.pm?.model || "",
  });
});
