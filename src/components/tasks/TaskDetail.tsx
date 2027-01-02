"use client";

import { creationRights, holds, mayOnTask } from "@/lib/permissions";
import { taskStanding } from "@/lib/task-standing";
import { useCallback, useEffect, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useMoveQuestion, type MoveAnswers } from "@/hooks/use-move-question";
import { emitBoardRefresh, subscribeBoardRefresh } from "@/lib/board-refresh";
import { taskPath } from "@/lib/urls";
import { duplicatePayload } from "@/lib/task-duplicate";
import { agoOrOn, timeAgo } from "@/lib/time";
import { useAuth } from "@/hooks/use-auth";
import {
  ApiAgent,
  ApiHandoverReadiness,
  ApiProject,
  ApiSprint,
  ApiTask,
  ApiUserSummary,
  RunConflict,
} from "@/types";
import { useStore } from "@/app/(app)/agents/store";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { APP_NAME } from "@/lib/brand";
import { approvalAsked } from "@/lib/column-rules";
import { columnFor, effectiveColumns } from "@/lib/columns";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Modal } from "@/components/ui/Modal";
import { MoveQuestionDialog } from "@/components/tasks/RefusedMove";
import { TaskForm } from "@/components/tasks/TaskForm";
import { TaskActivityPanel } from "@/components/tasks/TaskActivityPanel";
import { DecisionPanel } from "@/components/tasks/DecisionPanel";
import { BoardRuleDialog } from "@/components/settings/BoardRuleDialog";
import { EarlierQuestions } from "@/components/tasks/EarlierQuestions";
import { carriesOutAPlan, QuestionPanel, waitsAfterARejection } from "@/components/tasks/QuestionPanel";
import { SendBackPanel } from "@/components/tasks/SendBackPanel";
import { DuplicatesCheck } from "@/ee/ai/DuplicatesCheck";
import { TriagePanel } from "@/ee/ai/TriagePanel";
import { ExecutionPanel } from "@/components/tasks/ExecutionPanel";
import { projectRunsWorkers } from "@/lib/worker-gate";
import { HoldPanel } from "@/components/tasks/HoldPanel";
import { useToast } from "@/components/ui/Toast";
import { GitlabActivity } from "@/components/tasks/GitlabActivity";
import { CriteriaSection } from "@/components/tasks/detail/CriteriaSection";
import { DescriptionSection } from "@/components/tasks/detail/DescriptionSection";
import { InlineTitle } from "@/components/tasks/detail/InlineTitle";
import { LinkedWork } from "@/components/tasks/detail/LinkedWork";
import { MobileCommentBar } from "@/components/tasks/detail/MobileCommentBar";
import { MobileSummary } from "@/components/tasks/detail/MobileSummary";
import { PropertyRail, type AgentsStatus } from "@/components/tasks/detail/PropertyRail";
import { assigneeToShow } from "@/components/tasks/detail/assignee-display";
import { TaskTopBar } from "@/components/tasks/detail/TaskTopBar";
import { useScrolledBehind } from "@/components/tasks/detail/atoms";
import { useTaskEditor } from "@/components/tasks/detail/useTaskEditor";
import type { Trigger } from "@/hooks/use-trigger-autocomplete";
import { useEditorTriggers } from "@/hooks/use-editor-triggers";
import { useOpenTask } from "@/hooks/use-open-task";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Button } from "@/components/ui/Button";
import { boardRefusal, MISSING_PAGE_MESSAGE } from "@/lib/board-load-failure";
import { NotFoundExperience } from "@/components/not-found/NotFoundExperience";
import { withAiMark } from "@/lib/pm/username";
import { Loading } from "@/components/ui/Spinner";

interface TaskDetailProps {
  projectId: string;
  taskId: string;
  /** Back to the board: the page navigates, the modal just closes */
  onClose: () => void;
  onLoaded?: (task: ApiTask, project: ApiProject) => void;
}

function statusOf(err: unknown): number | undefined {
  return (err as { status?: number } | null)?.status;
}

function readRefusal(err: unknown): string | null {
  const status = statusOf(err);
  if (status === 404 || status === 400) return MISSING_PAGE_MESSAGE;
  return boardRefusal(err);
}

