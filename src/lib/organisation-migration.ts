import mongoose from "mongoose";
import "@/models/all";
import { DEFAULT_ORGANISATION_ID } from "./organisation-field";
import { UPLOAD_BUCKET } from "./upload-ownership";

export const UNSCOPED_MODELS = ["Organisation", "RateLimit", "PlatformAuditLog", "PlatformSignIn", "Migration"];

export const scopedModelNames = () =>
  mongoose.modelNames().filter((name) => !UNSCOPED_MODELS.includes(name));

export async function backfillOrganisations(
  connection: mongoose.Connection,
  { apply }: { apply: boolean }
): Promise<{ total: number; byCollection: Record<string, number> }> {
  const db = connection.db;
  if (!db) throw new Error("No database handle");

  const byCollection: Record<string, number> = {};
  let total = 0;
  for (const name of scopedModelNames()) {
    const collection = db.collection(mongoose.model(name).collection.name);
    const count = apply
      ? (await collection.updateMany({ organisation: null }, { $set: { organisation: DEFAULT_ORGANISATION_ID } })).matchedCount
      : await collection.countDocuments({ organisation: null });
    byCollection[collection.collectionName] = count;
    total += count;
  }

  // GridFS is the driver's: its files carry the organisation in their metadata (BP-668)
  const files = db.collection(`${UPLOAD_BUCKET}.files`);
  const untagged = { "metadata.organisation": null };
  const count = apply
    ? (await files.updateMany(untagged, { $set: { "metadata.organisation": DEFAULT_ORGANISATION_ID } })).matchedCount
    : await files.countDocuments(untagged);
  byCollection[files.collectionName] = count;
  total += count;
  return { total, byCollection };
}

export async function ensureOrganisation(
  connection: mongoose.Connection,
  { apply, name }: { apply: boolean; name: string }
): Promise<"present" | "created" | "re-keyed"> {
  const db = connection.db;
  if (!db) throw new Error("No database handle");
  const organisations = db.collection(mongoose.model("Organisation").collection.name);

  const rows = await organisations.find({}).toArray();
  if (rows.some((row) => DEFAULT_ORGANISATION_ID.equals(row._id))) {
    if (apply) await organisations.updateOne({ _id: DEFAULT_ORGANISATION_ID }, { $set: { name } });
    return "present";
  }
  if (rows.length > 1) throw new Error(`${rows.length} organisation rows and none with the default id: cannot tell which is the organisation`);

  const [legacy] = rows;
  if (apply) {
    const { _id, ...seed } = new (mongoose.model("Organisation"))({ _id: DEFAULT_ORGANISATION_ID }).toObject();
    await organisations.insertOne({ ...seed, ...(legacy ?? {}), _id, name });
    if (legacy) await organisations.deleteOne({ _id: legacy._id });
  }
  return legacy ? "re-keyed" : "created";
}

