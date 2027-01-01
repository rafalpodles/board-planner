// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import crypto from "crypto";
import type { ScopedDb } from "@/lib/db-scope";
import { ConnectorRefusal } from "../sync";
import type { Tracker } from "./tracker";

const LEASE_MS = 5 * 60 * 1000;
const DUPLICATE_KEY = 11000;

export interface SyncLease {
  cursor: Date | null;
  /** Everything there was when the board was connected has been read */
  caughtUp: boolean;
  catchUp(): Promise<void>;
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
      { $set: { lockId, lockedUntil: new Date(now.getTime() + LEASE_MS) } },
      { upsert: true, returnDocument: "after" }
    );
  } catch (err) {
    if (isDuplicate(err)) throw new ConnectorRefusal(`${displayName} is already running on this board. Try again in a moment.`, 409);
    throw err;
  }

  const mine = { project: projectId, source, lockId };
  const sameTarget = held!.target === target;
  return {
    cursor: sameTarget ? held!.cursor : null,
    caughtUp: sameTarget && held!.caughtUp,
    async catchUp() {
      await db.TrackerSync.updateOne(mine, { $set: { caughtUp: true, target } });
    },
    async advance(cursor) {
      const kept = await db.TrackerSync.updateOne(mine, {
        $set: { cursor, target, ...(!sameTarget && { caughtUp: false }), lockedUntil: new Date(Date.now() + LEASE_MS) },
      });
      if (kept.matchedCount === 0) throw new ConnectorRefusal(`Another ${displayName} round took over on this board.`, 409);
    },
    async release() {
      await db.TrackerSync.updateOne(mine, { $set: { lockedUntil: null } });
    },
  };
}
