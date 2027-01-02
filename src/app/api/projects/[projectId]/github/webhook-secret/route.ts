import { NextResponse } from "next/server";
import type { Types } from "mongoose";
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { encryptSecret, isEncryptionConfigured } from "@/lib/encryption";
import { syncTickMs } from "@/lib/github-sync";
import { newWebhookSecret, readableSecret } from "@/lib/github-webhook";
import { machineRefusal } from "@/lib/machine-refusal";
import { withProjectPermission } from "@/lib/middleware";
import { originFor } from "@/lib/organisation-host";
import { logProjectAudit } from "@/lib/projectAudit";
import type { ApiGithubWebhook, GithubWebhook } from "@/types";

// A reread is long over by then: the process that was to make it has died
const UNANSWERED_MS = 5 * 60 * 1000;

const notFound = () => NextResponse.json({ error: "Project not found" }, { status: 404 });
const answer = (body: object) => NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });

async function shown(db: ScopedDb, projectId: Types.ObjectId, webhook: GithubWebhook | null | undefined): Promise<ApiGithubWebhook> {
  const origin = await originFor(db);
  const last = webhook?.lastDelivery;
  const unanswered = last?.result === "reading" && Date.now() - last.at.getTime() > UNANSWERED_MS;
  return {
    address: origin && `${origin}/api/projects/${projectId}/github/webhook`,
    configured: !!webhook?.secret,
    unreadable: !!webhook?.secret && readableSecret(db, String(projectId), webhook.secret) === null,
    syncs: syncTickMs() > 0,
    createdAt: webhook?.createdAt?.toISOString() ?? null,
    lastDelivery: last ? { at: last.at.toISOString(), event: last.event, result: unanswered ? "failed" : last.result, detail: last.detail } : null,
  };
}

export const GET = withProjectPermission("integration.manage", async (_request, { params, db }) => {
  const { projectId } = await params;
  await connectDB();
  const project = await db.Project.findById(projectId, "githubWebhook").lean();
  return project ? answer(await shown(db, project._id, project.githubWebhook)) : notFound();
});

// Creates the secret or replaces it: the answer to this request is the only place it is ever shown
export const POST = withProjectPermission("integration.manage", async (_request, { params, user, db }) => {
  const machine = machineRefusal(user);
  if (machine) return machine;
  if (!isEncryptionConfigured()) {
    return NextResponse.json({ error: "ENCRYPTION_KEY is not configured on the server, so a secret cannot be stored" }, { status: 503 });
  }
  const { projectId } = await params;
  await connectDB();
  const secret = newWebhookSecret();
  const githubWebhook: GithubWebhook = {
    secret: encryptSecret(secret, db.organisation),
    createdAt: new Date(),
    lastDelivery: null,
  };
  const before = await db.Project.findOneAndUpdate(
    { _id: projectId },
    { $set: { githubWebhook } },
    { returnDocument: "before", projection: { githubWebhook: 1 } }
  ).lean();
  if (!before) return notFound();
  await logProjectAudit(
    db,
    before._id,
    user._id,
    before.githubWebhook?.secret ? "github_webhook_secret_replaced" : "github_webhook_secret_created"
  );
  return answer({ ...(await shown(db, before._id, githubWebhook)), secret });
});

export const DELETE = withProjectPermission("integration.manage", async (_request, { params, user, db }) => {
  const machine = machineRefusal(user);
  if (machine) return machine;
  const { projectId } = await params;
  await connectDB();
  const before = await db.Project.findOneAndUpdate(
    { _id: projectId },
    { $set: { githubWebhook: null } },
    { returnDocument: "before", projection: { githubWebhook: 1 } }
  ).lean();
  if (!before) return notFound();
  if (before.githubWebhook?.secret) await logProjectAudit(db, before._id, user._id, "github_webhook_secret_removed");
  return answer(await shown(db, before._id, null));
});
