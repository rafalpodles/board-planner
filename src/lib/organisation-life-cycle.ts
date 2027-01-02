import mongoose, { type Types } from "mongoose";
import { connectDB } from "./db";
import { scoped, SCOPED_MODELS, type ScopedDb } from "./db-scope";
import { DEFAULT_ORGANISATION_ID } from "./organisation-field";
import { forgetOrganisationSlugs } from "./organisation-host";
import { scopedModelNames } from "./organisation-migration";
import { dropPaths, dropSecrets } from "./secret-paths";
import { organisationUploads, UPLOAD_BUCKET } from "./upload-ownership";
import { Organisation } from "@/models/organisation";

export const EXPORT_FORMAT = "board-planner-organisation-export";
export const EXPORT_VERSION = 1;
export const TOMBSTONE_DAYS = 30;
// Longer than any request or job admitted before the suspension can still be writing: a PM turn is 300 s
export const SUSPENSION_SETTLE_MS = 10 * 60 * 1000;
const EXPORT_PAGE = 500;
// A skill and the version before it may hold 4 MB
const EXPORT_PAGES: Record<string, number> = { Skill: 1 };

// Live credentials and in-flight sign-ins: an export is data to keep, and these are keys to open things
export const NOT_EXPORTED: Record<string, string> = {
  Session: "a signed-in browser",
  OAuthCode: "a sign-in in flight",
  OAuthToken: "a live access token",
  OAuthConsent: "a consent screen in flight",
  OidcFlow: "a provider sign-in in flight",
  PasswordResetToken: "a reset link",
  HandoffCode: "a sign-in in flight",
  EmailChangeToken: "a confirmation link",
  EnrolmentToken: "a machine enrolment code",
  DeviceEnrolment: "a machine enrolment in flight",
  PmOauthState: "a connection in flight",
  GithubReread: "a question to GitHub in flight",
};

const CREDENTIAL_FIELD = /hash$/i;

// A receiver's address often carries its own token, and an agent session's key is nobody's data
const NOT_EXPORTED_PATHS: Record<string, string[][]> = {
  Project: [["webhooks", "*", "url"]],
  Task: [["hold", "sessionHash"], ["hold", "credentialHash"], ["holdTakenBack", "sessionHash"], ["holdTakenBack", "credentialHash"]],
};

export function exportableRow(model: string, document: Record<string, unknown>): Record<string, unknown> {
  const kept = Object.fromEntries(Object.entries(document).filter(([key]) => key !== "password" && !CREDENTIAL_FIELD.test(key)));
  return dropPaths(dropSecrets(model, kept), NOT_EXPORTED_PATHS[model] ?? []);
}

export function modelOf(db: ScopedDb, name: string) {
  const model = (db as unknown as Record<string, ScopedDb["User"] | undefined>)[name];
  if (!model) throw new Error(`${name} is a scoped model with no entry in SCOPED_MODELS`);
  return model;
}

// A counter for this server's own processes, which means nothing in a copy
const NOT_DATA: Record<string, string[]> = { Project: ["boardVersion"] };

// A field the schema hides from every read is still the organisation's data, nested ones included
export function hiddenPaths(name: string): string[] {
  const hidden: string[] = [];
  const walk = (schema: mongoose.Schema, prefix: string) =>
    schema.eachPath((path, type) => {
      if (type.options?.select === false && !NOT_DATA[name]?.includes(`${prefix}${path}`)) hidden.push(`+${prefix}${path}`);
      const nested = (type as { schema?: mongoose.Schema }).schema;
      if (nested) walk(nested, `${prefix}${path}.`);
    });
  walk((SCOPED_MODELS as Record<string, () => mongoose.Model<unknown>>)[name]().schema, "");
  return hidden;
}

export type LifeCycleRefusal = "not_found" | "default_organisation" | "deleted";
type LifeCycleRow = { _id: Types.ObjectId; slug?: string; suspendedAt?: Date | null; deletingAt?: Date | null };

export async function organisationForLifeCycle(id: string): Promise<{ ok: true; row: LifeCycleRow } | { ok: false; reason: LifeCycleRefusal }> {
  const hex = id.toLowerCase();
  if (!/^[0-9a-f]{24}$/.test(hex)) return { ok: false, reason: "not_found" };
  if (hex === DEFAULT_ORGANISATION_ID.toHexString()) return { ok: false, reason: "default_organisation" };
  await connectDB();
  const row = await Organisation.findById(hex).select("slug suspendedAt deletedAt deletingAt").lean();
  if (!row) return { ok: false, reason: "not_found" };
  if (row.deletedAt) return { ok: false, reason: "deleted" };
  return { ok: true, row };
}

// Refused once a delete has begun: a resume halfway through would hand back half an organisation
export async function setSuspended(organisation: Types.ObjectId, suspended: boolean, reason = ""): Promise<boolean> {
  const live = { _id: organisation, deletingAt: null, deletedAt: null };
  if (suspended) {
    // Suspending again keeps the first time, which is what the delete's settle window counts from
    await Organisation.updateOne({ ...live, suspendedAt: null }, { $set: { suspendedAt: new Date() } });
    const changed = await Organisation.updateOne(live, { $set: { suspendedReason: reason } });
    forgetOrganisationSlugs();
    return changed.matchedCount > 0;
  }
  const changed = await Organisation.updateOne(live, { $set: { suspendedAt: null, suspendedReason: "" } });
  forgetOrganisationSlugs();
  return changed.matchedCount > 0;
}

