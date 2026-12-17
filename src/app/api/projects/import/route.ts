import { NextResponse } from "next/server";
import { Types } from "mongoose";
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { withAdmin } from "@/lib/middleware";
import { duplicateKeyField } from "@/lib/mongo-errors";
import { parseOptions, runProjectImport } from "@/lib/project-import/import";
import { ImportFileError, spoolExport } from "@/lib/project-import/spool";

export const maxDuration = 900;

// Each import unpacks up to gigabytes to this instance's disk, the preview too: one at a time per organisation, a few per instance
export const IMPORTS_PER_INSTANCE = 3;
const running = new Set<string>();

// Quiet like every import, and it creates accounts: a person at a browser, never a token
export const POST = withAdmin(async (request, { user, db }) => {
  if (user.viaMachineCredential) {
    return NextResponse.json({ error: "Interactive session required" }, { status: 403 });
  }
  if (!request.body) return NextResponse.json({ error: "No export file was sent" }, { status: 400 });
  const dryRun = new URL(request.url).searchParams.get("dryRun") !== "0";
  const organisation = String(db.organisation);
  if (running.has(organisation)) {
    return NextResponse.json({ error: "Another import is being read in this organisation; try again when it has finished" }, { status: 429 });
  }
  if (running.size >= IMPORTS_PER_INSTANCE) {
    return NextResponse.json({ error: "Too many imports are running right now; try again in a few minutes" }, { status: 429 });
  }
  running.add(organisation);
  try {
    return await importExport(request.body, db, String(user._id), dryRun);
  } finally {
    running.delete(organisation);
  }
});

async function importExport(body: ReadableStream<Uint8Array>, db: ScopedDb, importer: string, dryRun: boolean) {
  await connectDB();
  let spooled;
  try {
    spooled = await spoolExport(body);
  } catch (error) {
    if (error instanceof ImportFileError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
  try {
    const report = await runProjectImport(db, new Types.ObjectId(importer), spooled, parseOptions(spooled.options), { dryRun });
    if (!dryRun && report.refusal) return NextResponse.json({ error: report.refusal, preview: report }, { status: 409 });
    return NextResponse.json(report, { status: dryRun ? 200 : 201 });
  } catch (error) {
    if (error instanceof ImportFileError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (duplicateKeyField(error) === "key") {
      return NextResponse.json({ error: "That key was taken by another board while this import ran; choose another one" }, { status: 409 });
    }
    throw error;
  } finally {
    await spooled.dispose();
  }
}
