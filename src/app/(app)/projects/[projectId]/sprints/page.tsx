"use client";

import { holds } from "@/lib/permissions";
import { useEffect, useState } from "react";
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { useApi } from "@/hooks/use-api";
import { ApiSprint, ApiBoardTask } from "@/types";
import { columnIdsWithRole } from "@/lib/columns";
import { resolveEstimateField, sumEstimates } from "@/lib/estimates";
import { useProjectBoard } from "@/hooks/use-project-board";
import { ProjectBoardView } from "@/components/kanban/ProjectBoardView";
import { resolveSelectedSprint } from "@/lib/sprint-selection";
import { SprintSelector } from "@/components/sprints/SprintSelector";
import { SprintHeader } from "@/components/sprints/SprintHeader";
import { PlanningView } from "@/components/sprints/PlanningView";
import { VelocityChart } from "@/components/sprints/VelocityChart";
import { SprintFormModal, SprintFormValues } from "@/components/sprints/SprintFormModal";
import { CompleteSprintDialog } from "@/components/sprints/CompleteSprintDialog";
import { NewTaskModal } from "@/components/tasks/NewTaskModal";
import { Button } from "@/components/ui/Button";
import { BoardLoadFailed } from "@/components/ui/LoadFailed";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Modal } from "@/components/ui/Modal";
import { EmptyState } from "@/components/settings/SettingsCard";
import { useToast } from "@/components/ui/Toast";
import { PageContent } from "@/components/shell/PageContent";
import { PageHeader } from "@/components/shell/PageHeader";
import { ReleaseNotesModal } from "@/ee/ai/ReleaseNotesModal";
import { SummaryModal } from "@/ee/ai/SummaryModal";
import { Loading } from "@/components/ui/Spinner";
import { ChartColumn, FileText, Plus } from "lucide-react";

function Spinner() {
  return <Loading label="Loading sprint" />;
}