// Marks the delete before any row goes, so nothing can resume or license it meanwhile; a delete that died halfway claims again
export async function claimDeletion(organisation: Types.ObjectId): Promise<boolean> {
  // The settle window again, in the claim itself: a resume and a suspend between the route's check and here restart it
  await Organisation.updateOne(
    { _id: organisation, deletedAt: null, deletingAt: null, suspendedAt: { $ne: null, $lte: new Date(Date.now() - SUSPENSION_SETTLE_MS) } },
    { $set: { deletingAt: new Date() } }
  );
  return (await Organisation.exists({ _id: organisation, deletedAt: null, deletingAt: { $ne: null } })) !== null;
}

export function settledSince(suspendedAt: Date | null | undefined, now = Date.now()): boolean {
  return !!suspendedAt && now - suspendedAt.getTime() >= SUSPENSION_SETTLE_MS;
}

export async function organisationFootprint(organisation: Types.ObjectId): Promise<Record<string, number>> {
  const db = scoped(organisation);
  const counts: Record<string, number> = {};
  for (const name of scopedModelNames().sort()) counts[name] = await modelOf(db, name).countDocuments({});
  counts[`${UPLOAD_BUCKET}.files`] = (await organisationUploads(db)?.count()) ?? 0;
  return counts;
}

export async function purgeOrganisationRows(organisation: Types.ObjectId): Promise<Record<string, number>> {
  const db = scoped(organisation);
  const removed: Record<string, number> = {};
  removed[`${UPLOAD_BUCKET}.files`] = (await organisationUploads(db)?.deleteAll()) ?? 0;
  for (const name of scopedModelNames().sort()) removed[name] = (await modelOf(db, name).deleteMany({})).deletedCount ?? 0;
  return removed;
}

export async function deleteOrganisationData(organisation: Types.ObjectId): Promise<Record<string, number>> {
  const removed = await purgeOrganisationRows(organisation);
  const tombstone = await Organisation.findById(organisation).select("slug").lean();
  await Organisation.replaceOne({ _id: organisation }, { slug: tombstone?.slug, name: "", deletedAt: new Date() });
  forgetOrganisationSlugs();
  return removed;
}

// Purges again before freeing the slug: anything a straggler wrote after the delete goes with it
export async function sweepDeletedOrganisations(now = Date.now()): Promise<number> {
  await connectDB();
  const cutoff = new Date(now - TOMBSTONE_DAYS * 24 * 60 * 60 * 1000);
  const expired = await Organisation.find({ deletedAt: { $ne: null, $lt: cutoff } }).select("_id").lean();
  for (const { _id } of expired) {
    await purgeOrganisationRows(_id);
    await Organisation.deleteOne({ _id, deletedAt: { $ne: null } });
  }
  return expired.length;
}

export const line = (value: unknown) => `${mongoose.mongo.BSON.EJSON.stringify(value, { relaxed: false })}\n`;

export class ExportCutShortError extends Error {
  constructor() {
    super("The organisation was deleted while this export was being made, so what was sent is incomplete");
    this.name = "ExportCutShortError";
  }
}

// Asked between pages, not once at the start: a delete begun during a long stream would otherwise leave
// a partial copy that ends as cleanly as a whole one
export async function stillThere(organisation: Types.ObjectId): Promise<void> {
  if ((await Organisation.exists({ _id: organisation, deletedAt: null, deletingAt: null })) === null) throw new ExportCutShortError();
}

// One model's rows as export lines; `filter` narrows it, and the schema's hidden fields come with them
export async function* exportedRows(
  db: ScopedDb,
  name: string,
  filter: Record<string, unknown> = {},
  onRow?: (document: Record<string, unknown>) => void
): AsyncGenerator<string> {
  const model = modelOf(db, name);
  const hidden = hiddenPaths(name);
  const size = EXPORT_PAGES[name] ?? EXPORT_PAGE;
  let after: Types.ObjectId | null = null;
  while (true) {
    await stillThere(db.organisation);
    const page = (await model
      .find(after ? { $and: [filter, { _id: { $gt: after } }] } : filter)
      .select(hidden.join(" "))
      .sort({ _id: 1 })
      .limit(size)
      .lean()) as unknown as Record<string, unknown>[];
    for (const document of page) {
      const row = exportableRow(name, document);
      onRow?.(row);
      yield line({ collection: name, document: row });
    }
    if (page.length < size) break;
    after = page[page.length - 1]._id as Types.ObjectId;
  }
}

// Paged by _id rather than one long cursor, which the server closes after ten idle minutes of a slow download
export async function* organisationExport(db: ScopedDb): AsyncGenerator<string> {
  const names = scopedModelNames().sort();
  const exported = names.filter((name) => !Object.hasOwn(NOT_EXPORTED, name));
  yield line({
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    organisation: db.organisation,
    exportedAt: new Date(),
    collections: [...exported, `${UPLOAD_BUCKET}.files`, `${UPLOAD_BUCKET}.chunks`],
    notExported: NOT_EXPORTED,
  });
  for (const name of exported) yield* exportedRows(db, name);
  const uploads = organisationUploads(db);
  if (uploads) {
    let sent = 0;
    for await (const row of uploads.rows()) {
      if (sent++ % EXPORT_PAGE === 0) await stillThere(db.organisation);
      yield line(row);
    }
  }
}