export function TaskDetail({ projectId, taskId, onClose, onLoaded }: TaskDetailProps) {
  const api = useApi();
  const { toast } = useToast();

  const [task, setTask] = useState<ApiTask | null>(null);
  const [project, setProject] = useState<ApiProject | null>(null);
  const [sprints, setSprints] = useState<ApiSprint[]>([]);
  const [readiness, setReadiness] = useState<ApiHandoverReadiness | null>(null);
  const agentStore = useStore();
  const agentCatalog: AgentCatalog = {
    agents: agentStore.allAgents,
    status: agentStore.failed ? "failed" : agentStore.loading ? "loading" : "loaded",
    retrying: agentStore.failed && agentStore.loading,
    retry: agentStore.retry,
  };
  const [users, setUsers] = useState<ApiUserSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const shown = useRef(false);
  const localWrites = useRef(0);
  const changeTask = useCallback((updater: (prev: ApiTask | null) => ApiTask | null) => {
    localWrites.current += 1;
    setTask(updater);
  }, []);
  const noteAutosave = useCallback(() => {
    localWrites.current += 1;
  }, []);
  // Whole-task reloads finish on their slowest read, so their readiness can land after a newer one
  const readinessReads = useRef({ issued: 0, shown: 0 });
  const showReadiness = (read: number, value: ApiHandoverReadiness | null) => {
    if (read <= readinessReads.current.shown) return;
    readinessReads.current.shown = read;
    setReadiness(value);
  };

  const reload = useRef<() => Promise<void>>(async () => {});
  // A refused write keeps the editor, so what was typed can still be copied; a 403 may mean the task
  // changed hands rather than the board being lost, and only the read that follows can tell
  const refuse = useCallback((err: unknown, reading = false) => {
    if (!reading) {
      if (statusOf(err) === 403) void reload.current();
      return false;
    }
    const refused = readRefusal(err);
    if (!refused) return false;
    setRefusal(refused);
    setTask(null);
    return true;
  }, []);

  const loadData = useCallback(async () => {
    const readinessRead = ++readinessReads.current.issued;
    try {
      for (;;) {
        const wrote = localWrites.current;
        const [t, p, s, r] = await Promise.all([
          api.get(`/api/projects/${projectId}/tasks/${taskId}`),
          api.get(`/api/projects/${projectId}`),
          api.get(`/api/projects/${projectId}/sprints`),
          api.get(`/api/projects/${projectId}/handover`).catch(() => null),
        ]);
        // A change made here while this read was in flight may be missing from it: read again
        if (localWrites.current !== wrote) continue;
        setTask(t);
        setProject(p);
        setSprints(s);
        showReadiness(readinessRead, r ?? null);
        setRefusal(null);
        shown.current = true;
        onLoaded?.(t, p);
        break;
      }
    } catch (err) {
      // With nothing on screen the page itself says so; a toast would say it twice
      if (!refuse(err, true) && shown.current) toast("Failed to load task", "error");
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, taskId]);
  reload.current = loadData;

  useEffect(() => {
    shown.current = false;
    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [taskId]);

  // /api/users is admin-only, so this used to leave every non-admin with an empty picker and a
  // task that IS assigned rendering as "Unassigned" (BP-400)
  useEffect(() => {
    api
      .get(`/api/projects/${projectId}/assignable-users`)
      .then(setUsers)
      .catch(() => setUsers([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  // Connecting or resuming a machine happens in another window; coming back should show it
  useEffect(() => {
    // Coming back to the tab fires both events; one read answers both
    let inFlight = false;
    function reread() {
      if (document.visibilityState === "hidden" || inFlight) return;
      inFlight = true;
      const read = ++readinessReads.current.issued;
      api
        .get(`/api/projects/${projectId}/handover`)
        .then((r) => showReadiness(read, r))
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    }
    window.addEventListener("focus", reread);
    document.addEventListener("visibilitychange", reread);
    return () => {
      window.removeEventListener("focus", reread);
      document.removeEventListener("visibilitychange", reread);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  // The board was not the only view going stale on a PM write — this view never reloaded
  // at all, so it kept editing a task that had moved underneath it
  useEffect(() => subscribeBoardRefresh(projectId, loadData), [projectId, loadData]);

  const failed = (message: string, onRetry?: () => void) => (
    <div>
      <div className="flex justify-end px-4 pt-3">
        <Button size="sm" variant="secondary" onClick={onClose}>
          Close
        </Button>
      </div>
      <LoadFailed className="py-12" message={message} onRetry={onRetry} busy={retrying} />
    </div>
  );

  if (refusal) return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="flex justify-end px-4 pt-3">
        <Button size="sm" variant="secondary" onClick={onClose}>Close</Button>
      </div>
      <NotFoundExperience />
    </div>
  );

  if (!loading && (!task || !project)) {
    return failed("Failed to load this task.", async () => {
      setRetrying(true);
      await loadData();
      setRetrying(false);
    });
  }

  if (loading || !task || !project) {
    return <Loading label="Loading the task" />;
  }

  return (
    <TaskDetailView
      key={task._id}
      projectId={projectId}
      task={task}
      project={project}
      sprints={sprints}
      agentCatalog={agentCatalog}
      users={users}
      readiness={readiness}
      onClose={onClose}
      onReload={loadData}
      onTaskChange={changeTask}
      onAutosaved={noteAutosave}
      onRefused={(err) => refuse(err)}
    />
  );
}

interface AgentCatalog {
  agents: ApiAgent[];
  status: AgentsStatus;
  retrying: boolean;
  retry: () => void;
}

interface TaskDetailViewProps {
  projectId: string;
  task: ApiTask;
  project: ApiProject;
  sprints: ApiSprint[];
  agentCatalog: AgentCatalog;
  users: ApiUserSummary[];
  readiness: ApiHandoverReadiness | null;
  onClose: () => void;
  onReload: () => void | Promise<void>;
  onTaskChange: (updater: (prev: ApiTask | null) => ApiTask | null) => void;
  onAutosaved: () => void;
  onRefused: (err: unknown) => boolean;
}

function TaskDetailView({
  projectId,
  task,
  project,
  sprints,
  agentCatalog,
  users,
  readiness,
  onClose,
  onReload,
  onTaskChange,
  onAutosaved,
  onRefused,
}: TaskDetailViewProps) {
  const api = useApi();
  const openTask = useOpenTask();
  const { user: currentUser, isAdmin } = useAuth();
  const { toast } = useToast();

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [scrollBox, setScrollBox] = useState<HTMLElement | null>(null);
  const [titleBehindBar, watchTitle] = useScrolledBehind(scrollBox);
  // Deliberately its own state rather than a question about a move: the two dialogs say different
  // things about what is lost, and one is undoable while the other is not (BP-337)
  const [heldDelete, setHeldDelete] = useState<RunConflict | null>(null);
  const [addingChild, setAddingChild] = useState(false);
  const [addingChildSaving, setAddingChildSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [archiving, setArchiving] = useState(false);
  // Its own state like heldDelete: archiving takes the task off the machine, nothing more
  const [heldArchive, setHeldArchive] = useState<RunConflict | null>(null);
  const held = project.permissions ?? [];
  const standing = taskStanding(project, task, currentUser?._id);
  const canDelete = mayOnTask(held, "delete", standing);
  const may = {
    edit: mayOnTask(held, "edit", standing),
    move: mayOnTask(held, "move", standing),
    watch: holds(project, "task.watch"),
    create: holds(project, "task.create"),
    archive: mayOnTask(held, "archive", standing),
    comment: holds(project, "task.comment"),
  };
  const mayOverride = holds(project, "column.override");
  const archivedAt = task.archivedAt ?? null;
  const [commentRefreshKey, setCommentRefreshKey] = useState(0);
  const [historyWrites, setHistoryWrites] = useState(0);
  const wroteHistory = () => setHistoryWrites((n) => n + 1);
  const moveQuestions = useMoveQuestion({
    failed: "Failed to update status",
    onMoved: () => {
      wroteHistory();
      emitBoardRefresh(projectId);
    },
    onSettled: () => void onReload(),
    // The refusal is in the history, and GitHub was asked about the pull requests before it
    onRefusedByRules: () => {
      wroteHistory();
      void onReload();
    },
  });

  // What a run leaves behind is a comment and a history row, and neither is part of the task itself
  const rereadAfterRun = useCallback(async () => {
    await onReload();
    setCommentRefreshKey((k) => k + 1);
    setHistoryWrites((n) => n + 1);
  }, [onReload]);

  const { draft, set, autoSaveState, autoSaveError, retry, saveNow, savedCount } = useTaskEditor(
    projectId,
    task,
    onRefused,
    onAutosaved
  );

  const columns = effectiveColumns(project.columns);
  const question = task.question;
  const lastRun = task.proof?.lastRunWithoutPullRequest;
  const askedByLastRun =
    lastRun?.outcome === "blocked" &&
    question?.askedBy.kind === "worker" &&
    question.state !== "closed" &&
    (!question.answer || question.answer.at > lastRun.at);
  const waitsOnTheQuestion =
    (question?.state === "open" && columnFor({ columns }, task.status)?.role !== "done") ||
    !!task.handover ||
    waitsAfterARejection(task) ||
    carriesOutAPlan(task);
  // Once shown it stays for the visit: what somebody is typing must outlive whatever settles the question
  const [questionShown, setQuestionShown] = useState(waitsOnTheQuestion);
  if (waitsOnTheQuestion && !questionShown) setQuestionShown(true);
  const canMakeRules = projectRunsWorkers(project?.worker) && holds(project, "agent.manage");
  const [ruleDraft, setRuleDraft] = useState<string | null>(null);
  const onMakeRule = canMakeRules ? setRuleDraft : undefined;
  const earlierQuestions = [
    ...(question && !questionShown ? [question] : []),
    ...[...(task.earlierQuestions ?? [])].reverse(),
  ];
  // What a written task key is measured against. Former keys included, because this board renamed
  // itself once and everything written before that still says the old prefix.
  const scope = { key: project.key, formerKeys: project.formerKeys };
  const triggers = useEditorTriggers(projectId, project.key, users);
  const taskKey = `${project.key}-${task.taskNumber}`;
  useDocumentTitle(`${taskKey} ${draft.title.trim() || task.title} | ${APP_NAME}`);
  // Not a plain lookup in the roster: that holds only people who reach the board, so a task
  // assigned before somebody lost access resolved to nothing and the mobile chip printed
  // "Unassigned" over it. Same rule the rail's picker uses, so the two cannot disagree.
  const assignee = assigneeToShow(users, draft.assignee, task.assignee);
  // A task's creator is required, so a reference that resolves to nobody is a deleted account
  const reporter =
    task.createdBy && typeof task.createdBy === "object"
      ? withAiMark(task.createdBy.fullName, task.createdBy.username)
      : task.createdBy === null
        ? "Deleted user"
        : null;
  const reporterUsername =
    task.createdBy && typeof task.createdBy === "object" ? task.createdBy.username : null;
  const watching = !!currentUser && (task.watchers || []).includes(currentUser._id);
  const projectDefaultAgent = project.worker?.agent ? String(project.worker.agent) : undefined;

  // Reloaded either way, and awaited so the button does not come back before the notice changes
  const acceptHandover = useCallback(async () => {
    try {
      await api.post(`/api/projects/${projectId}/tasks/${task._id}/accept`, {});
      wroteHistory();
      emitBoardRefresh(projectId);
    } catch (err) {
      toast(err instanceof Error && err.message ? err.message : "Failed to accept the hand-over", "error");
    }
    await onReload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, projectId, task._id, onReload, toast]);

  const handleFileUpload = useCallback(
    async (file: File): Promise<string> => {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("projectId", projectId);
      const result = await api.upload("/api/uploads", formData);
      return result.markdown;
    },
    [api, projectId]
  );

  async function handleStatusChange(status: string) {
    const patch = (answers: MoveAnswers = {}) =>
      api.patch(`/api/projects/${projectId}/tasks/${task._id}/status`, { status, ...answers });
    // A rule reads what the server holds, and a criterion ticked a moment ago may not be there yet
    if (!(await saveNow())) {
      toast(`${taskKey} not moved: your changes are not saved`, "error");
      return;
    }
    try {
      await patch();
      wroteHistory();
      emitBoardRefresh(projectId);
      // A status change ends any run the task was under, and the server clears the execution phase
      // in the same write — so patching status alone would leave the panel asserting a live run the
      // user just stopped, counting up from a snapshot that is no longer true
      await onReload();
    } catch (err) {
      // The board asks before taking a task off a worker; the detail view reaches the same refusal
      // through the same endpoint and has to offer the same way out, or the only answer here is an
      // error message for something that is not an error.
      if (moveQuestions.ask(err, { taskKey, write: patch })) return;
      if (onRefused(err)) return;
      toast("Failed to update status", "error");
    }
  }

  async function handleToggleWatch() {
    try {
      const res = await api.post(`/api/projects/${projectId}/tasks/${task._id}/watch`, {});
      onTaskChange((prev) => {
        if (!prev || !currentUser) return prev;
        const watchers = res.watching
          ? [...(prev.watchers || []), currentUser._id]
          : (prev.watchers || []).filter((w: string) => w !== currentUser._id);
        return { ...prev, watchers };
      });
      toast(res.watching ? "Watching task" : "Unwatched task", "success");
    } catch {
      toast("Failed to toggle watch", "error");
    }
  }

  async function handleDuplicate() {
    try {
      // What a copy carries, and what it deliberately leaves behind, is decided in one place —
      // the board's context menu duplicates through the same payload
      const created = await api.post(`/api/projects/${projectId}/tasks`, duplicatePayload(task));
      toast("Task duplicated", "success");
      openTask(taskPath(projectId, created.taskNumber));
    } catch {
      toast("Failed to duplicate task", "error");
    }
  }

  async function handleDelete(force?: boolean) {
    setDeleting(true);
    try {
      await api.del(
        `/api/projects/${projectId}/tasks/${task._id}`,
        force ? { force: true } : undefined
      );
      toast("Task deleted", "success");
      // Cleared rather than left to the screen going away: the flag now refuses the confirmation's
      // own ways out, and "the component will unmount" is a promise about a navigation, not about
      // this line (BP-565).
      setDeleting(false);
      setConfirmDelete(false);
      setHeldDelete(null);
      onClose();
    } catch (err) {
      // The same shape the status change already handles, and it has to be handled here for a
      // stronger reason: a status change takes the task off the worker, a delete takes the task.
      // A toast would report an error for something that is a question (BP-337).
      const failure = err as { status?: number; body?: { runConflict?: RunConflict } };
      if (failure?.status === 409 && failure.body?.runConflict) {
        setDeleting(false);
        setConfirmDelete(false);
        setHeldDelete(failure.body.runConflict);
        return;
      }
      toast("Failed to delete task", "error");
      setDeleting(false);
      setConfirmDelete(false);
      setHeldDelete(null);
    }
  }

  async function handleArchive(force?: boolean) {
    setArchiving(true);
    try {
      const updated = await api.post(
        `/api/projects/${projectId}/tasks/${task._id}/archive`,
        force ? { force: true } : {}
      );
      onTaskChange((prev) => (prev ? { ...prev, archivedAt: updated.archivedAt } : prev));
      wroteHistory();
      emitBoardRefresh(projectId);
      toast("Task archived", "success");
      setHeldArchive(null);
    } catch (err) {
      const failure = err as { status?: number; body?: { runConflict?: RunConflict } };
      if (failure?.status === 409 && failure.body?.runConflict) {
        setHeldArchive(failure.body.runConflict);
      } else {
        setHeldArchive(null);
        toast("Failed to archive task", "error");
      }
    } finally {
      setArchiving(false);
    }
  }

  async function handleRestore(): Promise<boolean> {
    setArchiving(true);
    try {
      await api.del(`/api/projects/${projectId}/tasks/${task._id}/archive`);
      onTaskChange((prev) => (prev ? { ...prev, archivedAt: null } : prev));
      wroteHistory();
      emitBoardRefresh(projectId);
      // Whether its question can be answered now is the server's word
      if (question?.state === "open") await onReload();
      toast("Task restored", "success");
      return true;
    } catch {
      toast("Failed to restore task", "error");
      return false;
    } finally {
      setArchiving(false);
    }
  }

  async function restoreFromBanner() {
    if (await handleRestore()) {
      scrollBox?.focus();
    }
  }

  function requestArchive() {
    setDetailsOpen(false);
    void handleArchive();
  }

  function requestDelete() {
    setDetailsOpen(false);
    setConfirmDelete(true);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <TaskTopBar
        projectName={project.name}
        projectRef={project.key}
        taskKey={taskKey}
        taskNumber={task.taskNumber}
        title={draft.title}
        showTitle={titleBehindBar}
        columns={columns}
        status={task.status}
        onStatusChange={handleStatusChange}
        watching={watching}
        watcherCount={(task.watchers || []).length}
        onToggleWatch={handleToggleWatch}
        onDuplicate={handleDuplicate}
        onAddChild={() => setAddingChild(true)}
        archived={!!archivedAt}
        canDelete={canDelete}
        onArchive={requestArchive}
        onRestore={handleRestore}
        onDelete={requestDelete}
        onClose={onClose}
        may={may}
      />

      {archivedAt && (
        <div
          data-testid="archived-banner"
          role="status"
          className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border bg-bg-input px-4 py-2.5 text-sm text-text-muted sm:px-7"
        >
          <span>
            <strong className="font-medium text-text">Archived</strong> {agoOrOn(archivedAt)}. This
            task is hidden from the board and every list; it can still be opened from its link.
          </span>
          {may.archive && (
            <Button size="sm" variant="secondary" onClick={restoreFromBanner} disabled={archiving}>
              Restore
            </Button>
          )}
        </div>
      )}

      <div
        ref={setScrollBox}
        tabIndex={-1}
        data-testid="task-scroll"
        className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
      >
        <div className="grid shrink-0 max-lg:grow lg:grid-cols-[minmax(0,1fr)_312px]">
          <div
            className="flex min-w-0 flex-col gap-6 px-4 py-6 pb-28 sm:px-7
              lg:border-r lg:border-border lg:pb-6"
          >
            <div className="flex flex-col gap-2">
              <div ref={watchTitle}>
                <InlineTitle value={draft.title} onChange={(value) => set("title", value)} readOnly={!may.edit} />
              </div>
              <div className="flex flex-wrap items-center gap-2 px-1.5 text-xs text-text-muted">
                <span>
                  Created{" "}
                  {new Date(task.createdAt).toLocaleDateString(undefined, {
                    day: "numeric",
                    month: "short",
                  })}
                  {reporter ? ` by ${reporter}` : ""}
                </span>
                <span aria-hidden className="opacity-40">
                  •
                </span>
                <span>Edited {timeAgo(task.updatedAt)}</span>
                {(may.edit || autoSaveState === "error") && (
                  <span aria-hidden className="opacity-40">
                    •
                  </span>
                )}
                {/* One live region across all four states: parked in the non-error branch it
                    unmounted on failure, so the refusal was announced to nobody. */}
                {(may.edit || autoSaveState === "error") && (
                  <span
                    aria-live="polite"
                    className={autoSaveState === "saved" ? "text-success" : ""}
                  >
                    {autoSaveState === "error" && !may.edit ? (
                      <span className="text-danger">⚠ {(autoSaveError || "Save failed").replace(/\.$/, "")}</span>
                    ) : autoSaveState === "error" ? (
                      <Button type="button" variant="linkDanger" size="sm" onClick={retry}>
                        ⚠ {(autoSaveError || "Save failed").replace(/\.$/, "")}. Retry
                      </Button>
                    ) : autoSaveState === "saving" ? (
                      "Saving…"
                    ) : (
                      "All changes saved"
                    )}
                  </span>
                )}
              </div>
            </div>

            {question && questionShown && (
              <QuestionPanel
                projectId={projectId}
                task={{ ...task, question }}
                columns={columns}
                viewerId={currentUser?._id}
                mayMove={may.edit && may.move}
                scope={scope}
                onAnswered={async (reply) => {
                  onTaskChange((prev) => (prev ? { ...prev, status: reply.status, question: reply.question } : prev));
                  wroteHistory();
                  emitBoardRefresh(projectId);
                  await onReload();
                }}
                onReload={async () => onReload()}
                onMove={handleStatusChange}
                onMakeRule={onMakeRule}
              />
            )}

            <SendBackPanel
              key={task._id}
              projectId={projectId}
              task={task}
              onSent={async (reply) => {
                onTaskChange((prev) => (prev ? { ...prev, status: reply.status } : prev));
                wroteHistory();
                emitBoardRefresh(projectId);
                await onReload();
              }}
              onReload={async () => onReload()}
            />

            <MobileSummary
              draft={draft}
              assignee={assignee}
              categories={project.categories || []}
              onOpenDetails={() => setDetailsOpen(true)}
            />

            <DescriptionSection
              value={draft.description}
              onChange={(value) => set("description", value)}
              onFileUpload={handleFileUpload}
              scope={scope}
              triggers={triggers}
              collapsible
              readOnly={!may.edit}
            />

            <CriteriaSection
              items={draft.checklist}
              triggers={triggers}
              scope={scope}
              onChange={(items) => set("checklist", items)}
              readOnly={!may.edit}
              besideProof={!!task.proof}
            />

            <ExecutionPanel
              projectId={projectId}
              taskId={task._id}
              execution={task.execution}
              lastRun={askedByLastRun ? null : lastRun}
              awaitsRun={!!task.agent && !archivedAt && projectRunsWorkers(project.worker) && columnFor({ columns }, task.status)?.role === "approved"}
              lastRunJournal={task.lastRunJournal}
              onReload={rereadAfterRun}
            />

            <HoldPanel
              projectId={projectId}
              taskId={task._id}
              taskKey={`${project.key}-${task.taskNumber}`}
              hold={task.hold}
              canTakeBack={may.edit && may.move}
              onTakenBack={async () => {
                wroteHistory();
                emitBoardRefresh(projectId);
                await onReload();
              }}
              onReload={onReload}
            />

            <fieldset disabled={!may.edit} className="contents">
              <DecisionPanel
                projectId={projectId}
                taskId={task._id}
                decision={task.decision}
                onAnswered={onReload}
                canAnswer={may.edit}
              />
            </fieldset>

            {may.edit && (
            <TriagePanel
              projectId={projectId}
              taskId={task._id}
              triage={task.triage}
              task={{ assignee: draft.assignee, category: draft.category, customFieldValues: draft.customFieldValues }}
              customFields={project.customFields || []}
              onTriage={(triage) => onTaskChange((prev) => (prev && prev._id === task._id ? { ...prev, triage } : prev))}
              onChanged={() => {
                wroteHistory();
                onReload();
              }}
            />
            )}

            <LinkedWork
              projectId={projectId}
              projectKey={project.key}
              task={task}
              columns={columns}
              categories={project.categories || []}
              onChanged={() => {
                wroteHistory();
                return onReload();
              }}
              onApprovals={(url, now) =>
                onTaskChange((prev) =>
                  prev && prev._id === task._id ? { ...prev, approvals: [...(prev.approvals ?? []).filter((one) => one.url !== url), ...now] } : prev
                )
              }
              onAddChild={() => setAddingChild(true)}
              readOnly={!may.edit}
              canCreate={may.create && may.edit}
              canSync={holds(project, "repository.sync")}
              approvalAsked={approvalAsked(project, task)}
              mayApprove={may.move && !archivedAt}
              mayEditTask={(other) => mayOnTask(held, "edit", taskStanding(project, other, currentUser?._id))}
              mayMoveTask={(other) => mayOnTask(held, "move", taskStanding(project, other, currentUser?._id))}
              users={users}
              mayOverride={mayOverride}
            />

            {may.edit && holds(project, "ai.use") && (
            <DuplicatesCheck
              projectId={projectId}
              projectKey={project.key}
              title={task.title}
              description={task.description ?? ""}
              taskId={task._id}
              linkedIds={(task.relations ?? []).filter((r) => r.type === "duplicates").map((r) => r.task._id)}
              onLinked={() => {
                wroteHistory();
                onReload();
              }}
            />
            )}

            <GitlabActivity projectId={projectId} taskId={task._id} />

            <EarlierQuestions questions={earlierQuestions} scope={scope} onMakeRule={onMakeRule} />

            <section className="border-t border-border pt-5">
              <TaskActivityPanel
                projectId={projectId}
                taskId={task._id}
                scope={scope}
                commentRefreshKey={commentRefreshKey}
                historyRefreshKey={historyWrites + savedCount}
                people={users}
                canComment={may.comment}
                canMakeRules={canMakeRules}
                questions={question ? [question, ...(task.earlierQuestions ?? [])] : task.earlierQuestions}
              />
            </section>
          </div>

          <aside className="hidden bg-bg px-5 py-6 lg:block">
            <PropertyRail
              draft={draft}
              set={set}
              users={users}
              sprints={sprints}
              agents={agentCatalog.agents}
              agentsStatus={agentCatalog.status}
              onRetryAgents={agentCatalog.retry}
              retryingAgents={agentCatalog.retrying}
              projectId={String(project._id)}
              projectDefaultAgent={projectDefaultAgent}
              stored={task}
              columns={columns}
              board={readiness}
              projectKey={project.key}
              viewerIsInstanceAdmin={isAdmin}
              onAcceptHandover={acceptHandover}
              currentUsername={currentUser?.username ?? null}
              categories={project.categories || []}
              customFields={project.customFields || []}
              reporter={reporter}
              reporterUsername={reporterUsername}
              archived={!!archivedAt}
              canDelete={canDelete}
              canArchive={may.archive}
              readOnly={!may.edit}
              onArchive={requestArchive}
              onRestore={handleRestore}
              onDelete={requestDelete}
            />
          </aside>
        </div>

        {may.comment && (
        <MobileCommentBar
          projectId={projectId}
          projectKey={project.key}
          taskId={task._id}
          onPosted={() => {
            setCommentRefreshKey((k) => k + 1);
            wroteHistory();
          }}
        />
        )}
      </div>

      <Modal
        open={detailsOpen}
        onClose={() => setDetailsOpen(false)}
        title="All Details"
        size="md"
      >
        <PropertyRail
          draft={draft}
          set={set}
          users={users}
          sprints={sprints}
          agents={agentCatalog.agents}
          agentsStatus={agentCatalog.status}
          onRetryAgents={agentCatalog.retry}
          retryingAgents={agentCatalog.retrying}
          projectId={String(project._id)}
          projectDefaultAgent={projectDefaultAgent}
          stored={task}
          columns={columns}
          board={readiness}
          projectKey={project.key}
          viewerIsInstanceAdmin={isAdmin}
          onAcceptHandover={acceptHandover}
          currentUsername={currentUser?.username ?? null}
          categories={project.categories || []}
          customFields={project.customFields || []}
          reporter={reporter}
          reporterUsername={reporterUsername}
          archived={!!archivedAt}
          canDelete={canDelete}
          canArchive={may.archive}
          readOnly={!may.edit}
          onArchive={requestArchive}
          onRestore={handleRestore}
          onDelete={requestDelete}
          touch
        />
      </Modal>

      <Modal
        open={addingChild}
        onClose={() => setAddingChild(false)}
        closeDisabled={addingChildSaving}
        title={`New Child of ${taskKey}`}
        size="lg"
      >
        <TaskForm
          projectId={projectId}
          projectKey={project.key}
          parentTaskId={task._id}
          mayPlace={creationRights(held).place}
          mayAssign={creationRights(held).assign}
          mayOverride={mayOverride}
          categories={(project.categories || []).map((c) => c.name)}
          columns={project.columns || []}
          sprints={sprints}
          customFields={project.customFields || []}
          onSaved={() => {
            setAddingChild(false);
            wroteHistory();
            onReload();
          }}
          onCancel={() => setAddingChild(false)}
          onBusyChange={setAddingChildSaving}
        />
      </Modal>

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={() => handleDelete()}
        title={`Delete ${taskKey}?`}
        message={`"${task.title}", its comments and its history are removed. This can't be undone.`}
        loading={deleting}
      />

      <ConfirmDialog
        open={!!heldDelete}
        onClose={() => setHeldDelete(null)}
        // Not closed here: closing before the write means `deleting` never flips while this dialog
        // is mounted, so `loading` and the `closeDisabled` gate BP-565 added could never apply to
        // it — the forced delete ran with nothing on screen, and its failure toast had nothing to
        // land on. `handleDelete` clears this the same way it clears the first confirmation, on
        // every exit (BP-588).
        onConfirm={() => handleDelete(true)}
        title="This Task Is Being Executed"
        message={
          heldDelete
            ? `${taskKey} is being executed by ${heldDelete.workerName || heldDelete.workerId || "a worker"} (phase ${heldDelete.phase}). Deleting it takes the task off that worker, and the task and its comments are gone for good.`
            : ""
        }
        confirmLabel="Delete Anyway"
        loading={deleting}
      />

      <ConfirmDialog
        open={!!heldArchive}
        onClose={() => setHeldArchive(null)}
        onConfirm={() => handleArchive(true)}
        title="This Task Is Being Executed"
        message={
          heldArchive
            ? `${taskKey} is being executed by ${heldArchive.workerName || heldArchive.workerId || "a worker"} (phase ${heldArchive.phase}). Archiving it takes the task off that worker and its work is lost.`
            : ""
        }
        confirmLabel="Archive Anyway"
        loadingLabel="Archiving…"
        loading={archiving}
      />

      {ruleDraft !== null && (
        <BoardRuleDialog projectId={projectId} title="Make It a Rule" draft={ruleDraft} onClose={() => setRuleDraft(null)} />
      )}
      <MoveQuestionDialog questions={moveQuestions} mayOverride={mayOverride} />
    </div>
  );
}
