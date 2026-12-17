import mongoose from "mongoose";
import type { ScopedDb } from "./db-scope";

export const UPLOAD_BUCKET = "uploads";

function uploadsBucket(): mongoose.mongo.GridFSBucket | null {
  const db = mongoose.connection.db;
  return db ? new mongoose.mongo.GridFSBucket(db, { bucketName: UPLOAD_BUCKET }) : null;
}

export type UploadedFile = mongoose.mongo.GridFSFile;

// GridFS is the driver's, so no schema declares this: every read and the storage ceiling filter on it
export async function ensureUploadIndexes(): Promise<void> {
  await mongoose.connection.db?.collection(`${UPLOAD_BUCKET}.files`).createIndex({ "metadata.organisation": 1, _id: 1 });
}

// An upload records its board as the id or as its hex string
const recordedAgainst = (project: string) => ({
  "metadata.project": { $in: [new mongoose.Types.ObjectId(project), project] },
});

/**
 * The bucket as one organisation sees it. GridFS is the driver's, so the organisation wall under
 * the models never sees it: every read here names the organisation in its filter, every file
 * written here carries it, and a file of another organisation is simply not found.
 */
export function organisationUploads(db: ScopedDb) {
  const bucket = uploadsBucket();
  if (!bucket) return null;
  return {
    find: (ids: mongoose.Types.ObjectId[]): Promise<UploadedFile[]> =>
      bucket.find({ _id: { $in: ids }, "metadata.organisation": db.organisation }).toArray(),
    // Only for a file `find` has just returned
    download: (file: UploadedFile) => bucket.openDownloadStream(file._id),
    bytesStored: async (): Promise<number> => {
      const [stored] = await mongoose.connection
        .db!.collection(`${UPLOAD_BUCKET}.files`)
        .aggregate<{ bytes: number }>([
          { $match: { "metadata.organisation": db.organisation } },
          { $group: { _id: null, bytes: { $sum: "$length" } } },
        ])
        .toArray();
      return stored?.bytes ?? 0;
    },
    upload: (name: string, metadata: Record<string, unknown>) =>
      bucket.openUploadStream(name, { metadata: { ...metadata, organisation: db.organisation } }),
    count: (): Promise<number> =>
      mongoose.connection.db!.collection(`${UPLOAD_BUCKET}.files`).countDocuments({ "metadata.organisation": db.organisation }),
    // File rows read back from an export, each stamped with this organisation whatever it said
    restoreFiles: async (rows: Record<string, unknown>[]): Promise<void> => {
      if (rows.length === 0) return;
      await mongoose.connection
        .db!.collection(`${UPLOAD_BUCKET}.files`)
        .insertMany(rows.map((row) => ({ ...row, metadata: { ...(row.metadata as Record<string, unknown> | undefined), organisation: db.organisation } })));
    },
    // A chunk lands only under a file row this organisation already holds
    restoreChunks: async (rows: Record<string, unknown>[]): Promise<void> => {
      if (rows.length === 0) return;
      const fileIds = [...new Set(rows.map((row) => String(row.files_id)))].map((id) => new mongoose.Types.ObjectId(id));
      const owned = await mongoose.connection
        .db!.collection(`${UPLOAD_BUCKET}.files`)
        .countDocuments({ _id: { $in: fileIds }, "metadata.organisation": db.organisation });
      if (owned !== fileIds.length) throw new Error("A chunk names a file this organisation does not hold");
      await mongoose.connection.db!.collection(`${UPLOAD_BUCKET}.chunks`).insertMany(rows);
    },
    // `project` narrows to one board's files; an upload records it as the id or as its hex string
    async *rows(project?: mongoose.Types.ObjectId | string): AsyncGenerator<{ collection: string; document: Record<string, unknown> }> {
      const files = mongoose.connection.db!.collection(`${UPLOAD_BUCKET}.files`);
      const chunks = mongoose.connection.db!.collection(`${UPLOAD_BUCKET}.chunks`);
      const owned = project ? { "metadata.project": { $in: [new mongoose.Types.ObjectId(String(project)), String(project)] } } : {};
      // Read up front, one file's chunks at a time: no cursor stays open across a slow download
      for (const file of await files.find({ "metadata.organisation": db.organisation, ...owned }).sort({ _id: 1 }).toArray()) {
        yield { collection: `${UPLOAD_BUCKET}.files`, document: file };
        for (const chunk of await chunks.find({ files_id: file._id }).sort({ n: 1 }).toArray()) {
          yield { collection: `${UPLOAD_BUCKET}.chunks`, document: chunk };
        }
      }
    },
    // The files named, when they are this organisation's and were uploaded by this person: chunks before the file row, as below
    remove: async (ids: string[], uploadedBy: string): Promise<void> => {
      const objectIds = ids.filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(id));
      if (objectIds.length === 0) return;
      const files = mongoose.connection.db!.collection(`${UPLOAD_BUCKET}.files`);
      const chunks = mongoose.connection.db!.collection(`${UPLOAD_BUCKET}.chunks`);
      const owned = await files
        .find(
          { _id: { $in: objectIds }, "metadata.organisation": db.organisation, "metadata.uploadedBy": uploadedBy },
          { projection: { _id: 1 } }
        )
        .toArray();
      for (const { _id } of owned) {
        await chunks.deleteMany({ files_id: _id });
        await files.deleteOne({ _id });
      }
    },
    // What an administrator deletes first to make room: this organisation's files, the largest first
    largest: (limit: number): Promise<UploadedFile[]> =>
      mongoose.connection
        .db!.collection<UploadedFile>(`${UPLOAD_BUCKET}.files`)
        .find({ "metadata.organisation": db.organisation })
        .sort({ length: -1, _id: -1 })
        .limit(limit)
        .toArray(),
    // One file of this organisation, whoever uploaded it; the row it had, or null when there is none to delete
    discard: async (id: mongoose.Types.ObjectId): Promise<UploadedFile | null> => {
      const files = mongoose.connection.db!.collection<UploadedFile>(`${UPLOAD_BUCKET}.files`);
      const chunks = mongoose.connection.db!.collection(`${UPLOAD_BUCKET}.chunks`);
      const file = await files.findOne({ _id: id, "metadata.organisation": db.organisation });
      if (!file) return null;
      await chunks.deleteMany({ files_id: id });
      // Two administrators on one file: only the one whose delete removed the row reports it
      const { deletedCount } = await files.deleteOne({ _id: id });
      return deletedCount === 1 ? file : null;
    },
    // Uploaded before a file recorded its board (BP-294): only 0004-upload-projects reads these
    unstamped: (): Promise<UploadedFile[]> =>
      mongoose.connection
        .db!.collection<UploadedFile>(`${UPLOAD_BUCKET}.files`)
        .find({ "metadata.organisation": db.organisation, "metadata.project": { $in: [null, ""] } })
        .toArray(),
    // Whether this call recorded the board; a file that has one already keeps it
    stamp: async (id: mongoose.Types.ObjectId, project: string): Promise<boolean> => {
      const { modifiedCount } = await mongoose.connection
        .db!.collection(`${UPLOAD_BUCKET}.files`)
        .updateOne(
          { _id: id, "metadata.organisation": db.organisation, "metadata.project": { $in: [null, ""] } },
          { $set: { "metadata.project": project } }
        );
      return modifiedCount === 1;
    },
    // The files named that were uploaded to this board: a task may quote another board's file id, which is not its to remove
    ofProject: (ids: mongoose.Types.ObjectId[], project: string): Promise<UploadedFile[]> =>
      mongoose.connection
        .db!.collection<UploadedFile>(`${UPLOAD_BUCKET}.files`)
        .find({ _id: { $in: ids }, "metadata.organisation": db.organisation, ...recordedAgainst(project) })
        .toArray(),
    // Every file this board holds, for the board's own deletion; how many went
    discardProject: async (project: string): Promise<number> => {
      const files = mongoose.connection.db!.collection(`${UPLOAD_BUCKET}.files`);
      const chunks = mongoose.connection.db!.collection(`${UPLOAD_BUCKET}.chunks`);
      const ids = await files
        .find({ "metadata.organisation": db.organisation, ...recordedAgainst(project) }, { projection: { _id: 1 } })
        .toArray();
      for (const { _id } of ids) {
        await chunks.deleteMany({ files_id: _id });
        await files.deleteOne({ _id });
      }
      return ids.length;
    },
    // Chunks before their file row, so an interrupted run leaves a row it can find again
    deleteAll: async (): Promise<number> => {
      const files = mongoose.connection.db!.collection(`${UPLOAD_BUCKET}.files`);
      const chunks = mongoose.connection.db!.collection(`${UPLOAD_BUCKET}.chunks`);
      const ids = await files.find({ "metadata.organisation": db.organisation }, { projection: { _id: 1 } }).toArray();
      for (const { _id } of ids) {
        await chunks.deleteMany({ files_id: _id });
        await files.deleteOne({ _id });
      }
      return ids.length;
    },
  };
}

/**
 * The project a file belongs to, from what was recorded when it was uploaded. A file with nothing
 * recorded cannot be read.
 *
 * An earlier version recovered the project on demand by searching whatever embedded the file. That
 * was poisonable: the search ran newest-source-first, so an attacker could claim a file they knew
 * the id of simply by referencing it from their own board at a higher-priority source than the one
 * it really lived in — and the answer was written back before the access check ran, so a single
 * probe retargeted the file permanently and locked its real owners out. Stamping legacy files is a
 * migration (src/migrations/0004-upload-projects.ts), not a request path.
 */
export function projectForUpload(file: {
  metadata?: Record<string, unknown> | null;
}): string | null {
  const stored = file.metadata?.project;
  return stored ? String(stored) : null;
}
