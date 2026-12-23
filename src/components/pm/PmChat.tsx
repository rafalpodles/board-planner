"use client";

import { holds } from "@/lib/permissions";
import { useOrganisation } from "@/hooks/use-organisation";
import { pmUnavailable } from "@/lib/cloud-copy";
import { useCallback, useEffect, useImperativeHandle, useRef, useState, KeyboardEvent, type RefObject } from "react";
import Link from "next/link";
import { useApi } from "@/hooks/use-api";
import { emitBoardRefresh } from "@/lib/board-refresh";
import { usePollWhileVisible } from "@/hooks/use-poll-while-visible";
import { ApiPmMessage, ApiProject, ApiTask } from "@/types";
import { Button } from "@/components/ui/Button";
import { MarkdownContent } from "@/components/ui/MarkdownContent";
import { SuggestionList } from "@/components/ui/SuggestionList";
import { useTriggerAutocomplete } from "@/hooks/use-trigger-autocomplete";
import { useEditorTriggers, useMentionablePeople } from "@/hooks/use-editor-triggers";
import { useAuth } from "@/hooks/use-auth";
import { nameMentions, type MentionablePerson } from "@/lib/mention-names";
import { timeAgo } from "@/lib/time";
import { downscaleImage, estimateImageTokens } from "@/lib/image-resize";
import { isPmLockedByInstance, isPmRunnable, pmDisabledReason } from "@/lib/pm/gate";
import { taskPath } from "@/lib/urls";
import { useOpenTask } from "@/hooks/use-open-task";
import { useMediaQuery } from "@/hooks/use-media-query";
import { Modal } from "@/components/ui/Modal";
import { BoardLoadFailed } from "@/components/ui/LoadFailed";
import { AiKeyUnreadable, AiLocked, AiNeedsKey } from "@/components/AiNeedsKey";
import { EMPTY_THREAD, withNewestPage, withOlderPage, type ThreadPage } from "./thread-paging";
import { AiBadge } from "@/components/ui/AiBadge";
import { toolStatus } from "./tool-status";
import { ProposalCard } from "./ProposalCard";

const WRITING = "PM is writing…";
const MAX_ATTACHMENTS = 4;
const MAX_INPUT_HEIGHT = 200;

const RECOVERY_INTERVAL_MS = 3000;
// Two phases, because the turn may well still be running: the route is allowed maxDuration = 300
// and the agent loop runs up to MAX_STEPS completions with no per-call timeout. Blocking the
// composer for that long is the wedge again, and giving up at 30s abandons answers that land.
const RECOVERY_BLOCK_MS = 30_000;
const RECOVERY_WINDOW_MS = 300_000;

interface PendingAttachment {
  fileId: string;
  mimeType: string;
  width: number;
  height: number;
  bytes: number;
  previewUrl: string;
}

const ACTION_ICONS: Record<string, string> = {
  create_task: "✚",
  update_task: "✎",
  change_status: "→",
  assign_task: "@",
  add_comment: "💬",
};

interface LiveAnswerHandle {
  append: (text: string) => void;
  clear: () => void;
}

// Holds the streaming text itself, so a chunk re-renders this bubble and not the whole thread
function LiveAnswer({
  handle,
  onGrow,
  mentions,
  reader,
}: {
  handle: RefObject<LiveAnswerHandle | null>;
  onGrow: () => void;
  mentions: readonly MentionablePerson[];
  reader?: string;
}) {
  const [text, setText] = useState("");
  useImperativeHandle(handle, () => ({ append: (chunk) => setText((prev) => prev + chunk), clear: () => setText("") }), []);
  useEffect(() => {
    if (text) onGrow();
  }, [text, onGrow]);
  if (!text) return null;
  return (
    <div className="text-sm prose-sm break-words" data-testid="pm-live-text">
      <MarkdownContent mentions={mentions} reader={reader}>{text}</MarkdownContent>
    </div>
  );
}

