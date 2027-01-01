// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import crypto from "crypto";
import type { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { getProjectColumns } from "@/lib/columns";
import type { ScopedDb } from "@/lib/db-scope";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import { ConnectorRefusal, answerSync, syncContext } from "../sync";
import { runRound } from "../tracker/round";
import type { RoundResult } from "../tracker/settle";
import { statusMap } from "../tracker/statuses";
import { JiraRefusal } from "./client";
import { JIRA_SOURCE, jira } from "./definition";
import { jiraSyncTickMs } from "./schedule-tick";
import { jiraTracker, siteOf } from "./tracker";

const PROBLEMS_SHOWN = 50;
const ERROR_MAX_LENGTH = 500;
const BROKE_OFF = "The last sync stopped on an error of this server. Its log says more.";

async function open(db: ScopedDb, projectId: string) {
  const { project, host, secret } = await syncContext(jira, db, projectId);
  return {
    projectId: String(project._id),
    sealed: String(project.jiraToken),
    input: {
      projectId: String(project._id),
      columns: getProjectColumns(project),
      categories: (project.categories ?? []).map((category) => category.name),
      chosen: project.jiraStatuses ?? {},
      newItems: project.jiraIssueType && project.jiraIssueTypeSince ? { type: project.jiraIssueType, since: project.jiraIssueTypeSince } : null,
      tracker: jiraTracker({ host, email: project.jiraEmail, token: secret }, project.jiraProjectKey),
    },
  };
}

type Board = Awaited<ReturnType<typeof open>>;

// The sealed value is a new one at every save, so it tells a token entered again from the one refused
const fingerprint = (board: Board) =>
  crypto.createHash("sha256").update([board.sealed, board.input.tracker.site].join(" ")).digest("hex");

async function round(db: ScopedDb, board: Board): Promise<RoundResult> {
  const note = (state: object) => db.TrackerSync.updateOne({ project: board.projectId, source: JIRA_SOURCE }, { $set: state });
  try {
    const result = await runRound({ db, ...board.input });
    await note({ syncedAt: new Date(), error: "", pausedUntil: null, refusedSecret: "" });
    return result;
  } catch (err) {
    if (err instanceof ConnectorRefusal && err.status === 409) throw err;
    const wait = err instanceof JiraRefusal ? err.retryAfterMs : null;
    await note({
      error: (err instanceof ConnectorRefusal ? err.message : BROKE_OFF).slice(0, ERROR_MAX_LENGTH),
      pausedUntil: wait ? new Date(Date.now() + wait) : null,
      refusedSecret: err instanceof JiraRefusal && err.jiraStatus === 401 ? fingerprint(board) : "",
    });
    throw err;
  }
}

export function syncProjectWithJira(db: ScopedDb, projectId: string): Promise<NextResponse> {
  return answerSync(async () => round(db, await open(db, projectId)));
}

/** A round nobody pressed a button for: only on a board somebody has synced with this Jira project before, so the mapping is theirs */
export async function syncInBackground(db: ScopedDb, projectId: string, now = new Date()): Promise<boolean> {
  const state = await db.TrackerSync.findOne({ project: projectId, source: JIRA_SOURCE }).lean();
  if (!state?.syncedAt || (state.pausedUntil && state.pausedUntil > now)) return false;
  const board = await open(db, projectId);
  if (state.target !== board.input.tracker.target || state.refusedSecret === fingerprint(board)) return false;
  await round(db, board);
  return true;
}

export interface JiraSyncState {
  /** How often the server syncs by itself, 0 when it does not */
  everyMs: number;
  syncedAt: string | null;
  error: string;
  pausedUntil: string | null;
  problemCount: number;
  problems: { taskNumber: number; title: string; problem: string }[];
}

export async function jiraSyncState(db: ScopedDb, projectId: string): Promise<JiraSyncState> {
  await connectDB();
  const [project, state] = await Promise.all([
    db.Project.findById(projectId, "jiraHost").lean(),
    db.TrackerSync.findOne({ project: projectId, source: JIRA_SOURCE }).lean(),
  ]);
  const site = project?.jiraHost ? siteOf(project.jiraHost) : "";
  const links = await db.TrackerLink.find({ project: projectId, source: JIRA_SOURCE, site, problem: { $ne: "" } }, "task problem").lean();
  const problemOf = new Map(links.map(({ task, problem }) => [String(task), problem]));
  const live = { project: projectId, _id: { $in: [...problemOf.keys()] }, ...NOT_ARCHIVED };
  const [problemCount, tasks] = await Promise.all([
    db.Task.countDocuments(live),
    db.Task.find(live, "taskNumber title").sort({ taskNumber: -1 }).limit(PROBLEMS_SHOWN).lean(),
  ]);
  return {
    everyMs: jiraSyncTickMs(),
    syncedAt: state?.syncedAt?.toISOString() ?? null,
    error: state?.error ?? "",
    pausedUntil: state?.pausedUntil && state.pausedUntil > new Date() ? state.pausedUntil.toISOString() : null,
    problemCount,
    problems: tasks.map(({ _id, taskNumber, title }) => ({ taskNumber, title, problem: problemOf.get(String(_id)) ?? "" })),
  };
}

export interface JiraStatusChoice {
  id: string;
  name: string;
  /** Where it lands while nobody has chosen a column for it */
  automatic: string | null;
}

export function jiraStatusChoices(db: ScopedDb, projectId: string): Promise<NextResponse> {
  return answerSync(async () => {
    const { tracker, columns } = (await open(db, projectId)).input;
    const [statuses, issueTypes] = [await tracker.statuses(), await tracker.itemTypes()];
    const map = statusMap(columns, statuses);
    return { issueTypes, statuses: statuses.map((status): JiraStatusChoice => ({ id: status.id, name: status.name, automatic: map.columnFor(status) })) };
  });
}
