import type { DataMigration } from "@/lib/migrations";
import { CODA_DEFAULT_HOST, CODA_FORMER_DEFAULT_HOST } from "@/ee/connectors/coda/definition";

const EMPTY = { $in: ["", null] };

export const superhumanDocsHost: DataMigration = {
  id: "0006-superhuman-docs-host",
  phase: "after",
  async up(db) {
    const moved = await db.Project.updateMany(
      { codaHost: CODA_FORMER_DEFAULT_HOST, codaToken: EMPTY, codaDocId: EMPTY, codaTableId: EMPTY },
      { $set: { codaHost: CODA_DEFAULT_HOST } }
    );
    const kept = await db.Project.countDocuments({ codaHost: CODA_FORMER_DEFAULT_HOST });
    return { moved: moved.modifiedCount, connectedKept: kept };
  },
};
