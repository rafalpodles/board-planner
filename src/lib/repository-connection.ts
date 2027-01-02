import type { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import type { RepositoryConnection } from "@/types";

export type ConnectionProvider = "github" | "gitlab";

const FIELD = { github: "githubConnection", gitlab: "gitlabConnection" } as const;

const TOKEN = { github: "githubToken", gitlab: "gitlabToken" } as const;

/**
 * True only for the write that moved the project into the rejected state, so it is reported once.
 * `storedToken` is the sealed value the sync read: a token saved since then is not the one refused.
 */
export async function recordTokenRejected(
  db: ScopedDb,
  projectId: Types.ObjectId | string,
  provider: ConnectionProvider,
  storedToken: string,
  now = new Date()
): Promise<boolean> {
  const field = FIELD[provider];
  const result = await db.Project.updateOne(
    { _id: projectId, [TOKEN[provider]]: storedToken, [`${field}.rejectedAt`]: null },
    { $set: { [`${field}.rejectedAt`]: now } }
  );
  return result.modifiedCount === 1;
}

export async function recordSyncSucceeded(
  db: ScopedDb,
  projectId: Types.ObjectId | string,
  provider: ConnectionProvider,
  counts: { prsLinked: number; tasksLinked: number; missingAccess?: RepositoryConnection["missingAccess"] },
  now = new Date()
): Promise<void> {
  const field = FIELD[provider];
  await db.Project.updateOne(
    { _id: projectId },
    {
      $set: {
        [`${field}.rejectedAt`]: null,
        [`${field}.lastSyncAt`]: now,
        [`${field}.lastSyncLinked`]: counts.prsLinked,
        [`${field}.lastSyncTasks`]: counts.tasksLinked,
        ...(counts.missingAccess ? { [`${field}.missingAccess`]: counts.missingAccess } : {}),
      },
    }
  );
}

/** A new token starts a new connection: nothing the old one earned or lost carries over. */
export function freshConnection(
  identity: Pick<RepositoryConnection, "login" | "expiresAt" | "missingAccess"> = { login: "", expiresAt: null }
) {
  return {
    rejectedAt: null,
    lastSyncAt: null,
    lastSyncLinked: 0,
    lastSyncTasks: 0,
    expiryNotifiedFor: null,
    ...identity,
    missingAccess: identity.missingAccess ?? [],
  };
}

/** Whose GitHub account the token is and when it lapses is for whoever can change it. */
export function hideConnectionIdentity(project: { permissions?: readonly string[]; githubConnection?: unknown; gitlabConnection?: unknown }) {
  if (project.permissions?.includes("integration.manage")) return;
  for (const key of ["githubConnection", "gitlabConnection"] as const) {
    const connection = project[key] as { login?: string; expiresAt?: unknown } | undefined;
    if (connection) project[key] = { ...connection, login: "", expiresAt: null };
  }
}
