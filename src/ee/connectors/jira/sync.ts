// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import crypto from "crypto";
import type { NextResponse } from "next/server";
import { raiseBoardVersion } from "@/lib/board-version";
import { connectDB } from "@/lib/db";
import { getProjectColumns } from "@/lib/columns";
import type { ScopedDb } from "@/lib/db-scope";
import { escapeRegex } from "@/lib/escape-regex";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import { ConnectorRefusal, answerSync, syncContext } from "../sync";
import { runRound } from "../tracker/round";
import type { RoundResult } from "../tracker/settle";
import type { ITrackerSync } from "@/models/trackerSync";
import type { IProject } from "@/types";
import { statusMap } from "../tracker/statuses";
import { JiraRefusal } from "./client";
import { JIRA_SOURCE, jira } from "./definition";
import { jiraSyncTickMs } from "./schedule-tick";
import { jiraTracker, siteOf, targetOf } from "./tracker";

const PROBLEMS_SHOWN = 50;
const ERROR_MAX_LENGTH = 500;
const SLOW_DOWN = "Jira asked to slow down.";
const BROKE_OFF = "The last sync stopped on an error of this server. Its log says more.";

async function open(db: ScopedDb, projectId: string) {
  const { project, host, secret } = await syncContext(jira, db, projectId);
  return {
    projectId: String(project._id),
    project,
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

const SIGN_IN = "jiraHost jiraEmail jiraProjectKey jiraToken";
type SignIn = Pick<IProject, "jiraHost" | "jiraEmail" | "jiraProjectKey" | "jiraToken">;

// The sealed value is a new one at every save, so it tells a token entered again from the one refused
const fingerprint = ({ jiraHost, jiraEmail, jiraToken }: SignIn) =>
  crypto.createHash("sha256").update(JSON.stringify([jiraToken, jiraEmail, jiraHost])).digest("hex");

/** What is known of the Jira project the board is connected to now, null when it was last synced with another */
async function stateOf(db: ScopedDb, projectId: string, project: SignIn): Promise<ITrackerSync | null> {
  if (!project.jiraHost || !project.jiraProjectKey) return null;
  return db.TrackerSync.findOne({ project: projectId, source: JIRA_SOURCE, target: targetOf(project.jiraHost, project.jiraProjectKey) }).lean<ITrackerSync>();
}

/** Only on a board somebody has synced with this Jira project before, so the mapping is theirs */
const runsByItself = (state: ITrackerSync | null, project: SignIn): state is ITrackerSync =>
  jiraSyncTickMs() > 0 && !!state?.syncedAt && state.refusedSecret !== fingerprint(project);

async function round(db: ScopedDb, board: Board): Promise<RoundResult> {
  const ours = { project: board.projectId, source: JIRA_SOURCE, target: board.input.tracker.target };
  const note = (state: object) => db.TrackerSync.updateOne(ours, { $set: state });
  try {
    const result = await runRound({ db, ...board.input });
    await note({ syncedAt: new Date(), error: "", pausedUntil: null, refusedSecret: "" });
    return result;
  } catch (err) {
    if (err instanceof ConnectorRefusal && err.status === 409) throw err;
    const refusal = err instanceof JiraRefusal ? err : null;
    const wait = refusal?.retryAfterMs;
    const reason = wait && refusal?.jiraStatus === 429 ? SLOW_DOWN : err instanceof ConnectorRefusal ? err.message : BROKE_OFF;
    await note({
      error: reason.slice(0, ERROR_MAX_LENGTH),
      pausedUntil: wait ? new Date(Date.now() + wait) : null,
      refusedSecret: refusal?.jiraStatus === 401 ? fingerprint(board.project) : "",
    });
    throw err;
  }
}

export function syncProjectWithJira(db: ScopedDb, projectId: string): Promise<NextResponse> {
  return answerSync(async () => round(db, await open(db, projectId)));
}

/** A round nobody pressed a button for */
export async function syncInBackground(db: ScopedDb, projectId: string, now = new Date()): Promise<boolean> {
  const project = await db.Project.findById(projectId, SIGN_IN).lean();
  const state = project && (await stateOf(db, projectId, project));
  if (!project || !runsByItself(state, project) || (state.pausedUntil && state.pausedUntil > now)) return false;
  const board = await open(db, projectId);
  // A round that broke off may have written before it did
  let changed = true;
  try {
    const { created, updated, sent } = await round(db, board);
    changed = created + updated + sent > 0;
  } finally {
    if (changed) await raiseBoardVersion(db, projectId);
  }
  return true;
}

export interface JiraSyncState {
  /** How often the server syncs by itself, 0 when it does not */
  everyMs: number;
  /** Whether it does on this board, as it stands */
  automatic: boolean;
  syncedAt: string | null;
  error: string;
  pausedUntil: string | null;
  problemCount: number;
  problems: { taskNumber: number; title: string; problem: string }[];
}

export async function jiraSyncState(db: ScopedDb, projectId: string): Promise<JiraSyncState> {
  await connectDB();
  const project = await db.Project.findById(projectId, `${SIGN_IN} jiraIssueType`).lean();
  if (!project) throw new ConnectorRefusal("Project not found", 404);
  const state = await stateOf(db, projectId, project);
  const links = await db.TrackerLink.find(
    {
      project: projectId,
      source: JIRA_SOURCE,
      site: project.jiraHost ? siteOf(project.jiraHost) : "",
      problem: { $ne: "" },
      // None of another project, and no issue that was not made once nobody asks for new ones
      externalKey: { $regex: `^(${escapeRegex((project.jiraProjectKey ?? "").trim().toUpperCase())}-${project.jiraIssueType ? "|$" : ""})` },
    },
    "task problem"
  ).lean();
  const problemOf = new Map(links.map(({ task, problem }) => [String(task), problem]));
  const live = { project: projectId, _id: { $in: [...problemOf.keys()] }, ...NOT_ARCHIVED };
  const [problemCount, tasks] = await Promise.all([
    db.Task.countDocuments(live),
    db.Task.find(live, "taskNumber title").sort({ taskNumber: -1 }).limit(PROBLEMS_SHOWN).lean(),
  ]);
  return {
    everyMs: jiraSyncTickMs(),
    automatic: runsByItself(state, project),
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
