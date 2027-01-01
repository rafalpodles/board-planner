// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import type { NextResponse } from "next/server";
import { getProjectColumns } from "@/lib/columns";
import type { ScopedDb } from "@/lib/db-scope";
import { originFor } from "@/lib/organisation-host";
import { NOT_ARCHIVED } from "@/lib/task-archive";
import { externalKeyOf } from "../contract";
import { ConnectorRefusal, answerSync, fromUpstream, syncContext, type ConnectorSyncContext } from "../sync";
import { CodaTaskRow, fetchTableColumns, missingColumns, upsertTaskRows } from "./client";
import { coda } from "./definition";

export function syncProjectToCoda(db: ScopedDb, projectId: string): Promise<NextResponse> {
  return answerSync(async () => pushTasks(await syncContext(coda, db, projectId)));
}

async function pushTasks({ db, project, host, secret }: ConnectorSyncContext) {
  const columns = await fromUpstream(coda, () => fetchTableColumns(host, project.codaDocId, project.codaTableId, secret));
  const missing = missingColumns(columns);
  if (missing.length > 0) {
    throw new ConnectorRefusal(`The Superhuman Docs table is missing columns: ${missing.join(", ")}`, 400);
  }

  const tasks = await db.Task.find(
    { project: project._id, ...NOT_ARCHIVED },
    "taskNumber title status assignee priority category dueDate customFieldValues"
  )
    .sort({ taskNumber: 1 })
    .populate<{ assignee: { fullName?: string; username: string } | null }>(
      "assignee",
      "fullName username"
    )
    .lean();

  const columnLabels = new Map(getProjectColumns(project).map((c) => [c.id, c.label]));
  // Difficulty is a project field since CP-213; the Coda table still has a column
  // for it, so it is read from the field rather than left blank
  const difficultyField = (project.customFields || []).find(
    (f: { name: string }) => f.name.toLowerCase() === "difficulty"
  );
  // Mongoose hands customFieldValues back as a Map; a lean or raw read gives a
  // plain object, and both shapes reach this route depending on the caller
  const fieldValue = (values: unknown, id: string): string => {
    if (values instanceof Map) return String(values.get(id) ?? "");
    const record = values as Record<string, unknown> | undefined;
    return String(record?.[id] ?? "");
  };
  const appUrl = await originFor(db);

  const rows: CodaTaskRow[] = tasks.map((task) => ({
    key: externalKeyOf(coda, project, task) ?? "",
    title: task.title,
    status: columnLabels.get(task.status) || task.status,
    assignee: task.assignee ? task.assignee.fullName || task.assignee.username : "",
    priority: task.priority || "",
    difficulty: difficultyField
      ? fieldValue(task.customFieldValues, String(difficultyField._id))
      : "",
    category: task.category || "",
    due: task.dueDate ? new Date(task.dueDate).toISOString().slice(0, 10) : "",
    link: appUrl ? `${appUrl}/projects/${project.key}/tasks/${task.taskNumber}` : "",
  }));

  const result = await fromUpstream(coda, () =>
    upsertTaskRows(host, project.codaDocId, project.codaTableId, secret, rows)
  );
  return {
    tasksPushed: result.pushed,
    requests: result.requests,
    // Writes are queued there; a false here means they were accepted but not yet applied
    allApplied: result.allApplied,
  };
}
