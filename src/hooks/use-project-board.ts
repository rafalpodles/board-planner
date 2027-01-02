"use client";

import { activityNeedsReading, withoutOldActivity } from "@/lib/task-activity";
import { boardRefusal, retryAfterMs } from "@/lib/board-load-failure";
import { Dispatch, SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useMoveQuestion, type MoveAnswers, type MoveQuestions } from "@/hooks/use-move-question";
import { usePollWhileVisible } from "@/hooks/use-poll-while-visible";
import { ApiBoardTask, ApiProject, ApiSprint, ApiTask, ApiUserSummary, RunConflict } from "@/types";
import { confirmBoard, forgetBoards, recallBoard, rememberBoard } from "@/lib/board-memory";
import { BOARD_POLL_MS, LIVE_BOARD_POLL_MS } from "@/lib/board-poll";
import { subscribeBoardRefresh } from "@/lib/board-refresh";
import { withSameOptionChange } from "@/lib/custom-fields";
import { duplicatePayload } from "@/lib/task-duplicate";
import { refusedBecause, ruleConflictIn } from "@/lib/move-refusal";
import { LaneRef, laneChangeFor, laneKeyOf } from "@/lib/task-grouping";
import { useToast } from "@/components/ui/Toast";
import { DoneWindowNotice, doneWindowDaysOf } from "@/lib/done-window";

export interface BulkMoveResult {
  moved: number;
  of: number;
  refused: { taskKey: string; why: string }[];
}

export interface ProjectBoard {
  project: ApiProject | null;
  tasks: ApiBoardTask[];
  sprints: ApiSprint[];
  assignableUsers: ApiUserSummary[];
  loading: boolean;
  // True after the most recent load attempt failed; cleared by the next attempt that
  // succeeds. The page only acts on this when there is nothing else to show — a poll
  // failing once the board is already up leaves the last good state on screen instead.
  loadError: boolean;
  loadFailure?: unknown;
  reload: () => Promise<void>;
  viewMode: "board" | "list";
  setViewMode: (mode: "board" | "list") => void;
  showNewTask: boolean;
  setShowNewTask: (open: boolean) => void;
  // Passed straight back: null is "no sprint resolved yet", never the unscoped board
  scope: string | null;
  // The scope `tasks` were loaded for. undefined, never null, until a task list has arrived:
  // null is itself a scope, and matching it would read as "loaded" before anything was asked for
  loadedScope: string | undefined;
  selectedTasks: Set<string>;
  setSelectedTasks: Dispatch<SetStateAction<Set<string>>>;
  selectionMode: boolean;
  setSelectionMode: Dispatch<SetStateAction<boolean>>;
  confirmBulkDelete: boolean;
  setConfirmBulkDelete: (open: boolean) => void;
  bulkDeleting: boolean;
  confirmContextDelete: string | null;
  setConfirmContextDelete: (taskId: string | null) => void;
  deleting: boolean;
  /** What a refused drag or status change asks, and the answers to it */
  moveQuestions: MoveQuestions;
  /** A bulk move that a column's rules stopped in part, task by task */
  bulkMoveResult: BulkMoveResult | null;
  setBulkMoveResult: (result: BulkMoveResult | null) => void;
  /** True while a "do it anyway" is running, so its confirmation can say so */
  forcing: boolean;
  // Its own state, not moveQuestions': that dialog says moving costs the run, and this one costs the
  // task. One wording cannot be true of both (BP-337).
  heldDelete: { retry: () => Promise<unknown>; conflict: RunConflict; taskKey: string } | null;
  setHeldDelete: (held: ProjectBoard["heldDelete"]) => void;
  forceHeldDelete: () => Promise<void>;
  /** Archived tasks are hidden from the board and the list unless this is on */
  showArchived: boolean;
  setShowArchived: (show: boolean) => void;
  // Its own state like heldDelete: archiving takes the task off the machine, and says so
  heldArchive: { retry: () => Promise<unknown>; conflict: RunConflict; taskKey: string } | null;
  setHeldArchive: (held: ProjectBoard["heldArchive"]) => void;
  forceHeldArchive: () => Promise<void>;
  handleContextArchive: (taskId: string) => Promise<void>;
  handleContextRestore: (taskId: string) => Promise<void>;
  handleBulkArchive: () => Promise<void>;
  handleStatusChange: (taskId: string, status: string) => Promise<void>;
  handleTaskDrop: (taskId: string, status: string, dropIndex: number, lane?: LaneRef) => Promise<void>;
  handleReorder: (orderedIds: string[]) => Promise<void>;
  handleBulkMove: (status: string) => Promise<void>;
  handleBulkSprint: (sprintId: string | null) => Promise<void>;
  handleBulkDelete: () => Promise<void>;
  applySprintChange: (taskIds: string[], sprintId: string | null) => void;
  patchTask: (taskId: string, patch: Record<string, unknown>, label: string) => Promise<void>;
  handleAssigneeChange: (taskId: string, username: string) => Promise<void>;
  handleFieldValueChange: (taskId: string, fieldId: string, value: string | string[]) => Promise<void>;
  handleRowSprintChange: (taskId: string, sprintId: string | null) => Promise<void>;
  handleContextDuplicate: (taskId: string) => Promise<void>;
  handleContextDelete: (taskId: string) => Promise<void>;
  /** Null when the board shows every done task, or has not heard how many it hides yet */
  doneWindow?: DoneWindowNotice | null;
  toggleOlderDone?: () => void;
}

