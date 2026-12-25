"use client";

import { holds } from "@/lib/permissions";
import { useEffect, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { ApiProject, ApiBoardTask } from "@/types";
import { columnIdsWithRole } from "@/lib/columns";
import { useProjectBoard } from "@/hooks/use-project-board";
import { ProjectBoardView } from "@/components/kanban/ProjectBoardView";
import { useCanonicalUrl } from "@/hooks/use-canonical-url";
import { projectPath } from "@/lib/urls";
import { PageContent } from "@/components/shell/PageContent";
import { BoardHeader } from "@/components/kanban/BoardHeader";
import { SummaryModal } from "@/ee/ai/SummaryModal";
import { useEntitlement } from "@/hooks/use-entitlement";
import { sprintScopeFromParam, sprintScopeToQuery, isSprintScopeShape } from "@/lib/sprint-scope";
import { APP_NAME } from "@/lib/brand";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { BoardLoadFailed } from "@/components/ui/LoadFailed";
import { TokenRejectedBanner } from "@/components/kanban/TokenRejectedBanner";
import { AgentSetupBanner } from "@/components/kanban/AgentSetupBanner";
import { Loading } from "@/components/ui/Spinner";

function boardDocumentTitle(project: ApiProject | null, tasks: ApiBoardTask[]): string | null {
  if (!project) return null;
  // By role: a board that renamed these columns counted nothing and showed a bare project name
  const approved = new Set(columnIdsWithRole(project, "approved"));
  const active = new Set(columnIdsWithRole(project, "active"));
  const live = tasks.filter((t) => !t.archivedAt);
  const todoCount = live.filter((t) => approved.has(t.status)).length;
  const inProgressCount = live.filter((t) => active.has(t.status)).length;
  const parts: string[] = [];
  if (inProgressCount > 0) parts.push(`${inProgressCount} in progress`);
  if (todoCount > 0) parts.push(`${todoCount} todo`);
  const suffix = parts.length > 0 ? ` (${parts.join(", ")})` : "";
  return `${project.name}${suffix} | ${APP_NAME}`;
}

export default function KanbanPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [showSummary, setShowSummary] = useState(false);
  const summaryEntitlement = useEntitlement("ai.digest");

  // Scope lives in the URL so it survives a reload and can be shared;
  // filters stay in localStorage
  const rawScope = searchParams.get("sprint");
  const scope = sprintScopeFromParam(rawScope);
  const board = useProjectBoard(projectId, scope, { windowDone: true });

  useEffect(() => {
    // A stale bookmark or a link to a deleted sprint falls back to the unscoped board;
    // leaving the bad value in the URL would just re-trigger the fallback every reload.
    // Native, not router.replace: this page sits under an @modal parallel route, and a
    // soft navigation risks waking it the way useCanonicalUrl already found out.
    const trimmed = rawScope?.trim();
    if (trimmed && !isSprintScopeShape(trimmed)) {
      window.history.replaceState(null, "", projectPath(projectId) + window.location.hash);
    }
  }, [rawScope, projectId]);

  useCanonicalUrl(board.project?.key);
  useDocumentTitle(boardDocumentTitle(board.project, board.tasks));

  if (board.loading || (!board.project && !board.loadError)) {
    return <Loading label="Loading the board" />;
  }

  if (!board.project) {
    return <BoardLoadFailed reason={board.loadFailure} onRetry={board.reload} />;
  }

  return (
    <div className="lg:-mx-4 lg:flex-1 lg:min-h-0 lg:flex lg:flex-col lg:overflow-hidden lg:px-4">
      <BoardHeader
        projectName={board.project.name}
        projectIcon={board.project.icon}
        projectDescription={board.project.description}
        sprints={board.sprints}
        scope={scope}
        onScopeChange={(next) => router.push(projectPath(projectId) + sprintScopeToQuery(next))}
        viewMode={board.viewMode}
        onViewModeChange={board.setViewMode}
        onRefresh={board.reload}
        onNewTask={holds(board.project, "task.create") ? () => board.setShowNewTask(true) : undefined}
        onSummary={holds(board.project, "ai.use") ? () => setShowSummary(true) : undefined}
        summaryOnPhone={summaryEntitlement.entitled}
      />
      <PageContent width="full" fill>
        <TokenRejectedBanner project={board.project} />
        <AgentSetupBanner project={board.project} looksEmpty={!board.tasks.some((task) => !task.archivedAt)} />
        <ProjectBoardView
          board={board}
          onScopeChange={(next) => router.push(projectPath(projectId) + sprintScopeToQuery(next))}
        />
      </PageContent>
      {showSummary && (
        <SummaryModal
          projectId={projectId}
          sprints={board.sprints}
          initialKind="standup"
          initialSprintId={null}
          onClose={() => setShowSummary(false)}
        />
      )}
    </div>
  );
}
