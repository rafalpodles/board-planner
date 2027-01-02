import { NextResponse } from "next/server";
import type { IUser } from "@/types";
import type { ScopedDb } from "@/lib/db-scope";
import { MAX_OVERRIDE_REASON } from "@/lib/column-rules";
import { check } from "@/lib/grants";
import { rendersBlank, stripControlCharacters } from "@/lib/identifiers";
import { PERMISSION_LABELS } from "@/lib/permissions";

export const MACHINE_OVERRIDE_REFUSAL = "overrideReason is not available to a machine credential: a person moves the task past its column's rules in the app";

/**
 * A request's `overrideReason`, judged before anything is written. Not part of `force`: that one takes a
 * task from a machine running it, and agreeing to the one is not agreeing to the other.
 */
export async function overrideAsked(
  db: ScopedDb,
  user: IUser,
  projectId: string,
  overrideReason: unknown
): Promise<{ override: { reason: string } | null } | { refusal: NextResponse }> {
  if (overrideReason === undefined || overrideReason === null) return { override: null };
  const refuse = (error: string, status: number, more = {}) => ({ refusal: NextResponse.json({ error, ...more }, { status }) });
  if (user.viaMachineCredential) return refuse(MACHINE_OVERRIDE_REFUSAL, 403);
  const reason = typeof overrideReason === "string" ? stripControlCharacters(overrideReason.replace(/\s+/g, " ")).trim() : "";
  if (!reason || rendersBlank(reason) || reason.length > MAX_OVERRIDE_REASON) {
    return refuse(`overrideReason must say why, in at most ${MAX_OVERRIDE_REASON} characters`, 400);
  }
  if (!(await check(db, user, projectId, "column.override"))) {
    return refuse(`Your role on this board does not include: ${PERMISSION_LABELS["column.override"]}`, 403, { permissions: ["column.override"] });
  }
  return { override: { reason } };
}
