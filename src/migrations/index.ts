import type { DataMigration } from "@/lib/migrations";
import { projectRepositories } from "./0001-project-repositories";
import { legacyFields } from "./0002-legacy-fields";
import { repositoryUrl } from "./0003-repository-url";
import { uploadProjects } from "./0004-upload-projects";
import { orphanUserReferences } from "./0005-orphan-user-references";
import { superhumanDocsHost } from "./0006-superhuman-docs-host";

export const MIGRATIONS: DataMigration[] = [
  projectRepositories,
  legacyFields,
  repositoryUrl,
  uploadProjects,
  orphanUserReferences,
  superhumanDocsHost,
];