// "relates" is symmetric and "duplicates" has a readable inverse, so a card should
// show a relation regardless of which side created it. Every task is already loaded,
// so the reverse side is derived here instead of costing another request.
function withIncomingRelations(tasks: ApiBoardTask[]): ApiBoardTask[] {
  const incoming = new Map<string, ApiBoardTask["relatedFrom"]>();
  for (const task of tasks) {
    for (const relation of task.relations || []) {
      const targetId = relation.task?._id;
      if (!targetId) continue;
      const entry = { type: relation.type, task: { _id: task._id } };
      incoming.set(targetId, [...(incoming.get(targetId) || []), entry]);
    }
  }
  return tasks.map((task) => ({ ...task, relatedFrom: incoming.get(task._id) || [] }));
}

/** The list leaves the time of the read out, or it would differ at every one; the ages it shows count from it */
const readAsOf = (tasks: ApiBoardTask[], readAt: string | null): ApiBoardTask[] =>
  tasks.map(({ asOf: _asOf, ...task }) => (readAt ? { ...task, asOf: readAt } : task));

// Ages, overdue marks and date filters are worked out while drawing, so an unchanged board is still
// drawn again now and then
const REPAINT_MS = LIVE_BOARD_POLL_MS - BOARD_POLL_MS;
// A load this old may be on a dead connection, so another is sent beside it; it still counts if it lands
const STALLED_LOAD_MS = 30_000;

/** A clock set back says nothing about how long ago it was, and must not stop what waits for it */
const elapsedSince = (at: number) => Math.abs(Date.now() - at);

function keptIfSame<T>(shown: T, read: T): T {
  return JSON.stringify(shown) === JSON.stringify(read) ? shown : read;
}

