import type { DataMigration } from "@/lib/migrations";
import { projectRepositories } from "./0001-project-repositories";

export const MIGRATIONS: DataMigration[] = [projectRepositories];
