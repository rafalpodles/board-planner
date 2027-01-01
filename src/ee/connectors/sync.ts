// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { decryptSecret } from "@/lib/encryption";
import type { ScopedDb } from "@/lib/db-scope";
import type { IProject } from "@/types";
import { fieldsOfKind, missingSettings, normaliseHost, type Connector } from "./contract";

/** A sync that stops with something to tell the person who pressed the button */
export class ConnectorRefusal extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "ConnectorRefusal";
  }
}

export interface ConnectorSyncContext {
  db: ScopedDb;
  project: IProject & Record<string, unknown>;
  host: string;
  secret: string;
}

/** What a call to the other side threw is the service's answer, a 502, and not a fault here */
export async function fromUpstream<T>(connector: Connector, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw new ConnectorRefusal(err instanceof Error ? err.message : `${connector.shortName} request failed`, 502);
  }
}

export async function syncContext(connector: Connector, db: ScopedDb, projectId: string): Promise<ConnectorSyncContext> {
  await connectDB();
  const project = (await db.Project.findById(projectId).lean()) as ConnectorSyncContext["project"] | null;
  if (!project) throw new ConnectorRefusal("Project not found", 404);

  const missing = missingSettings(connector, project);
  if (missing.length > 0) {
    throw new ConnectorRefusal(`${connector.shortName} is not set up yet. Missing in project settings: ${missing.join(", ")}.`, 400);
  }

  const [secretField] = fieldsOfKind(connector, "secret");
  const hostField = fieldsOfKind(connector, "host").find((field) => field.name === secretField.host);
  let secret: string;
  try {
    secret = decryptSecret(String(project[secretField.name]), db.organisation);
  } catch {
    throw new ConnectorRefusal(
      `The stored ${connector.shortName} token can no longer be read. Enter it again in project settings.`,
      502
    );
  }
  return { db, project, secret, host: normaliseHost(project[secretField.host]) || (hostField?.fallback ?? "") };
}

export async function answerSync(run: () => Promise<object>): Promise<NextResponse> {
  try {
    return NextResponse.json({ synced: true, ...(await run()) });
  } catch (err) {
    if (err instanceof ConnectorRefusal) return NextResponse.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
