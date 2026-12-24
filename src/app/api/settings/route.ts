import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { withAuth, withAdmin } from "@/lib/middleware";
import { getSettings, updateSettings } from "@/models/settings";
import { logInstanceAudit } from "@/lib/instanceAudit";
import { refuseModel } from "@/lib/model-check";
import { settingLabel } from "@/lib/audit-readable";

const MAX_MODEL_LENGTH = 100;

export const GET = withAuth(async (_request, { db }) => {
  await connectDB();
  const settings = await getSettings(db);
  return NextResponse.json({
    aiModel: settings.aiModel,
  });
});

export const PUT = withAdmin(async (request, { user, db }) => {
  // /api/admin/agents already refuses a machine credential for one project's copy of these (BP-306)
  if (user.viaMachineCredential) {
    return NextResponse.json({ error: "Interactive admin session required" }, { status: 403 });
  }
  await connectDB();

  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const body = read.value;
  const updates: Record<string, unknown> = {};

  if (body.aiModel !== undefined) {
    if (typeof body.aiModel !== "string" || !body.aiModel.trim() || body.aiModel.length > MAX_MODEL_LENGTH) {
      return NextResponse.json(
        { error: `aiModel is required, up to ${MAX_MODEL_LENGTH} chars` },
        { status: 400 }
      );
    }
    const refused = await refuseModel(db, body.aiModel);
    if (refused) return NextResponse.json({ error: refused }, { status: 400 });
    updates.aiModel = body.aiModel.trim();
  }

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: "Nothing to update" }, { status: 400 });
  }

  const settings = await updateSettings(db, { $set: updates });

  void logInstanceAudit(db, {
    action: "instance_settings_changed",
    user: user._id,
    actorUsername: user.username,
    detail: Object.entries(updates)
      .map(([key, value]) => `${settingLabel(key)}: ${value}`)
      .join(", "),
  });

  return NextResponse.json({
    aiModel: settings.aiModel,
  });
});
