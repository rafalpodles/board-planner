// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import { connectDB } from "@/lib/db";
import type { ScopedDb } from "@/lib/db-scope";
import { can } from "@/lib/entitlements";
import { getOrganisation } from "@/lib/organisation";
import { forEachServedOrganisation, stillServed } from "@/lib/organisation-jobs";
import type { SchedulerStart } from "@/lib/scheduler";
import { ConnectorRefusal } from "../sync";
import { jira } from "./definition";
import { jiraSyncTickMs } from "./schedule-tick";
import { syncInBackground } from "./sync";

const ORGANISATIONS_AT_ONCE = 5;
/** How long one organisation may keep others waiting for their turn */
const ORGANISATION_MS = 4 * 60 * 1000;

async function syncBoards(db: ScopedDb): Promise<void> {
  if (!can(await getOrganisation(db.organisation), jira.feature)) return;
  const until = Date.now() + ORGANISATION_MS;
  const connected = Object.fromEntries(jira.required.map((field) => [field, { $gt: "" }]));
  const projects = await db.Project.find({ ...connected, archived: { $ne: true } }, "_id").lean();
  // In another order each time, so a board that takes long is not always ahead of the same others
  for (const { _id } of projects.map((project) => ({ ...project, at: Math.random() })).sort((a, b) => a.at - b.at)) {
    if (Date.now() > until || !(await stillServed(db.organisation))) return;
    try {
      await syncInBackground(db, String(_id));
    } catch (err) {
      // What Jira said is kept for the board's owners, and a round somebody started by hand is no trouble
      if (!(err instanceof ConnectorRefusal)) console.error(`Jira sync failed for project ${_id}:`, err);
      else if (err.status !== 409) console.warn(`Jira sync stopped for project ${_id}: ${err.message}`);
    }
  }
}

export async function jiraSyncTick(): Promise<void> {
  await connectDB();
  await forEachServedOrganisation("Jira sync", syncBoards, { atOnce: ORGANISATIONS_AT_ONCE });
}

let started = false;
let ticking = false;

export function startJiraSyncScheduler(): SchedulerStart<"off" | "already running"> {
  const tickMs = jiraSyncTickMs(process.env.JIRA_SYNC_TICK_MS, true);
  if (started) return { started: false, reason: "already running" };
  if (tickMs === 0) return { started: false, reason: "off" };
  started = true;
  setInterval(() => {
    if (ticking) return;
    ticking = true;
    jiraSyncTick()
      .catch((err) => console.error("Jira sync tick failed:", err))
      .finally(() => {
        ticking = false;
      });
  }, tickMs).unref();
  return { started: true, tickMs };
}
