import type { DataMigration } from "@/lib/migrations";
import { eraseOrphanReferences, findOrphanReferences } from "@/lib/account-erasure";

const camel = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
const countKey = (source: string) => {
  const [model, field] = source.split(".");
  return `${model.charAt(0).toLowerCase()}${model.slice(1)}${camel(field)}`;
};

export const orphanUserReferences: DataMigration = {
  id: "0005-orphan-user-references",
  phase: "after",
  async up(db): Promise<Record<string, number>> {
    const orphans = await findOrphanReferences(db);
    if (orphans.userCount === 0) return { organisationsWithoutUsers: 1 };
    if (orphans.ids.length > 0) {
      console.log(`Migration 0005-orphan-user-references: erasing what names ${orphans.ids.join(", ")}`);
    }
    const erased = await eraseOrphanReferences(db, orphans);
    return {
      erasedIds: erased,
      ...Object.fromEntries(Object.entries(orphans.bySource).map(([source, count]) => [countKey(source), count])),
    };
  },
};