export function PmChat({
  projectId,
  preloadedProject,
  showTitle = false,
}: {
  projectId: string;
  preloadedProject?: ApiProject;
  showTitle?: boolean;
}) {
  const api = useApi();
  const cloud = useOrganisation().organisation?.cloud === true;

  const [project, setProject] = useState<ApiProject | null>(preloadedProject ?? null);
  const [thread, setThread] = useState<ThreadPage>(EMPTY_THREAD);
  const { messages, nextCursor } = thread;
  const newestId = messages.at(-1)?._id;
  const loadingOlder = useRef(false);
  const [olderFailed, setOlderFailed] = useState(false);
  const [taskIdByKey, setTaskIdByKey] = useState<Record<string, string>>({});
  const openTask = useOpenTask();
  const [input, setInput] = useState("");
  const roomForKeyboardHints = useMediaQuery("(min-width: 640px)");
  const [working, setWorking] = useState(false);
  const [workingStatus, setWorkingStatus] = useState("");
  const [pending, setPending] = useState<PendingAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [expandedImage, setExpandedImage] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const people = useMentionablePeople(projectId);
  const { user } = useAuth();
  const triggers = useEditorTriggers(projectId, project?.key, people);
  const mention = useTriggerAutocomplete(triggers, inputRef, setInput);
  const [liveActions, setLiveActions] = useState<{ tool: string; taskKey?: string; summary: string }[]>([]);
  const liveAnswer = useRef<LiveAnswerHandle | null>(null);
  const stickToBottom = useRef(true);
  const stopRequested = useRef(false);
  const [recovering, setRecovering] = useState(false);
  const [stopping, setStopping] = useState(false);
  // The server takes a turn's lock before it answers the send, and answers at once, so an answer
  // means the turn is held. Until then a Stop may have nothing to stop: the server says so, and that
  // is not "it finished".
  const turnAccepted = useRef(false);
  const stopPending = useRef(false);
  // Which send a Stop was pressed for. A refused send ends its generation, so a Stop answered late
  // cannot be held over for the next one.
  const sendGeneration = useRef(0);
  const [errorState, setErrorState] = useState("");
  const [lastFailedInput, setLastFailedInput] = useState("");
  // Separate from the text: a refused image-only send has nothing typed, and `lastFailedInput`
  // alone is falsy there, which is why no Retry appeared (BP-451).
  const [retryable, setRetryable] = useState(false);
  const optimisticSeq = useRef(0);
  const recoveryStartedAt = useRef(0);
  // The answer this send is waiting for is whichever assistant message is NOT this one. Without it
  // the poll accepts any trailing assistant message with content — including the previous turn's,
  // which ends recovery instantly while the real turn is still running.
  const answerBefore = useRef("");
  const [loading, setLoading] = useState(true);
  const [projectFailure, setProjectFailure] = useState<unknown>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  // Height is measured, not declared: `auto` first so shrinking is possible, then
  // the content height capped, past which the textarea scrolls on its own
  useEffect(() => {
    const field = inputRef.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${Math.min(field.scrollHeight, MAX_INPUT_HEIGHT)}px`;
  }, [input]);

  const refreshTaskMap = useCallback(async () => {
    try {
      const tasks: ApiTask[] = await api.get(`/api/projects/${projectId}/tasks?archived=include`);
      const proj = project ?? (await api.get(`/api/projects/${projectId}`));
      const map: Record<string, string> = {};
      for (const t of tasks) map[`${proj.key}-${t.taskNumber}`] = t._id;
      setTaskIdByKey(map);
    } catch {
      // non-critical: chips fall back to non-links
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, project]);

  const loadMessages = useCallback(async (replace = false) => {
    const data = await api.get(`/api/projects/${projectId}/pm/messages?limit=50`);
    const newest: ThreadPage = { messages: data.messages, nextCursor: data.nextCursor };
    setThread((current) => (replace ? newest : withNewestPage(current, newest)));
    setOlderFailed(false);
    return data.messages as ApiPmMessage[];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    const projectPromise = preloadedProject
      ? Promise.resolve(preloadedProject).then(setProject)
      : api.get(`/api/projects/${projectId}`).then(setProject, setProjectFailure);
    Promise.all([projectPromise, loadMessages(true).catch(() => {})]).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, loadAttempt]);

  useEffect(() => {
    refreshTaskMap();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?._id]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [newestId, liveActions, working]);

  const followLiveAnswer = useCallback(() => {
    if (stickToBottom.current) bottomRef.current?.scrollIntoView({ block: "end" });
  }, []);

  // A Stop in flight owns the label: the stream goes on until the abort lands
  const showStatus = (label: string) => {
    if (!stopRequested.current) setWorkingStatus(label);
  };

  // Stream lost mid-turn: poll history until the assistant message is finalized (BP-452).
  const recoveryPoll = useCallback(async () => {
    // A deadline rather than a count. usePollWhileVisible fires once on mount and again on every
    // return to the tab, so an attempt counter is spent by alt-tabbing rather than by time.
    const elapsed = Date.now() - recoveryStartedAt.current;
    try {
      const msgs = await loadMessages();
      const last = msgs[msgs.length - 1];
      if (last && last.role === "assistant" && last.content && last._id !== answerBefore.current) {
        setRecovering(false);
        setWorking(false);
        setStopping(false);
        setWorkingStatus("");
        setLiveActions([]);
        refreshTaskMap();
        emitBoardRefresh(projectId);
        return;
      }
    } catch {
      // a failed load still counts against the deadline
    }
    if (elapsed >= RECOVERY_WINDOW_MS) {
      setRecovering(false);
      setWorking(false);
      setStopping(false);
      setWorkingStatus("");
      setErrorState("Lost the connection and could not recover the answer.");
      return;
    }
    if (elapsed >= RECOVERY_BLOCK_MS) {
      // Stop blocking, keep watching. The turn may still be running, and the answer lands here on
      // its own when it does.
      setWorking(false);
      setStopping(false);
      setWorkingStatus("");
      setErrorState(
        "The connection dropped. The turn may still be running; the answer will appear here if it lands."
      );
    }
  }, [loadMessages, refreshTaskMap]);
  useEffect(() => {
    if (recovering) recoveryStartedAt.current = Date.now();
  }, [recovering]);
  usePollWhileVisible(recoveryPoll, RECOVERY_INTERVAL_MS, recovering);

  async function interrupt() {
    stopRequested.current = true;
    setStopping(true);
    setWorkingStatus("Stopping…");
    await requestStop();
  }

  async function requestStop() {
    const heldWhenAsked = turnAccepted.current;
    const generation = sendGeneration.current;
    try {
      await api.post(`/api/projects/${projectId}/pm/interrupt`, {});
    } catch (error) {
      // Keyed on what the route said, not on the status: withProjectPermission answers 404 to
      // an instance admin for a project it cannot resolve, and reading that as "the turn
      // finished" leaves Stop dead.
      const { status, body } = error as { status?: number; body?: { error?: string } };
      const noTurn = status === 404 && body?.error === "No PM turn is running for this project";
      if (noTurn) {
        // Finished on its own, when the server had answered the send before this was asked
        if (heldWhenAsked) return;
        // The send this was for has been refused, or replaced: there is no turn coming to stop
        if (generation !== sendGeneration.current) return;
        // Answered in the meantime, so the lock may have been taken after the server looked: ask again
        if (turnAccepted.current) return requestStop();
        // The send has not reached the lock yet. The turn is about to start, and nothing the person
        // pressed would stop it; the answer to the send is what says when to ask again
        stopPending.current = true;
        return;
      }
      stopRequested.current = false;
      setStopping(false);
      setWorkingStatus("");
      setErrorState(
        status === undefined
          ? "Could not reach the server to stop the turn."
          : (error as Error).message || "Could not stop the turn."
      );
    }
  }

  async function addFiles(files: File[]) {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (images.length === 0) return;
    // This writes the shared banner, and a Retry left over from an earlier failure would render
    // beside a sentence about attachments and resend that older message.
    setRetryable(false);
    // `pending` is read from this closure while the uploads below append to it one at a time, so a
    // second call landing mid-batch would compute its room against a count still growing.
    if (uploading) {
      setErrorState("Still attaching; try that again in a moment.");
      return;
    }

    const room = MAX_ATTACHMENTS - pending.length;
    if (room <= 0) {
      setErrorState(
        `Attached 0 of ${images.length}: ${MAX_ATTACHMENTS} images per message, and ${pending.length} already attached.`
      );
      return;
    }

    const taking = images.slice(0, room);
    setUploading(true);
    setErrorState(
      taking.length < images.length
        ? `Attached ${taking.length} of ${images.length}: ${MAX_ATTACHMENTS} images per message${
            pending.length ? `, and ${pending.length} already attached` : ""
          }.`
        : ""
    );
    try {
      for (const original of taking) {
        const resized = await downscaleImage(original);
        const form = new FormData();
        form.append("file", resized.file);
        form.append("projectId", projectId);
        const res = await api.upload("/api/uploads", form);
        setPending((prev) => [
          ...prev,
          {
            fileId: res.fileId,
            mimeType: resized.file.type,
            width: resized.width,
            height: resized.height,
            bytes: resized.file.size,
            previewUrl: URL.createObjectURL(resized.file),
          },
        ]);
      }
    } catch (err) {
      setErrorState(err instanceof Error ? err.message : "Could not attach that image.");
    } finally {
      setUploading(false);
    }
  }

  function removePending(fileId: string) {
    setPending((prev) => {
      const gone = prev.find((p) => p.fileId === fileId);
      if (gone) URL.revokeObjectURL(gone.previewUrl);
      return prev.filter((p) => p.fileId !== fileId);
    });
  }

  async function send(text: string) {
    const message = text.trim();
    if ((!message && pending.length === 0) || working || uploading) return;
    setErrorState("");
    // Written on every failure and never cleared, so a later, unrelated banner offered Retry for
    // whatever had failed last — including the give-up above, which must not spend a second turn.
    setLastFailedInput("");
    setRetryable(false);
    answerBefore.current =
      [...messages].reverse().find((m) => m.role === "assistant")?._id ?? "";
    setInput("");
    // A suggestion still on its way would otherwise open over the emptied box
    mention.close();
    setStopping(false);
    stopRequested.current = false;
    turnAccepted.current = false;
    sendGeneration.current++;
    setWorking(true);
    setWorkingStatus("PM is thinking…");
    setLiveActions([]);

    const sentPending = pending;
    const sentAttachments = pending.map(({ previewUrl: _preview, ...rest }) => rest);
    setPending([]);

    const optimisticId = `local-${optimisticSeq.current++}`;
    setThread((current) => ({
      ...current,
      messages: [
        ...current.messages,
        {
          _id: optimisticId,
          project: projectId,
          role: "user",
          content: message,
          actions: [],
          attachments: sentAttachments,
          trigger: { type: "chat" },
          triggeredBy: null,
          createdAt: new Date().toISOString(),
        },
      ],
    }));

    // The thumbnails come back rather than being cleared on the way out: the upload survives in
    // GridFS but nothing on screen could reach it (BP-451).
    /**
     * `worthRetrying` is about the refusal, not the message: a 400 is decided by the bytes in the
     * request, so the same Retry produces the same 400 for ever.
     */
    function unsend(reason: string, worthRetrying: boolean) {
      // A Stop pressed for a turn that was never taken has nothing left to stop
      stopPending.current = false;
      sendGeneration.current++;
      setWorking(false);
      setWorkingStatus("");
      setThread((current) => ({ ...current, messages: current.messages.filter((m) => m._id !== optimisticId) }));
      setInput(message);
      // Merged rather than overwritten, because onDrop is not gated on `working` and anything added
      // mid-flight would otherwise be discarded with its upload orphaned. Clamped, because nothing
      // else clamps this one: `addFiles` is no longer the only writer.
      setPending((now) => [...sentPending, ...now].slice(0, MAX_ATTACHMENTS));
      setErrorState(reason);
      setLastFailedInput(message);
      setRetryable(worthRetrying);
    }

    let response: Response;
    try {
      response = await api.stream(`/api/projects/${projectId}/pm/chat`, {
        message,
        ...(sentAttachments.length ? { attachments: sentAttachments } : {}),
      });
    } catch {
      unsend("Could not reach the server.", true);
      return;
    }

    // Nothing is persisted before the stream opens, so a refusal on any status is a turn that did
    // not run. A 409 in particular is not one to recover: the lock is per project and owner-blind,
    // so it may even be this reader's own turn from another tab (BP-452).
    if (!response.ok) {
      const err = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
      // The server's own words for a refusal about the key: it knows whether a plan or a re-entered key is the fix
      if (response.status === 402 || (response.status === 503 && err.reason === "own_key_unreadable") || (response.status === 403 && err.reason === "ai_locked")) {
        unsend(err.error || "The PM agent needs your own key or the Pro plan.", false);
      } else if (response.status === 503) {
        unsend(err.error || pmUnavailable(cloud), false);
      } else {
        // A 400 is deterministic in the request; a 409 or 429 is about the moment
        unsend(err.error || "Request failed.", response.status !== 400);
      }
      return;
    }

    // The server has taken the turn's lock, so a Stop that came too early can be asked again now
    turnAccepted.current = true;
    if (stopPending.current) {
      stopPending.current = false;
      void requestStop();
    }

    try {
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finished = false;

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let sep;
        while ((sep = buffer.indexOf("\n\n")) !== -1) {
          const chunk = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          const eventLine = chunk.match(/^event: (.+)$/m)?.[1];
          const dataLine = chunk.match(/^data: (.+)$/m)?.[1];
          if (!eventLine || !dataLine) continue;
          const data = JSON.parse(dataLine);

          if (eventLine === "round") {
            liveAnswer.current?.clear();
            showStatus("PM is thinking…");
          } else if (eventLine === "delta") {
            liveAnswer.current?.append(data.text);
            showStatus(WRITING);
          } else if (eventLine === "tool") {
            // Once a call begins, what came before it is not the answer
            if (data.phase === "preparing") liveAnswer.current?.clear();
            showStatus(toolStatus(data.tool, data.phase));
          } else if (eventLine === "action") {
            setLiveActions((prev) => [...prev, data]);
            showStatus(nameMentions(data.summary, people));
            emitBoardRefresh(projectId);
          } else if (eventLine === "done" || eventLine === "error") {
            finished = true;
            if (eventLine === "error" && data.error) {
              setErrorState(data.error);
              setLastFailedInput(message);
              // Not `unsend`: this turn ran, so its attachments are on the persisted message and
              // resending them would upload the same image twice. Which leaves nothing honest to
              // offer when the send carried one — a Retry there resends the text without the
              // picture, and with nothing typed it calls send("") and does nothing at all.
              setRetryable(message.length > 0 && sentAttachments.length === 0);
            }
          }
        }
      }

      if (!finished) {
        // Stream ended without done/error — recover via polling
        setRecovering(true);
        setWorkingStatus("Connection lost, recovering the answer…");
        return;
      }

      await loadMessages();
      refreshTaskMap();
      emitBoardRefresh(projectId);
      setWorking(false);
      setStopping(false);
      setWorkingStatus("");
      setLiveActions([]);
    } catch {
      setRecovering(true);
      setWorkingStatus("Connection lost, recovering the answer…");
    }
  }

  async function loadOlder() {
    const before = nextCursor;
    if (!before || loadingOlder.current) return;
    loadingOlder.current = true;
    setOlderFailed(false);
    try {
      const data = await api.get(`/api/projects/${projectId}/pm/messages?limit=50&before=${before}`);
      setThread((current) =>
        withOlderPage(current, before, { messages: data.messages, nextCursor: data.nextCursor })
      );
    } catch {
      setOlderFailed(true);
    } finally {
      loadingOlder.current = false;
    }
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // While the list is open Enter picks from it, and a pick must never also send
    mention.onKeyDown(e);
    if (e.defaultPrevented) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send(input);
    }
  }

  function actionChips(actions: { tool: string; taskKey?: string; summary: string }[]) {
    if (!actions.length) return null;
    return (
      <div className="flex flex-wrap gap-1.5 mt-2">
        {actions.map((a, i) => {
          const taskId = a.taskKey ? taskIdByKey[a.taskKey] : undefined;
          const chip = (
            <span className="inline-flex items-center gap-1 text-xs bg-bg-input border border-border rounded-full px-2 py-0.5 text-text-muted hover:text-text transition-colors">
              <span>{ACTION_ICONS[a.tool] || "•"}</span>
              {nameMentions(a.summary, people)}
            </span>
          );
          const href = taskPath(projectId, a.taskKey!);
          return taskId ? (
            <Link
              key={i}
              href={href}
              // The widget is mounted in the shell, so a chip can be clicked from the task page,
              // where a soft navigation draws the task twice (BP-533). Modified clicks are left
              // to the browser — a new tab is a document of its own.
              onClick={(e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                openTask(href);
              }}
            >
              {chip}
            </Link>
          ) : (
            <span key={i}>{chip}</span>
          );
        })}
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-2 border-primary border-t-transparent" />
      </div>
    );
  }

  if (!project && projectFailure) {
    return (
      <BoardLoadFailed
        reason={projectFailure}
        onRetry={() => {
          setProjectFailure(null);
          setLoading(true);
          setLoadAttempt((n) => n + 1);
        }}
      />
    );
  }

  if (project && !holds(project, "pm.chat")) {
    return (
      <div className="px-4 py-10 text-center space-y-3">
        <h1 className="text-xl font-bold">PM Agent</h1>
        <p className="text-sm text-text-muted">
          Your role on this board does not include the PM agent. A board owner can change it under the
          project&apos;s Settings → General.
        </p>
      </div>
    );
  }

  if (!project?.pmAvailable && project?.pmKeyUnreadable) {
    return (
      <div className="mx-auto max-w-md px-4 py-10 space-y-3">
        <h1 className="text-xl font-bold text-center">PM Agent</h1>
        <AiKeyUnreadable what="The PM agent" />
      </div>
    );
  }

  if (!project?.pmAvailable && project?.pmLocked) {
    return (
      <div className="mx-auto max-w-md px-4 py-10 space-y-3">
        <h1 className="text-xl font-bold text-center">PM Agent</h1>
        <AiLocked what="The PM agent" />
      </div>
    );
  }

  if (!project?.pmAvailable && project?.pmNeedsPlan) {
    return (
      <div className="mx-auto max-w-md px-4 py-10 space-y-3">
        <h1 className="text-xl font-bold text-center">PM Agent</h1>
        <AiNeedsKey what="The PM agent" />
      </div>
    );
  }

  if (!project?.pmAvailable || !isPmRunnable(project?.pm)) {
    const locked = isPmLockedByInstance(project?.pm);
    return (
      <div className="px-4 py-10 text-center space-y-3">
        <h1 className="text-xl font-bold">PM Agent</h1>
        <p className="text-sm text-text-muted">
          {!project?.pmAvailable
            ? pmUnavailable(cloud)
            : locked
              ? `${pmDisabledReason(project?.pm)}; it cannot be re-enabled from project settings.`
              : "The PM agent is disabled for this project; enable it in settings."}
        </p>
        {/* Project settings cannot clear an instance lock, so sending someone there is a dead end */}
        {!locked && (
          <Link href={`/projects/${projectId}/settings`} className="text-primary text-sm hover:underline">
            Go to settings
          </Link>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full min-h-0 px-3">
      {showTitle && (
        <h1 className="font-bold text-lg py-2 border-b border-border">PM: {project.name}</h1>
      )}
      <div
        className="flex-1 overflow-y-auto py-4 space-y-4 min-h-0"
        onScroll={(e) => {
          const el = e.currentTarget;
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {nextCursor && (
          <div className="text-center">
            <button onClick={loadOlder} className="text-xs text-text-muted hover:text-text cursor-pointer">
              Load older messages
            </button>
            {olderFailed && (
              <p role="status" className="mt-1 text-xs text-danger">
                Could not load older messages.
              </p>
            )}
          </div>
        )}
        {messages.length === 0 && !working && (
          <p className="text-sm text-text-muted text-center py-10">
            Talk to the PM: ask it to break a feature into tasks, refine a backlog or report on project state.
            The PM agent is an AI model, not a person, and its answers can be wrong.
          </p>
        )}
        {messages.map((m) => (
          <div key={m._id} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
            <div
              className={
                m.role === "user"
                  ? "max-w-[85%] bg-primary/10 border border-primary/20 rounded-lg px-3 py-2"
                  : "max-w-[85%] bg-bg-card border border-border rounded-lg px-3 py-2"
              }
            >
              {m.role === "assistant" && (
                <>
                  <p className="mb-1 mr-1.5 inline-block text-caption font-medium text-text-muted">PM Agent</p>
                  <AiBadge />
                </>
              )}
              {m.trigger && m.trigger.type !== "chat" && (
                <span className="inline-flex items-center text-caption text-text-muted bg-bg-input rounded-full px-2 py-0.5 mb-1">
                  {m.trigger.type === "daily_review"
                    ? "Scheduled review"
                    : `Auto review: ${m.trigger.taskKey}`}
                </span>
              )}
              {m.attachments && m.attachments.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mb-1.5">
                  {m.attachments.map((a) => (
                    <button
                      key={a.fileId}
                      onClick={() => setExpandedImage(`/api/uploads/${a.fileId}`)}
                      aria-label="Expand image"
                      className="cursor-pointer"
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={`/api/uploads/${a.fileId}`}
                        alt="Attached screenshot"
                        className="h-24 w-24 rounded border border-border object-cover"
                      />
                    </button>
                  ))}
                </div>
              )}
              <div className="text-sm prose-sm break-words">
                <MarkdownContent mentions={people} reader={user?.username}>{m.content || (m.attachments?.length ? "" : "…")}</MarkdownContent>
              </div>
              {actionChips(m.actions)}
              {m.proposal && (
                <ProposalCard
                  projectId={projectId}
                  messageId={m._id}
                  proposal={m.proposal}
                  onDecided={(proposal) =>
                    setThread((current) => ({
                      ...current,
                      messages: current.messages.map((other) => (other._id === m._id ? { ...other, proposal } : other)),
                    }))
                  }
                />
              )}
              <p className="text-caption text-text-muted mt-1">{timeAgo(m.createdAt)}</p>
            </div>
          </div>
        ))}
        {working && (
          <div className="flex justify-start">
            <div className="max-w-[85%] bg-bg-card border border-border rounded-lg px-3 py-2">
              <p className="mb-1 mr-1.5 inline-block text-caption font-medium text-text-muted">PM Agent</p>
              <AiBadge />
              <LiveAnswer handle={liveAnswer} onGrow={followLiveAnswer} mentions={people} reader={user?.username} />
              <div
                className="flex items-center gap-2 text-sm text-text-muted"
                role="status"
                aria-live={workingStatus === WRITING ? "off" : "polite"}
              >
                <div className="animate-spin rounded-full h-3.5 w-3.5 border-2 border-primary border-t-transparent shrink-0" />
                {workingStatus || "PM is working…"}
              </div>
              {actionChips(liveActions)}
            </div>
          </div>
        )}
        <div ref={bottomRef} />
      </div>

      {errorState && (
        <div className="mb-2 text-sm text-danger flex items-center gap-3">
          <span>{errorState}</span>
          {/* The same conditions `send` refuses on: offering a button that cannot run is what
              made a click clear the banner and send nothing (BP-552) */}
          {retryable && !working && !uploading && (lastFailedInput || pending.length > 0) && (
            <Button size="sm" variant="secondary" onClick={() => send(lastFailedInput)}>
              Retry
            </Button>
          )}
        </div>
      )}

      {pending.length > 0 && (
        <div className="flex flex-wrap gap-2 pt-2">
          {pending.map((p) => (
            <div key={p.fileId} className="relative">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={p.previewUrl}
                alt="Attachment preview"
                className="h-16 w-16 rounded border border-border object-cover"
              />
              <button
                onClick={() => removePending(p.fileId)}
                aria-label="Remove attachment"
                className="absolute -right-1.5 -top-1.5 flex h-5 w-5 items-center justify-center rounded-full
                  border border-border bg-bg-card text-xs text-text-muted hover:text-danger cursor-pointer"
              >
                ✕
              </button>
              <span className="mt-0.5 block text-center text-caption text-text-muted">
                ~{estimateImageTokens(p.width, p.height).toLocaleString()} tok
              </span>
            </div>
          ))}
        </div>
      )}

      <div
        className={`pb-3 pt-2 border-t flex gap-2 items-end ${
          dragOver ? "border-primary" : "border-border"
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          addFiles([...e.dataTransfer.files]);
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          multiple
          hidden
          onChange={(e) => {
            addFiles([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        {/* Inside the field, pinned to its bottom edge: the field grows with the
            message, so a centred icon would drift away from the caret */}
        <div className="relative flex-1">
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={working || uploading || pending.length >= MAX_ATTACHMENTS}
            title="Attach an image"
            aria-label="Attach an image"
            className="focus-ring absolute bottom-1.5 left-1.5 flex h-7 w-7 items-center justify-center rounded
              text-text-muted hover:bg-bg-hover hover:text-text transition-colors cursor-pointer
              disabled:opacity-50 disabled:cursor-default disabled:hover:bg-transparent
              after:absolute after:-inset-2 after:content-['']"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"
              />
            </svg>
          </button>
          <SuggestionList
            items={mention.items}
            index={mention.index}
            onPick={mention.choose}
            onHover={mention.setIndex}
          />
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              mention.detect(e.target.value, e.target.selectionStart);
            }}
            onKeyDown={handleKeyDown}
            onBlur={() => setTimeout(mention.close, 150)}
            onPaste={(e) => {
              // How people actually attach a screenshot
              const files = [...e.clipboardData.files];
              if (files.some((f) => f.type.startsWith("image/"))) {
                e.preventDefault();
                addFiles(files);
              }
            }}
            placeholder={
              uploading
                ? "Attaching image…"
                : roomForKeyboardHints
                  ? "Message the PM… (Enter sends, Shift+Enter for a new line, paste to attach)"
                  : "Message the PM… (paste to attach)"
            }
            rows={2}
            disabled={working}
            style={{ maxHeight: MAX_INPUT_HEIGHT }}
            className="focus-ring block w-full overflow-y-auto bg-bg-input border border-border rounded py-2 pl-10 pr-3 text-sm resize-none disabled:opacity-60"
          />
        </div>
        {working ? (
          <button
            onClick={interrupt}
            disabled={stopping}
            title={stopping ? "Stopping the PM turn…" : "Stop the PM turn"}
            aria-label="Stop the PM turn"
            className="h-9 w-9 shrink-0 flex items-center justify-center rounded border border-border
              bg-bg-input text-text-muted hover:text-danger hover:border-danger/50 transition-colors
              cursor-pointer disabled:opacity-50 disabled:cursor-default"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" strokeWidth={2.5} viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        ) : (
          <Button
            onClick={() => send(input)}
            disabled={uploading || (!input.trim() && pending.length === 0)}
          >
            Send
          </Button>
        )}
      </div>

      <Modal
        open={!!expandedImage}
        onClose={() => setExpandedImage(null)}
        title="Attachment"
      >
        {expandedImage && (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img
            src={expandedImage}
            alt="Attached screenshot"
            className="max-h-[70vh] w-auto mx-auto"
          />
        )}
      </Modal>
    </div>
  );
}
