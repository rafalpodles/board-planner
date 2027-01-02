import { after, NextResponse } from "next/server";
import { connectDB, isDatabaseUnreachable } from "@/lib/db";
import { scoped, type ScopedDb } from "@/lib/db-scope";
import { askForReread, concernsBoard, rereadWhenQuiet } from "@/lib/github-reread";
import {
  MAX_DELIVERY_BYTES,
  parseDelivery,
  presentedSignature,
  readDelivery,
  recordDelivery,
  secretThatSigned,
} from "@/lib/github-webhook";
import { databaseUnavailable, hostNotFound, organisationSuspended } from "@/lib/middleware";
import { organisationOfRequest } from "@/lib/organisation-host";
import { requestLimitRefusal } from "@/lib/organisation-limits";
import { inOrganisation } from "@/lib/organisation-log";
import { readBodyBytes } from "@/lib/request-body";

// One answer for an unknown project, a project without a secret and a wrong signature
const refused = () => NextResponse.json({ error: "Invalid signature" }, { status: 401 });

/**
 * Where GitHub says that something happened. It reads no cookie and no token, so there is no standing
 * for another site's page to borrow and nothing for the browser-origin check to protect: the signature
 * is the only credential, and a browser does not hold it.
 */
export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  try {
    const host = await organisationOfRequest(request);
    if (host.kind === "suspended") return organisationSuspended();
    if (host.kind !== "organisation") return hostNotFound();

    const signature = presentedSignature(request);
    if (!signature) return refused();
    const read = await readBodyBytes(request, MAX_DELIVERY_BYTES);
    if (!read.ok) return read.response;

    await connectDB();
    // An id reads the same in either case, and the request limit is counted by it
    const projectId = (await context.params).projectId.toLowerCase();
    const db = scoped(host.organisation);
    return await inOrganisation(host.organisation, async () => {
      const sealed = await secretThatSigned(db, projectId, signature, read.value);
      if (!sealed) return refused();
      const limited = await requestLimitRefusal(host.organisation, { id: `github-webhook:${projectId}`, interactiveAdmin: false });
      return limited ?? receive(db, projectId, sealed, request.headers, read.value);
    });
  } catch (error) {
    if (isDatabaseUnreachable(error)) return databaseUnavailable();
    throw error;
  }
}

async function receive(db: ScopedDb, projectId: string, sealed: string, headers: Headers, body: Uint8Array): Promise<Response> {
  const payload = parseDelivery(body, headers.get("content-type"));
  if (!payload) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });

  const event = headers.get("x-github-event") ?? "";
  const read = readDelivery(event, payload);
  const subject = typeof read === "string" || (await concernsBoard(db, projectId, read)) ? read : "other_repository";

  if (typeof subject === "string") {
    const kept = await recordDelivery(db, projectId, sealed, { event, result: subject });
    return kept ? NextResponse.json({ result: subject }) : refused();
  }
  const { repository, sha } = subject;
  if (!(await recordDelivery(db, projectId, sealed, { event, result: "reading", repository, sha }))) return refused();

  await askForReread(db, projectId, subject);
  after(() =>
    inOrganisation(db.organisation, () => rereadWhenQuiet(db, projectId, subject)).catch((error) => {
      console.error(`GitHub delivery for project ${projectId} was not followed up:`, error);
    })
  );
  return NextResponse.json({ result: "reading" }, { status: 202 });
}