// A null scope means the caller cannot say yet which sprint it wants — the project and the
// sprint list still load, the tasks request is skipped rather than fired at an unresolved id.
export function useProjectBoard(
  projectId: string,
  scope: string | null,
  { windowDone = false }: { windowDone?: boolean } = {}
): ProjectBoard {
  const api = useApi();
  const { toast } = useToast();

  const [viewMode, setViewModeState] = useState<"board" | "list">(() => {
    if (typeof window === "undefined") return "board";
    return localStorage.getItem(`view-mode:${projectId}`) === "list" ? "list" : "board";
  });
  const [showArchived, setShowArchived] = useState(false);
  const [showOlderDone, setShowOlderDone] = useState(false);

  const windowed = windowDone && scope === "all" && viewMode === "board" && !showOlderDone;
  const tasksUrl =
    scope === null
      ? null
      : `/api/projects/${projectId}/tasks?${[
          scope !== "all" ? `sprint=${scope}` : "",
          showArchived ? "archived=include" : "",
          windowed ? "doneWindow=board" : "",
          "view=board",
        ]
          .filter(Boolean)
          .join("&")}`;
  const view = `${projectId} ${tasksUrl}`;

  const [remembered] = useState(() => (tasksUrl === null ? null : recallBoard(view)));
  const [project, setProject] = useState<ApiProject | null>(remembered?.project ?? null);
  const [tasks, paintTasks] = useState<ApiBoardTask[]>(remembered?.tasks ?? []);
  const viewOnScreen = useRef(remembered ? view : null);
  const listOnScreen = useRef<{ url: string; tag: string } | null>(
    remembered?.tag && tasksUrl ? { url: tasksUrl, tag: remembered.tag } : null
  );
  const paintedAt = useRef(0);
  // Any change made here leaves the screen showing something the server never tagged, so the next
  // read has to bring the list itself: a 304 after a refused move would leave the card where it was
  const setTasks = useCallback((next: SetStateAction<ApiBoardTask[]>) => {
    listOnScreen.current = null;
    paintTasks(next);
  }, []);
  const [loading, setLoading] = useState(remembered === null);
  const [loadFailure, setLoadFailure] = useState<unknown>(null);
  const refused = boardRefusal(loadFailure) !== null;
  const [showNewTask, setShowNewTask] = useState(false);
  const loadSeq = useRef(0);
  const inFlight = useRef<{ seq: number; view: string; since: number } | null>(null);
  const live = useRef(false);
  const lastLanded = useRef<{ view: string; at: number } | null>(null);
  // Set by a 429, for the list it refused. A person's own action asks regardless
  const toldToWait = useRef<{ view: string; until: number } | null>(null);
  // A change was signalled while a load or a write was under way, so the board is owed one more read
  const owed = useRef(false);
  const signalledLoad = useRef(0);
  const writesUnderWay = useRef(0);
  // Read after an await, where the render-time `scope` — and the `loadData` closed over it — are
  // stale copies. Both are written in one effect below, not during render.
  const scopeRef = useRef(scope);
  const sprintWrites = useRef(new Map<string, number>());

  /**
   * Both sprint writers apply their removal only once the server has agreed, and by then somebody
   * may have moved the same card again — through the other writer, since the row picker and the
   * bulk toolbar are on the same screen. Claim the tasks before writing; the returned reader says
   * which of them this write is still the newest for.
   */
  function claimSprintWrite(taskIds: string[]) {
    const claimed = taskIds.map((id) => {
      const seq = (sprintWrites.current.get(id) ?? 0) + 1;
      sprintWrites.current.set(id, seq);
      return [id, seq] as const;
    });
    return () => claimed.filter(([id, seq]) => sprintWrites.current.get(id) === seq).map(([id]) => id);
  }

  /**
   * A read already in flight knows nothing about a write that started after it, so delivering its
   * answer puts the board back the way it was while the server holds the change — and the reader
   * sees their own drag, move or edit undo itself. The sequence guard already orders reads against
   * each other; bumping it here makes every read currently in flight apply nothing.
   *
   * Nothing is lost by discarding that read: one the server's signal asked for is asked for again
   * once the write is done, and the poll brings the rest (BP-561; BP-551 did the same for the
   * sidebar).
   */
  function dropReadsInFlight() {
    if (inFlight.current && signalledLoad.current === loadSeq.current) owed.current = true;
    ++loadSeq.current;
  }

  /**
   * Around a write, not before it. A read issued *while* the write is on the wire is as blind to
   * it as one issued before: it is answered with the pre-commit state and arrives after the
   * optimistic paint. Bumping on both sides covers the whole window (BP-561 review).
   */
  async function writing<T>(write: () => Promise<T>): Promise<T> {
    dropReadsInFlight();
    ++writesUnderWay.current;
    try {
      return await write();
    } finally {
      dropReadsInFlight();
      --writesUnderWay.current;
      readIfOwed();
    }
  }
  const [selectedTasks, setSelectedTasks] = useState<Set<string>>(new Set());
  const [selectionMode, setSelectionMode] = useState(false);
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkMoveResult, setBulkMoveResult] = useState<BulkMoveResult | null>(null);
  /**
   * Whether a "do it anyway" is on the wire. The confirmations used to close on the click and let
   * the write run behind an empty board, so there was no busy state and a failure toast arrived
   * over nothing — the same shape BP-565 fixed for the first confirmation and BP-588 for the task
   * screen's forced delete.
   */
  const [forcing, setForcing] = useState(false);
  const [heldDelete, setHeldDelete] = useState<ProjectBoard["heldDelete"]>(null);
  const [confirmContextDelete, setConfirmContextDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [heldArchive, setHeldArchive] = useState<ProjectBoard["heldArchive"]>(null);
  const [olderDone, setOlderDone] = useState<{ hidden: number; days: number } | null>(remembered?.olderDone ?? null);

  const [sprints, setSprints] = useState<ApiSprint[]>(remembered?.sprints ?? []);
  const [loadedScope, setLoadedScope] = useState<string | undefined>(remembered?.scope);
  const [assignableUsers, setAssignableUsers] = useState<ApiUserSummary[]>([]);

  const setViewMode = useCallback(
    (mode: "board" | "list") => {
      setViewModeState(mode);
      localStorage.setItem(`view-mode:${projectId}`, mode);
    },
    [projectId]
  );

  const runLoad = useCallback(async (seq: number) => {
    const load = { seq, view, since: Date.now() };
    inFlight.current = load;
    let landed = false;
    // The scope this request was issued for, so what lands is never labelled with a scope
    // chosen after it left
    const requestScope = scope;
    const known = listOnScreen.current?.url === tasksUrl ? listOnScreen.current : null;
    let tag: string | null = null;
    let readAt: string | null = null;
    try {
      const [proj, taskList, sprintList] = await Promise.all([
        api.get(`/api/projects/${projectId}`),
        tasksUrl === null
          ? Promise.resolve(null)
          : api.get(tasksUrl, { ifNoneMatch: known?.tag, onTag: (answered) => (tag = answered), onReadAt: (at) => (readAt = at) }),
        api.get(`/api/projects/${projectId}/sprints`),
      ]);
      // A slower earlier request must not overwrite what a later one already applied,
      // nor report that loading finished — it never applied anything, it was overtaken
      if (seq !== loadSeq.current) return;
      landed = true;
      lastLanded.current = { view, at: Date.now() };
      toldToWait.current = null;
      // Two loads share a sequence once the first has stalled, and only the first to land applies
      ++loadSeq.current;
      setProject((shown) => keptIfSame(shown, proj));
      if (tasksUrl === null || requestScope === null) {
        setTasks([]);
        setOlderDone(null);
        viewOnScreen.current = null;
      } else {
        confirmBoard(view);
        viewOnScreen.current = view;
        if (taskList !== null) {
          const windowedList = !Array.isArray(taskList) && Array.isArray(taskList.tasks);
          paintTasks(readAsOf(withIncomingRelations(windowedList ? taskList.tasks : taskList), readAt));
          setOlderDone(
            windowedList ? { hidden: Number(taskList.olderDone) || 0, days: Number(taskList.doneWindowDays) || 0 } : null
          );
          listOnScreen.current = tag ? { url: tasksUrl, tag } : null;
          paintedAt.current = Date.now();
        } else if (elapsedSince(paintedAt.current) >= REPAINT_MS) {
          paintTasks((shown) => readAsOf(shown, readAt));
          paintedAt.current = Date.now();
        }
        setLoadedScope(requestScope);
      }
      setSprints((shown) => keptIfSame(shown, sprintList));
      setLoadFailure(null);
    } catch (err) {
      if (!landed && seq !== loadSeq.current) return;
      setLoadFailure(err);
      lastLanded.current = null;
      const wait = retryAfterMs(err);
      toldToWait.current = wait === null ? null : { view, until: Date.now() + wait };
      // A refused board is taken off the screen, so the page says so in place of it
      if (boardRefusal(err)) {
        landed = true;
        ++loadSeq.current;
        forgetBoards();
        viewOnScreen.current = null;
        setProject(null);
        setTasks([]);
        setSprints([]);
      } else {
        toast("Failed to load board data", "error");
      }
    } finally {
      if (inFlight.current === load) inFlight.current = null;
      if (landed || seq === loadSeq.current) setLoading(false);
      if (!inFlight.current) readIfOwed();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, scope, tasksUrl]);

  const loadData = useCallback(() => runLoad(++loadSeq.current), [runLoad]);

  const mustWait = (asking: string) =>
    toldToWait.current?.view === asking && Date.now() < toldToWait.current.until;

  // A load slower than the interval was overtaken by the next one every time, so a slow connection
  // never got a board at all. One a write has overtaken applies nothing, and is not waited for
  const pollData = useCallback(() => {
    const load = inFlight.current;
    const landed = lastLanded.current;
    // One more period without a read would be longer than the slow poll allows
    const fresh = landed?.view === view && elapsedSince(landed.at) + BOARD_POLL_MS <= LIVE_BOARD_POLL_MS;
    if (!load && ((live.current && fresh) || mustWait(view))) return;
    if (load?.view !== view || load.seq !== loadSeq.current) loadData();
    else if (elapsedSince(load.since) >= STALLED_LOAD_MS) runLoad(load.seq);
  }, [loadData, runLoad, view]);

  useEffect(() => {
    if (viewOnScreen.current === null || !project || loadedScope === undefined) return;
    rememberBoard(viewOnScreen.current, {
      project,
      sprints,
      tasks,
      olderDone,
      scope: loadedScope,
      tag: listOnScreen.current?.tag ?? null,
    });
  }, [project, sprints, tasks, olderDone, loadedScope]);

  // Once, not on the board poll: the roster does not change while you work
  useEffect(() => {
    api
      .get(`/api/projects/${projectId}/assignable-users`)
      .then(setAssignableUsers)
      .catch(() => setAssignableUsers([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  // Waits for what is under way rather than overtaking it: on a busy board every load would be
  // overtaken by the next signal, and one read during a write shows the board from before it
  const signalled = useCallback(() => {
    const load = inFlight.current;
    const reading = load?.view === view && load.seq === loadSeq.current;
    owed.current = reading || writesUnderWay.current > 0;
    // Left to the poll, which asks as soon as the wait is over
    if (owed.current || mustWait(view)) return;
    signalledLoad.current = loadSeq.current + 1;
    loadData();
  }, [loadData, view]);

  const signalledRef = useRef(signalled);
  function readIfOwed() {
    if (owed.current) signalledRef.current();
  }

  const loadDataRef = useRef(loadData);
  useEffect(() => {
    loadDataRef.current = loadData;
    signalledRef.current = signalled;
    scopeRef.current = scope;
  }, [loadData, signalled, scope]);

  // A refused board is asked again, only less often, so a grant given back is picked up
  usePollWhileVisible(pollData, refused ? 60_000 : BOARD_POLL_MS);

  // The server says when the board changed, and the PM chat when it wrote (the poll stays as a fallback).
  // Bursts are coalesced inside subscribeBoardRefresh.
  useEffect(() => {
    const onLive = (now: boolean) => {
      live.current = now;
    };
    const stop = subscribeBoardRefresh(projectId, () => signalledRef.current(), refused ? {} : { onLive });
    return () => {
      stop();
      owed.current = false;
    };
  }, [projectId, refused]);

  const moveQuestions = useMoveQuestion({
    failed: "Failed to move task",
    onSettled: () => void loadDataRef.current(),
    // The dropped card goes back now, not when the dialog is closed: it has not moved
    onRefusedByRules: () => void loadDataRef.current(),
  });

  async function handleBulkMove(status: string) {
    const ids = Array.from(selectedTasks);
    // Settled, not all: one task held by a worker used to reject the whole batch while the others
    // had already moved server-side, leaving the board saying nothing worked when most of it had.
    const outcomes = await Promise.allSettled(
      ids.map((id) => api.patch(`/api/projects/${projectId}/tasks/${id}/status`, { status }))
    );

    const movedIds = new Set(ids.filter((_, i) => outcomes[i].status === "fulfilled"));
    const held = outcomes
      .map((outcome, i) => ({ outcome, id: ids[i] }))
      .filter(({ outcome }) => {
        if (outcome.status !== "rejected") return false;
        const failure = outcome.reason as { status?: number; body?: { runConflict?: unknown } };
        return failure?.status === 409 && !!failure.body?.runConflict;
      })
      .map(({ id }) => tasks.find((t) => t._id === id)?.taskNumber)
      .filter(Boolean);

    dropReadsInFlight();
    setTasks((prev) =>
      prev.map((t) => (movedIds.has(t._id) ? withoutOldActivity(t, { ...t, status: status as ApiBoardTask["status"] }) : t))
    );
    setSelectedTasks(new Set());
    if (tasks.some((t) => movedIds.has(t._id) && (t.parent || activityNeedsReading(project?.columns, t, { ...t, status: status as ApiBoardTask["status"] })))) loadDataRef.current();

    if (movedIds.size === ids.length) {
      toast(`Moved ${ids.length} task${ids.length === 1 ? "" : "s"}`, "success");
    } else if (outcomes.some((outcome) => outcome.status === "rejected" && ruleConflictIn(outcome.reason))) {
      const refused = outcomes.flatMap((outcome, i) =>
        outcome.status === "rejected"
          ? [{ taskKey: `${project?.key}-${tasks.find((t) => t._id === ids[i])?.taskNumber}`, why: refusedBecause(outcome.reason) }]
          : []
      );
      setBulkMoveResult({ moved: movedIds.size, of: ids.length, refused });
    } else if (held.length > 0) {
      // Names them: "some failed" leaves the person hunting for which, on a board where the only
      // other clue is a card that looks much like its neighbours
      const names = held.map((n) => `${project?.key}-${n}`).join(", ");
      toast(`Moved ${movedIds.size} of ${ids.length}. ${names} being executed by a worker.`, "error");
    } else {
      toast(`Moved ${movedIds.size} of ${ids.length}`, "error");
    }
  }

  async function handleBulkSprint(sprintId: string | null) {
    const ids = Array.from(selectedTasks);
    const scopeAtClick = scope;
    const stillNewest = claimSprintWrite(ids);
    // Settled, not all — the same lesson handleBulkMove and handleBulkDelete already carry: one
    // task's PUT failing used to hide every move that had already landed server-side, and left
    // the selection as if nothing had happened.
    const outcomes = await Promise.allSettled(
      ids.map((id) => api.put(`/api/projects/${projectId}/tasks/${id}`, { sprint: sprintId }))
    );

    const movedIds = ids.filter((_, i) => outcomes[i].status === "fulfilled");
    // The same two guards the row picker carries: `applySprintChange` filters against the scope of
    // the render it was built in, and a card moved again while these were on the wire is no longer
    // this write's to remove.
    if (scopeRef.current === scopeAtClick) {
      const newest = new Set(stillNewest());
      applySprintChange(movedIds.filter((id) => newest.has(id)), sprintId);
    } else {
      loadDataRef.current();
    }
    setSelectedTasks(new Set());

    const target = sprintId
      ? sprints.find((s) => s._id === sprintId)?.name ?? "sprint"
      : "backlog";

    // No `held` branch here unlike the siblings above: updateTask only refuses on a run-held
    // task when `status` changes (leavesColumn, task-service.ts), and this body only ever sends
    // `sprint` — so that refusal is not reachable through this call.
    if (movedIds.length === ids.length) {
      toast(`Moved ${ids.length} task${ids.length === 1 ? "" : "s"} to ${target}`, "success");
    } else {
      toast(`Moved ${movedIds.length} of ${ids.length} to ${target}`, "error");
    }
  }

  // Tasks leaving the sprint the board is filtered by must disappear from it
  function applySprintChange(taskIds: string[], sprintId: string | null) {
    dropReadsInFlight();
    const affected = new Set(taskIds);
    setTasks((prev) => {
      const updated = prev.map((t) =>
        affected.has(t._id) ? { ...t, sprint: sprintId } : t
      );
      if (scope === "all") return updated;
      const wanted = scope === "backlog" ? null : scope;
      return updated.filter((t) => !affected.has(t._id) || t.sprint === wanted);
    });
  }

  async function handleBulkDelete() {
    const ids = Array.from(selectedTasks);
    setBulkDeleting(true);
    // Settled, not all — the same lesson handleBulkMove already carries, and delete inherited the
    // problem the moment it learned to answer 409: one held task rejected the whole batch while
    // the rest were already gone server-side, so the board said nothing worked, kept the deleted
    // cards on screen, and left the dialog open over them (BP-337 review).
    const outcomes = await Promise.allSettled(ids.map((id) => api.del(`/api/projects/${projectId}/tasks/${id}`)));
    setBulkDeleting(false);

    const deleted = new Set(ids.filter((_, i) => outcomes[i].status === "fulfilled"));
    const held = outcomes
      .map((outcome, i) => ({ outcome, id: ids[i] }))
      .filter(({ outcome }) => {
        if (outcome.status !== "rejected") return false;
        const failure = outcome.reason as { status?: number; body?: { runConflict?: unknown } };
        return failure?.status === 409 && !!failure.body?.runConflict;
      })
      .map(({ id }) => tasks.find((t) => t._id === id)?.taskNumber)
      .filter(Boolean);

    dropReadsInFlight();
    setTasks((prev) => prev.filter((t) => !deleted.has(t._id)));
    setSelectedTasks(new Set());
    setConfirmBulkDelete(false);

    if (deleted.size === ids.length) {
      toast(`Deleted ${ids.length} task${ids.length === 1 ? "" : "s"}`, "success");
    } else if (held.length > 0) {
      const names = held.map((n) => `${project?.key}-${n}`).join(", ");
      toast(`Deleted ${deleted.size} of ${ids.length}. ${names} being executed by a worker.`, "error");
    } else {
      toast(`Deleted ${deleted.size} of ${ids.length}`, "error");
    }
  }

  async function handleAssigneeChange(taskId: string, username: string) {
    try {
      // PUT, not PATCH: the task route exposes GET/PUT/DELETE, and updateTask
      // copies only the fields present in the body, so this stays a partial update.
      // null, not "": task-service only resolves a non-empty string, so "" would
      // reach Mongoose as a cast error instead of clearing the field
      const updated = await writing(() =>
        api.put(`/api/projects/${projectId}/tasks/${taskId}`, { assignee: username || null })
      );
      setTasks((prev) =>
        prev.map((t) => (t._id === taskId ? { ...t, assignee: updated.assignee } : t))
      );
      const before = tasks.find((t) => t._id === taskId);
      if (before && activityNeedsReading(project?.columns, before, { ...before, assignee: updated.assignee })) loadDataRef.current();
    } catch {
      toast("Failed to update assignee", "error");
    }
  }

  // A refusal because a worker holds the task, or because of the column's rules, is not a failure to
  // report — it is a question to ask. True when it was one, so the caller skips its own error handling.
  const asksAPerson = (err: unknown, taskId: string, write: (answers: MoveAnswers) => Promise<unknown>) =>
    moveQuestions.ask(err, { taskKey: `${project?.key}-${tasks.find((t) => t._id === taskId)?.taskNumber}`, write });

  async function handleStatusChange(taskId: string, status: string) {
    const patch = (answers: MoveAnswers = {}) =>
      api.patch(`/api/projects/${projectId}/tasks/${taskId}/status`, { status, ...answers });
    try {
      // What the server holds, not what was asked for. Since BP-489 a write guards on the status
      // it read, so the loser of two overlapping moves is answered with the task as it now really
      // is — a different status than the one it sent. Painting the request instead showed a value
      // nobody had written, until the next poll corrected it (BP-558)
      const updated = (await writing(patch)) as Partial<ApiTask>;
      setTasks((prev) => prev.map((t) => (t._id === taskId ? withoutOldActivity(t, { ...t, ...updated }) : t)));
      const before = tasks.find((t) => t._id === taskId);
      if (before && (before.parent || (before.status !== status && activityNeedsReading(project?.columns, before, { ...before, ...updated })))) loadDataRef.current();
    } catch (err) {
      if (asksAPerson(err, taskId, patch)) return;
      toast("Failed to update status", "error");
    }
  }

  async function handleTaskDrop(taskId: string, status: string, dropIndex: number, lane?: LaneRef) {
    const moved = tasks.find((t) => t._id === taskId);
    // A drop into another lane gives the task the lane's value; one inside the lane it already
    // sits in is a reorder and sends no field
    const crossing = !!lane && !!moved && laneKeyOf(lane.groupBy, moved) !== lane.key;
    const laneChange = crossing ? laneChangeFor(lane!.groupBy, lane!.key) : null;
    // A row with no value to give: dropping there would take the card to the column and leave it in
    // its own row, at a place worked out among another row's cards
    if (crossing && !laneChange) {
      toast(`There is nothing to set on a task by dropping it into "${lane!.label}"`, "error");
      return;
    }
    // Handing a running task to somebody else is not something a drag should do by accident; it
    // is done from the task, which says what happens to the run
    if (laneChange?.field === "assignee" && moved?.execution?.workerId) {
      toast(`${moved.title} is being executed; change its assignee from the task`, "error");
      return;
    }
    // Tasks in the cell dropped into — the column, or the column within the lane — without the dragged one
    const columnTasks = tasks
      .filter(
        (t) =>
          t.status === status && t._id !== taskId && (!lane || laneKeyOf(lane.groupBy, t) === lane.key)
      )
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

    let newOrder: number;
    if (columnTasks.length === 0) {
      newOrder = 0;
    } else if (dropIndex <= 0) {
      newOrder = (columnTasks[0].order ?? 0) - 1;
    } else if (dropIndex >= columnTasks.length) {
      newOrder = (columnTasks[columnTasks.length - 1].order ?? 0) + 1;
    } else {
      const before = columnTasks[dropIndex - 1].order ?? 0;
      const after = columnTasks[dropIndex].order ?? 0;
      newOrder = (before + after) / 2;
    }

    // Optimistic update
    dropReadsInFlight();
    const optimisticLane: Partial<ApiTask> = laneChange
      ? {
          [laneChange.field]:
            laneChange.field === "assignee"
              ? laneChange.value === null
                ? null
                : ((assignableUsers.find((u) => u.username === laneChange.value) ??
                    tasks.find((t) => t.assignee && typeof t.assignee === "object" && t.assignee.username === laneChange.value)
                      ?.assignee ?? { _id: "", username: laneChange.value, fullName: laneChange.value }) as ApiBoardTask["assignee"])
              : laneChange.value,
        }
      : {};
    setTasks((prev) =>
      prev.map((t) =>
        t._id === taskId
          ? withoutOldActivity(t, { ...t, status: status as ApiBoardTask["status"], order: newOrder, ...optimisticLane })
          : t
      )
    );

    const body = {
      order: newOrder,
      // Status only when it actually changes: a drop inside the same column is a
      // reorder, and sending the status it already has would stamp updatedAt and
      // release the task from any run a worker is holding it for
      ...(moved?.status === status ? {} : { status }),
      // One request for all of it, so a refusal — a worker holds the task, the assignee is not a
      // member — is one refusal, and the reload that follows puts the card back as the server has it
      ...(laneChange ? { [laneChange.field]: laneChange.value } : {}),
    };

    try {
      // The response, for the same reason as handleStatusChange: a drop that loses the race is
      // told what actually happened, and the bundled order and any other field with it (BP-558)
      const updated = (await writing(() =>
        api.put(`/api/projects/${projectId}/tasks/${taskId}`, body)
      )) as Partial<ApiTask>;
      setTasks((prev) => prev.map((t) => (t._id === taskId ? withoutOldActivity(t, { ...t, ...updated }) : t)));
      // The parent's progress is counted on the server, and only a read brings it back; what a task waits for likewise
      const stale =
        moved &&
        ((moved.parent && moved.status !== status) ||
          ((moved.status !== status || laneChange?.field === "assignee") &&
            activityNeedsReading(project?.columns, moved, { ...moved, ...updated })));
      if (stale) loadDataRef.current();
    } catch (err) {
      // A worker is running this task. Ask rather than silently taking it off the machine —
      // the optimistic move is rolled back either way, by confirming or by loadData below.
      const retry = (answers: MoveAnswers) =>
        api.put(`/api/projects/${projectId}/tasks/${taskId}`, { ...body, ...answers });
      if (asksAPerson(err, taskId, retry)) return;
      // A row's value can be refused for a reason the person can act on — somebody who has left,
      // a deactivated account — and the server says which
      const reason = laneChange && (err as { body?: { error?: string } })?.body?.error;
      toast(reason ? `Failed to move task: ${reason}` : "Failed to move task", "error");
      loadData();
    }
  }

  // The list hands back only the rows it shows, so a filtered list reindexes just
  // those; tasks hidden by a filter keep the order they already had
  async function handleReorder(orderedIds: string[]) {
    dropReadsInFlight();
    const rank = new Map(orderedIds.map((id, index) => [id, index]));
    setTasks((prev) =>
      prev.map((t) => (rank.has(t._id) ? { ...t, order: rank.get(t._id)! } : t))
    );

    try {
      await writing(() => api.put(`/api/projects/${projectId}/tasks/reorder`, { order: orderedIds }));
    } catch {
      toast("Failed to reorder tasks", "error");
      // The server renumbers across the whole project, so only it knows the result
      loadData();
    }
  }

  // One writer for every inline enum cell: they differ only in which field they set
  // Reverts the fields it touched on the one task, rather than restoring a whole
  // snapshot: the 10s poll and any concurrent edit land in between, and putting the
  // old array back would throw their results away too
  async function patchTask(
    taskId: string,
    patch: Record<string, unknown>,
    label: string,
    after?: Promise<unknown>,
    readBody?: () => Promise<Record<string, unknown>>
  ) {
    const before = tasks.find((t) => t._id === taskId);
    setTasks((prev) => prev.map((t) => (t._id === taskId ? { ...t, ...patch } : t)));
    try {
      // From the paint on: a read let in before the write would draw the old value over it
      await writing(async () => {
        await after;
        const body = readBody ? await readBody() : patch;
        await api.put(`/api/projects/${projectId}/tasks/${taskId}`, body);
      });
    } catch {
      toast(`Failed to update ${label}`, "error");
      if (!before) return;
      const revert = Object.fromEntries(
        Object.keys(patch).map((key) => [key, before[key as keyof ApiBoardTask]])
      );
      setTasks((prev) => prev.map((t) => (t._id === taskId ? { ...t, ...revert } : t)));
    }
  }

  // Each write carries the whole map, so two of them in flight for one task can land out of order
  // and leave the older picks on the server; a task's field writes therefore go one after another
  const fieldWrites = useRef(new Map<string, Promise<unknown>>());

  async function handleFieldValueChange(taskId: string, fieldId: string, value: string | string[]) {
    const task = tasks.find((t) => t._id === taskId);
    if (!task) return;
    const shown = task.customFieldValues?.[fieldId];
    const values = { ...(task.customFieldValues || {}), [fieldId]: value };
    // The server replaces every field with what it is sent, and a card may hold old ones
    const ontoStored = async () => {
      const stored = await api.get(`/api/projects/${projectId}/tasks/${taskId}`);
      const written = Array.isArray(value)
        ? withSameOptionChange(shown, value, stored.customFieldValues?.[fieldId])
        : value;
      return { customFieldValues: { ...stored.customFieldValues, [fieldId]: written } };
    };
    const turn = patchTask(
      taskId,
      { customFieldValues: values },
      "field",
      fieldWrites.current.get(taskId),
      ontoStored
    );
    fieldWrites.current.set(taskId, turn);
    await turn;
  }

  async function handleRowSprintChange(taskId: string, sprintId: string | null) {
    // `leaves`: the move takes the card off this board, so the removal waits for the server —
    // being wrong there is the whole screen, not a badge (BP-557).
    const scopeAtClick = scope;
    const wanted = scopeAtClick === "backlog" ? null : scopeAtClick;
    const leaves = scopeAtClick !== "all" && sprintId !== wanted;
    const stillNewest = claimSprintWrite([taskId]);

    if (!leaves) applySprintChange([taskId], sprintId);
    try {
      await writing(() => api.put(`/api/projects/${projectId}/tasks/${taskId}`, { sprint: sprintId }));
      // Both guards are about what the deferred removal was decided from. `applySprintChange`
      // filters against the scope of the render it was built in, and this move is only the
      // task's current one until somebody moves it again — either can have changed while the
      // PUT was out, and applying the removal then takes the card off a board it belongs to.
      // The scope change's own read was discarded by `writing`, so the server is asked again
      // through the *current* loadData: the one closed over here still names the old scope.
      if (leaves && stillNewest().length === 1) {
        if (scopeRef.current === scopeAtClick) applySprintChange([taskId], sprintId);
        else loadDataRef.current();
      }
      const target = sprintId ? sprints.find((s) => s._id === sprintId)?.name ?? "sprint" : "backlog";
      toast(`Moved to ${target}`, "success");
    } catch {
      toast("Failed to update sprint", "error");
      // A removed row cannot be put back by patching it, and the server is the only
      // thing that still knows what the scope should contain
      if (!leaves) loadDataRef.current();
    }
  }

  async function handleContextDuplicate(taskId: string) {
    try {
      // Same payload as the task screen's Duplicate, so the two cannot disagree about what a
      // copy is — see src/lib/task-duplicate.ts. Read whole: the board holds no description
      const whole = await api.get(`/api/projects/${projectId}/tasks/${taskId}`);
      await api.post(`/api/projects/${projectId}/tasks`, duplicatePayload(whole));
      toast("Task duplicated", "success");
      loadData();
    } catch {
      toast("Failed to duplicate task", "error");
    }
  }

  async function handleContextDelete(taskId: string, force?: boolean) {
    const remove = (asForce?: boolean) =>
      api.del(
        `/api/projects/${projectId}/tasks/${taskId}`,
        asForce ? { force: true } : undefined
      );
    setDeleting(true);
    try {
      await remove(force);
      dropReadsInFlight();
      setTasks((prev) => prev.filter((t) => t._id !== taskId));
      toast("Task deleted", "success");
    } catch (err) {
      // The board already parks a refused *move* and asks; a refused delete reached the same
      // endpoint shape and got a flat error instead, which is the asymmetry this ticket is about
      // one layer out (BP-337 review).
      const failure = err as { status?: number; body?: { runConflict?: RunConflict } };
      if (failure?.status === 409 && failure.body?.runConflict) {
        const task = tasks.find((t) => t._id === taskId);
        setConfirmContextDelete(null);
        setHeldDelete({
          retry: () => remove(true),
          conflict: failure.body.runConflict,
          taskKey: `${project?.key}-${task?.taskNumber}`,
        });
        return;
      }
      toast("Failed to delete task", "error");
    } finally {
      setDeleting(false);
      setConfirmContextDelete(null);
    }
  }

  function applyArchived(ids: Iterable<string>, archivedAt: string | null) {
    const changed = new Set(ids);
    dropReadsInFlight();
    const touchesEpic = tasks.some((t) => changed.has(t._id) && t.parent);
    setTasks((prev) =>
      showArchived
        ? prev.map((t) => (changed.has(t._id) ? { ...t, archivedAt } : t))
        : prev.filter((t) => !changed.has(t._id))
    );
    if (touchesEpic) loadDataRef.current();
  }

  async function handleContextArchive(taskId: string, force?: boolean) {
    const archive = (asForce?: boolean) =>
      api.post(`/api/projects/${projectId}/tasks/${taskId}/archive`, asForce ? { force: true } : {});
    try {
      const updated = (await writing(() => archive(force))) as Partial<ApiTask>;
      applyArchived([taskId], updated.archivedAt ?? new Date().toISOString());
      toast("Task archived", "success");
    } catch (err) {
      const failure = err as { status?: number; body?: { runConflict?: RunConflict } };
      if (failure?.status === 409 && failure.body?.runConflict) {
        const task = tasks.find((t) => t._id === taskId);
        setHeldArchive({
          retry: () => archive(true),
          conflict: failure.body.runConflict,
          taskKey: `${project?.key}-${task?.taskNumber}`,
        });
        return;
      }
      toast("Failed to archive task", "error");
    }
  }

  async function forceHeldArchive() {
    if (!heldArchive) return;
    const pending = heldArchive;
    setForcing(true);
    try {
      await pending.retry();
      toast(`${pending.taskKey} taken from the worker and archived`, "success");
    } catch {
      toast("Failed to archive task", "error");
    } finally {
      setForcing(false);
      setHeldArchive(null);
    }
    loadData();
  }

  async function handleContextRestore(taskId: string) {
    try {
      await writing(() => api.del(`/api/projects/${projectId}/tasks/${taskId}/archive`));
      applyArchived([taskId], null);
      toast("Task restored", "success");
    } catch {
      toast("Failed to restore task", "error");
    }
  }

  async function handleBulkArchive() {
    const ids = Array.from(selectedTasks);
    const outcomes = await Promise.allSettled(
      ids.map((id) => api.post(`/api/projects/${projectId}/tasks/${id}/archive`, {}))
    );
    const archived = ids.filter((_, i) => outcomes[i].status === "fulfilled");
    const held = outcomes
      .map((outcome, i) => ({ outcome, id: ids[i] }))
      .filter(({ outcome }) => {
        if (outcome.status !== "rejected") return false;
        const failure = outcome.reason as { status?: number; body?: { runConflict?: unknown } };
        return failure?.status === 409 && !!failure.body?.runConflict;
      })
      .map(({ id }) => tasks.find((t) => t._id === id)?.taskNumber)
      .filter(Boolean);

    applyArchived(archived, new Date().toISOString());
    setSelectedTasks(new Set());

    if (archived.length === ids.length) {
      toast(`Archived ${ids.length} task${ids.length === 1 ? "" : "s"}`, "success");
    } else if (held.length > 0) {
      const names = held.map((n) => `${project?.key}-${n}`).join(", ");
      toast(`Archived ${archived.length} of ${ids.length}. ${names} being executed by a worker.`, "error");
    } else {
      toast(`Archived ${archived.length} of ${ids.length}`, "error");
    }
  }

  async function forceHeldDelete() {
    if (!heldDelete) return;
    const pending = heldDelete;
    setForcing(true);
    try {
      await pending.retry();
      toast("Task deleted", "success");
    } catch {
      toast("Failed to delete task", "error");
    } finally {
      setForcing(false);
      setHeldDelete(null);
    }
    loadData();
  }

  const visibleTasks = useMemo(
    () => (showArchived ? tasks : tasks.filter((t) => !t.archivedAt)),
    [tasks, showArchived]
  );

  const configuredDays = doneWindowDaysOf(project);
  const doneWindow: DoneWindowNotice | null =
    !windowDone || scope !== "all" || viewMode !== "board" || configuredDays === 0
      ? null
      : showOlderDone
        ? { days: configuredDays, hidden: 0, showingAll: true }
        : olderDone && olderDone.days > 0
          ? { days: olderDone.days, hidden: olderDone.hidden, showingAll: false }
          : null;
  const toggleOlderDone = useCallback(() => setShowOlderDone((on) => !on), []);

  return {
    project,
    tasks: visibleTasks,
    sprints,
    assignableUsers,
    loading,
    loadError: loadFailure !== null,
    loadFailure,
    reload: loadData,
    viewMode,
    setViewMode,
    showNewTask,
    setShowNewTask,
    scope,
    loadedScope,
    selectedTasks,
    setSelectedTasks,
    selectionMode,
    setSelectionMode,
    confirmBulkDelete,
    setConfirmBulkDelete,
    bulkDeleting,
    confirmContextDelete,
    setConfirmContextDelete,
    deleting,
    moveQuestions,
    bulkMoveResult,
    setBulkMoveResult,
    heldDelete,
    setHeldDelete,
    forceHeldDelete,
    showArchived,
    setShowArchived,
    heldArchive,
    setHeldArchive,
    forceHeldArchive,
    handleContextArchive,
    handleContextRestore,
    handleBulkArchive,
    forcing,
    handleStatusChange,
    handleTaskDrop,
    handleReorder,
    handleBulkMove,
    handleBulkSprint,
    handleBulkDelete,
    applySprintChange,
    patchTask,
    handleAssigneeChange,
    handleFieldValueChange,
    handleRowSprintChange,
    handleContextDuplicate,
    handleContextDelete,
    doneWindow,
    toggleOlderDone,
  };
}
