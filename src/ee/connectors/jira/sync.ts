// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import type { NextResponse } from "next/server";
import { getProjectColumns } from "@/lib/columns";
import type { ScopedDb } from "@/lib/db-scope";
import { answerSync, syncContext } from "../sync";
import { runRound } from "../tracker/round";
import { statusMap } from "../tracker/statuses";
import { jira } from "./definition";
import { jiraTracker } from "./tracker";

async function open(db: ScopedDb, projectId: string) {
  const { project, host, secret } = await syncContext(jira, db, projectId);
  return {
    projectId: String(project._id),
    columns: getProjectColumns(project),
    categories: (project.categories ?? []).map((category) => category.name),
    chosen: project.jiraStatuses ?? {},
    newItems: project.jiraIssueType && project.jiraIssueTypeSince ? { type: project.jiraIssueType, since: project.jiraIssueTypeSince } : null,
    tracker: jiraTracker({ host, email: project.jiraEmail, token: secret }, project.jiraProjectKey),
  };
}

export function syncProjectWithJira(db: ScopedDb, projectId: string): Promise<NextResponse> {
  return answerSync(async () => runRound({ db, ...(await open(db, projectId)) }));
}

export interface JiraStatusChoice {
  id: string;
  name: string;
  /** Where it lands while nobody has chosen a column for it */
  automatic: string | null;
}

export function jiraStatusChoices(db: ScopedDb, projectId: string): Promise<NextResponse> {
  return answerSync(async () => {
    const { tracker, columns } = await open(db, projectId);
    const [statuses, issueTypes] = [await tracker.statuses(), await tracker.itemTypes()];
    const map = statusMap(columns, statuses);
    return { issueTypes, statuses: statuses.map((status): JiraStatusChoice => ({ id: status.id, name: status.name, automatic: map.columnFor(status) })) };
  });
}
