// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import bcrypt from "bcryptjs";
import crypto from "crypto";
import type { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import { ConnectorRefusal } from "../sync";
import type { Tracker } from "./tracker";

/** The machine identity a sync writes as, so its changes never read as a person's */
export async function trackerUserId(db: ScopedDb, { username, displayName }: Tracker): Promise<Types.ObjectId> {
  const known = await db.User.findOne({ username, kind: "machine" }, "_id").lean();
  if (known) return known._id as Types.ObjectId;
  // Random hash makes the account not loginable; `kind` in the filter keeps a person's account of that name out of it
  const password = bcrypt.hashSync(crypto.randomBytes(32).toString("hex"), 10);
  try {
    const user = await db.User.findOneAndUpdate(
      { username, kind: "machine" },
      { $setOnInsert: { username, password, fullName: displayName, email: "", role: "member", kind: "machine" } },
      { upsert: true, returnDocument: "after" }
    );
    return user!._id as Types.ObjectId;
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    throw new ConnectorRefusal(`${displayName} writes as ${username}, and a person already has that username. Rename their account first.`, 409);
  }
}