export default function SprintsPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const api = useApi();
  const { toast } = useToast();

  const requested = searchParams.get("sprint");
  // Anything other than "planning" means the board — including absent, mistyped, or a
  // value left over from a feature this page never grew.
  const requestedView = searchParams.get("view") === "planning" ? "planning" : "board";

  // Starts null on purpose: passing `requested` straight through would fire
  // /tasks?sprint=<unvalidated>, which the endpoint refuses with a 400 — so a stale bookmark
  // would be an error rather than a fallback.
  const [scope, setScope] = useState<string | null>(null);
  const board = useProjectBoard(projectId, scope);

  const [editing, setEditing] = useState<ApiSprint | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [completingSprint, setCompletingSprint] = useState(false);
  const [completing, setCompleting] = useState<ApiSprint | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ApiSprint | null>(null);
  const [deletingSprint, setDeletingSprint] = useState(false);
  const [initialLoadDone, setInitialLoadDone] = useState(false);
  const [showReleaseNotes, setShowReleaseNotes] = useState(false);
  const [showSummary, setShowSummary] = useState(false);
  const [showVelocity, setShowVelocity] = useState(false);
  // The panes' own counts come straight from board.tasks, but board.applySprintChange can
  // only ever drop a task out of that list, never add one — so a task the planning view just
  // pulled in from the backlog has no other way to reach the header's done/total.
  const [planningTasks, setPlanningTasks] = useState<ApiBoardTask[] | null>(null);
  // Reset during render, not in an effect: an effect only runs after this render has
  // already committed with the new sprint's name and the outgoing sprint's counts still
  // attached to planningTasks. Resetting here lets React throw that render away before
  // anything paints, instead of one frame later.
  const [planningTasksScope, setPlanningTasksScope] = useState<string | null>(null);
  if (planningTasksScope !== scope) {
    setPlanningTasksScope(scope);
    setPlanningTasks(null);
  }

  useEffect(() => {
    if (board.loading) return;
    // A route transition away from this tab lands here too, one commit before the page
    // unmounts: the destination's URL (no ?sprint=) is already visible through `requested`,
    // which would otherwise read as "the sprint fell out of the URL" and replace it right
    // back. This guard is the only thing telling the two apart.
    if (pathname !== `/projects/${projectId}/sprints`) return;
    const next = resolveSelectedSprint(board.sprints, requested);
    if (next !== scope) setScope(next);
    if (next && next !== requested) {
      // A second writer touches this same URL (the view toggle); carry whatever it wrote
      // rather than clobbering it back to just ?sprint=.
      const suffix = requestedView === "planning" ? "&view=planning" : "";
      router.replace(`/projects/${projectId}/sprints?sprint=${next}${suffix}`);
    }
  }, [board.loading, board.sprints, requested, requestedView, scope, projectId, router, pathname]);

  function openForm(sprint: ApiSprint | null) {
    setEditing(sprint);
    setShowForm(true);
  }

  async function handleSubmit(values: SprintFormValues) {
    setSaving(true);
    try {
      if (editing) {
        await api.put(`/api/projects/${projectId}/sprints/${editing._id}`, values);
        toast("Sprint updated", "success");
      } else {
        await api.post(`/api/projects/${projectId}/sprints`, values);
        toast("Sprint created", "success");
      }
      setShowForm(false);
      board.reload();
    } catch {
      toast("Failed to save sprint", "error");
    } finally {
      setSaving(false);
    }
  }

  async function handleActivate(sprintId: string) {
    try {
      await api.put(`/api/projects/${projectId}/sprints/${sprintId}`, { status: "active" });
      toast("Sprint activated", "success");
      board.reload();
    } catch {
      toast("Failed to activate sprint", "error");
    }
  }

  async function handleComplete(sprintId: string, moveToBacklog: boolean) {
    setCompletingSprint(true);
    try {
      await api.put(`/api/projects/${projectId}/sprints/${sprintId}`, {
        status: "completed",
        moveIncompleteToBacklog: moveToBacklog,
      });
      toast("Sprint completed", "success");
      setCompleting(null);
      board.reload();
    } catch {
      toast("Failed to complete sprint", "error");
    } finally {
      setCompletingSprint(false);
    }
  }

  async function handleDelete(sprintId: string) {
    setDeletingSprint(true);
    try {
      await api.del(`/api/projects/${projectId}/sprints/${sprintId}`);
      toast("Sprint deleted", "success");
      board.reload();
    } catch {
      toast("Failed to delete sprint", "error");
    } finally {
      setDeletingSprint(false);
      setConfirmDelete(null);
    }
  }

  // sprintScopeToQuery (src/lib/sprint-scope.ts) emits a leading "?" and stops at one
  // parameter, so a second one is built by hand here rather than forced through it.
  function sprintUrl(sprintId: string, targetView: "board" | "planning"): string {
    const suffix = targetView === "planning" ? "&view=planning" : "";
    return `/projects/${projectId}/sprints?sprint=${sprintId}${suffix}`;
  }

  const selected = scope ? board.sprints.find((s) => s._id === scope) ?? null : null;
  // The one place this page decides a sprint is locked; passed down to every read-only
  // gate on this page (SprintHeader included) so they can't drift apart
  const sprintIsReadOnly = selected?.status === "completed";
  // A completed sprint offers no planning — never lets a stale ?view=planning bookmark in
  const maySprint = holds(board.project, "sprint.edit");
  const mayPlan = maySprint && holds(board.project, "task.edit");
  const view = !sprintIsReadOnly && mayPlan && requestedView === "planning" ? "planning" : "board";
  // Until this sprint's own tasks are in, `board.tasks` still holds the sprint we came from,
  // and showing them under this name would be the page stating something untrue
  const tasksLoaded = scope !== null && board.loadedScope === scope;
  const doneIds = new Set(columnIdsWithRole(board.project, "done"));
  const liveBoardTasks = board.tasks.filter((t) => !t.archivedAt);
  // The planning view's own merged list is the truth while it's mounted, since it is the
  // only place a task moved in from the backlog exists; the sprint list's own counts stand
  // in until the first round trip lands, and board.tasks after that
  const doneCount =
    view === "planning" && planningTasks
      ? planningTasks.filter((t) => doneIds.has(t.status)).length
      : tasksLoaded
        ? liveBoardTasks.filter((t) => doneIds.has(t.status)).length
        : selected?.doneCount ?? 0;
  const totalCount =
    view === "planning" && planningTasks
      ? planningTasks.length
      : tasksLoaded
        ? liveBoardTasks.length
        : selected?.taskCount ?? 0;
  const estimateField = resolveEstimateField(board.project);
  const estimateFieldId = estimateField?._id ?? "";
  // Also gates the Velocity button: VelocityChart itself renders null with zero
  // completed sprints, so there would be nothing to open either
  const hasCompletedSprint = board.sprints.some((s) => s.status === "completed");
  const canShowVelocity = !!estimateField && hasCompletedSprint;
  const estimateTotal =
    view === "planning" && planningTasks
      ? sumEstimates(planningTasks, estimateFieldId)
      : tasksLoaded
        ? sumEstimates(liveBoardTasks, estimateFieldId)
        : selected?.estimateTotal ?? 0;
  const estimateDone =
    view === "planning" && planningTasks
      ? sumEstimates(planningTasks.filter((t) => doneIds.has(t.status)), estimateFieldId)
      : tasksLoaded
        ? sumEstimates(liveBoardTasks.filter((t) => doneIds.has(t.status)), estimateFieldId)
        : selected?.estimateDone ?? 0;
  const estimate = estimateField
    ? { total: estimateTotal, done: estimateDone, label: estimateField.name }
    : undefined;

  // Latches once, on the first render where there is nothing left to wait for, and never
  // resets — a later sprint switch is ProjectBoardView's own loadedScope/scope gate, not this
  useEffect(() => {
    if (initialLoadDone || !board.project) return;
    if (board.sprints.length === 0 || tasksLoaded) setInitialLoadDone(true);
  }, [initialLoadDone, board.project, board.sprints.length, tasksLoaded]);

  if (board.loading || (!board.project && !board.loadError)) return <Spinner />;

  if (!board.project) {
    return <BoardLoadFailed reason={board.loadFailure} onRetry={board.reload} />;
  }

  if (!initialLoadDone) return <Spinner />;

  return (
    <div className="lg:-mx-4 lg:flex lg:min-h-0 lg:flex-1 lg:flex-col lg:overflow-hidden lg:px-4">
      <PageHeader
        title="Sprints"
        subtitle={
          board.sprints.length === 1 ? "1 sprint" : `${board.sprints.length} sprints`
        }
        actions={
          <div className="flex gap-2">
            {selected && !sprintIsReadOnly && holds(board.project, "task.create") && (
              <Button size="sm" variant="secondary" onClick={() => board.setShowNewTask(true)}>
                Create Task
              </Button>
            )}
            {holds(board.project, "ai.use") && (
              <Button size="sm" variant="secondary" onClick={() => setShowReleaseNotes(true)} aria-label="Release notes" title="Release Notes">
                <FileText aria-hidden className="h-4 w-4 @2xl:hidden" />
                <span className="hidden @2xl:inline">Release Notes</span>
              </Button>
            )}
            {canShowVelocity && (
              <Button size="sm" variant="secondary" onClick={() => setShowVelocity(true)} aria-label="Velocity" title="Velocity">
                <ChartColumn aria-hidden className="h-4 w-4 @2xl:hidden" />
                <span className="hidden @2xl:inline">Velocity</span>
              </Button>
            )}
            {maySprint && (
              <Button size="sm" onClick={() => openForm(null)} aria-label="New Sprint" title="New Sprint">
                <Plus aria-hidden className="h-4 w-4 @2xl:hidden" />
                <span className="hidden @2xl:inline">New Sprint</span>
              </Button>
            )}
          </div>
        }
      />

      <PageContent width="full" fill>
        {board.sprints.length === 0 ? (
          <EmptyState
            page
            action={
              maySprint && (
                <Button size="sm" onClick={() => openForm(null)}>
                  Create Your First Sprint
                </Button>
              )
            }
          >
            No sprints yet
          </EmptyState>
        ) : (
          <div className="lg:-mr-10 lg:flex lg:min-h-0 lg:flex-1 lg:overflow-hidden">
            <SprintSelector
              sprints={board.sprints}
              selectedId={scope}
              onSelect={(id) => router.push(sprintUrl(id, view))}
            />
            <div className="min-w-0 lg:flex lg:min-h-0 lg:flex-1 lg:flex-col lg:overflow-hidden lg:pl-5 lg:pr-10">
              {selected ? (
                <>
                  <SprintHeader
                    sprint={selected}
                    sprints={board.sprints}
                    doneCount={doneCount}
                    totalCount={totalCount}
                    canMeasureDone={doneIds.size > 0}
                    estimate={estimate}
                    readOnly={sprintIsReadOnly}
                    view={view}
                    onViewChange={(next) => router.push(sprintUrl(selected._id, next))}
                    canPlan={mayPlan}
                    onActivate={maySprint ? () => handleActivate(selected._id) : undefined}
                    onComplete={maySprint ? () => setCompleting(selected) : undefined}
                    onEdit={maySprint ? () => openForm(selected) : undefined}
                    onSummary={holds(board.project, "ai.use") ? () => setShowSummary(true) : undefined}
                    onDelete={holds(board.project, "sprint.delete") ? () => setConfirmDelete(selected) : undefined}
                    onSelectSprint={(id) => router.push(sprintUrl(id, view))}
                  />
                  {view === "planning" ? (
                    <>
                      <PlanningView
                        projectId={projectId}
                        board={board}
                        sprintId={selected._id}
                        onTasksChange={setPlanningTasks}
                      />
                      <NewTaskModal
                        projectId={projectId}
                        project={board.project}
                        sprints={board.sprints}
                        scope={scope}
                        open={board.showNewTask}
                        onClose={() => board.setShowNewTask(false)}
                        onSaved={() => {
                          board.setShowNewTask(false);
                          board.reload();
                        }}
                      />
                    </>
                  ) : (
                    <ProjectBoardView
                      board={board}
                      readOnly={sprintIsReadOnly}
                      pinViewMode="board"
                      emptyState={
                        <div className="flex flex-col items-center justify-center py-16 text-center">
                          <h2 className="text-title-md text-text-muted mb-2">
                            No tasks in this sprint
                          </h2>
                        </div>
                      }
                    />
                  )}
                </>
              ) : (
                <Spinner />
              )}
            </div>
          </div>
        )}
      </PageContent>

      {showVelocity && (
        <Modal open onClose={() => setShowVelocity(false)} title="Velocity">
          <VelocityChart sprints={board.sprints} />
        </Modal>
      )}

      {showSummary && (
        <SummaryModal
          projectId={projectId}
          sprints={board.sprints}
          initialKind="sprint"
          initialSprintId={selected?._id ?? null}
          onClose={() => setShowSummary(false)}
        />
      )}

      {showReleaseNotes && (
        <ReleaseNotesModal
          projectId={projectId}
          sprints={board.sprints}
          initialSprintId={selected?._id ?? null}
          onClose={() => setShowReleaseNotes(false)}
        />
      )}

      {showForm && (
        <SprintFormModal
          sprints={board.sprints}
          editing={editing}
          saving={saving}
          onSubmit={handleSubmit}
          onClose={() => setShowForm(false)}
        />
      )}

      {completing && (
        <CompleteSprintDialog
          sprint={completing}
          completing={completingSprint}
          onComplete={(moveToBacklog) => handleComplete(completing._id, moveToBacklog)}
          onClose={() => setCompleting(null)}
        />
      )}

      <ConfirmDialog
        open={!!confirmDelete}
        onClose={() => setConfirmDelete(null)}
        onConfirm={() => confirmDelete && handleDelete(confirmDelete._id)}
        title={`Delete Sprint "${confirmDelete?.name ?? ""}"?`}
        message="Its tasks stay where they are, outside any sprint."
        confirmLabel="Delete"
        loading={deletingSprint}
      />
    </div>
  );
}
