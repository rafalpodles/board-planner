// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import crypto from "crypto";
import type { ScopedDb } from "@/lib/db-scope";
import { ConnectorRefusal } from "../sync";
import { FINISHED_WITHIN_MS, type Tracker } from "./tracker";

const LEASE_MS = 5 * 60 * 1000;
const DUPLICATE_KEY = 11000;

export interface SyncLease {
  cursor: Date | null;
  finishedSince: Date;
  /** Saves how far the round got and holds the board for it a while longer */
  advance(cursor: Date | null): Promise<void>;
  release(): Promise<void>;
}

const isDuplicate = (err: unknown) => (err as { code?: number } | null)?.code === DUPLICATE_KEY;

/** One round at a time for each board, whichever process runs it */
export async function takeLease(db: ScopedDb, projectId: string, { source, target, displayName }: Tracker): Promise<SyncLease> {
  const lockId = crypto.randomUUID();
  const now = new Date();
  let held;
  try {
    held = await db.TrackerSync.findOneAndUpdate(
      { project: projectId, source, $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] },
      {
        $set: { lockId, lockedUntil: new Date(now.getTime() + LEASE_MS) },
        $setOnInsert: { finishedSince: new Date(now.getTime() - FINISHED_WITHIN_MS) },
      },
      { upsert: true, returnDocument: "after" }
    );
  } catch (err) {
    if (isDuplicate(err)) throw new ConnectorRefusal(`${displayName} is already running on this board. Try again in a moment.`, 409);
    throw err;
  }

  const isNew = held!.target !== target;
  // What was learned from another project over there says nothing about this one
  if (isNew) {
    await db.TrackerSync.updateOne(
      { project: projectId, source, lockId },
      { $set: { target, cursor: null, syncedAt: null, error: "", pausedUntil: null, refusedSecret: "" } }
    );
  }

  const mine = { project: projectId, source, lockId, target };
  return {
    cursor: isNew ? null : held!.cursor,
    finishedSince: held!.finishedSince,
    async advance(cursor) {
      const kept = await db.TrackerSync.updateOne(mine, {
        $set: { cursor, lockedUntil: new Date(Date.now() + LEASE_MS) },
      });
      if (kept.matchedCount === 0) throw new ConnectorRefusal(`${displayName} stopped: the board was disconnected meanwhile, or another round took over.`, 409);
    },
    async release() {
      await db.TrackerSync.updateOne({ project: projectId, source, lockId }, { $set: { lockedUntil: null } });
    },
  };
}
