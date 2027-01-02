"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { emitBoardRefresh } from "@/lib/board-refresh";
import { applyFieldChanges, fieldChanges, touchedOptions, type FieldChanges, type TouchedOptions } from "@/lib/custom-fields";
import { refIdOf } from "@/lib/handover";
import {
  ApiTask,
  Category,
  Priority,
  RecurrenceFrequency,
} from "@/types";

const AUTOSAVE_DEBOUNCE_MS = 700;
// How long a save waits for the one before it: a request that never settles must not hold every later edit
const SAVE_QUEUE_WAIT_MS = 15_000;

export type AutoSaveState = "idle" | "saving" | "saved" | "error";

/**
 * A criterion the user just typed has no id until the server assigns one. `clientKey` names it
 * until then, and is what the id that save minted is matched back to.
 */
export type ChecklistDraftItem = { _id?: string; clientKey?: string; text: string; done: boolean };

/**
 * Everything the detail view edits in place. `status` is absent because moving a task is its own
 * act with its own endpoint, not a field edit that autosaves under you.
 *
 * It used to be absent for a second reason — the status endpoint was the only path that ran the
 * transition side effects, so PUTting a status here would have silently skipped recurrence,
 * webhooks and notifications. BP-253 moved those behind one helper both paths call, so that is
 * no longer true and this omission is no longer load-bearing.
 */
export interface TaskDraft {
  title: string;
  description: string;
  priority: Priority;
  category: Category;
  assignee: string | null;
  dueDate: string | null;
  checklist: ChecklistDraftItem[];
  sprint: string | null;
  agent: string | null;
  recurrence: { frequency: RecurrenceFrequency; interval: number; endDate: string | null } | null;
  customFieldValues: Record<string, unknown>;
}

/** What a save sends. Project fields go as changes, since the screen may hold old values of the others */
type TaskEdits = Partial<Omit<TaskDraft, "customFieldValues">> & { customFieldChanges?: FieldChanges };

/** Seeds the draft and doubles as the server snapshot, so the two can never disagree */
export function draftFromTask(task: ApiTask): TaskDraft {
  return {
    title: task.title || "",
    description: task.description || "",
    priority: task.priority || "medium",
    category: task.category,
    assignee:
      (task.assignee && typeof task.assignee === "object" ? task.assignee.username : "") || null,
    dueDate: (task.dueDate ? task.dueDate.substring(0, 10) : "") || null,
    checklist: task.checklist || [],
    // The id, never the populated document: it is the picker's value and the thing compared
    // against the draft, and an object would make the field read as permanently edited.
    agent: refIdOf(task.agent),
    sprint: task.sprint || null,
    recurrence: task.recurrence
      ? {
          frequency: task.recurrence.frequency,
          interval: task.recurrence.interval,
          endDate: task.recurrence.endDate ? task.recurrence.endDate.substring(0, 10) : null,
        }
      : null,
    customFieldValues: task.customFieldValues || {},
  };
}

// Key order is whatever the server serialised, and `clientKey` exists only on this screen
const canonical = (_key: string, value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(
        Object.keys(value)
          .filter((key) => key !== "clientKey")
          .sort()
          .map((key) => [key, (value as Record<string, unknown>)[key]])
      )
    : value;
const same = (a: unknown, b: unknown) => JSON.stringify(a, canonical) === JSON.stringify(b, canonical);

const isEmpty = (value: object) => Object.keys(value).length === 0;

function editsBetween(server: TaskDraft, draft: TaskDraft, unanswered: TouchedOptions): TaskEdits {
  const edited: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draft)) {
    if (key !== "customFieldValues" && !same(value, server[key as keyof TaskDraft])) edited[key] = value;
  }
  const customFieldChanges = fieldChanges(server.customFieldValues, draft.customFieldValues, unanswered);
  return isEmpty(customFieldChanges) ? edited : { ...edited, customFieldChanges };
}

function adoptReload(mine: TaskDraft, previous: TaskDraft, next: TaskDraft, unanswered: TouchedOptions): TaskDraft {
  const adopted: Partial<TaskDraft> = {};
  for (const key of Object.keys(next) as (keyof TaskDraft)[]) {
    if (same(next[key], previous[key])) continue;
    if (key === "customFieldValues") {
      adopted[key] = applyFieldChanges(fieldChanges(previous[key], mine[key], unanswered), next[key]);
    } else if (same(mine[key], previous[key])) {
      adopted[key] = next[key] as never;
    }
  }
  return isEmpty(adopted) ? mine : { ...mine, ...adopted };
}

const optionsStillApart = (touched: TouchedOptions, a: Record<string, unknown>, b: Record<string, unknown>): TouchedOptions => {
  const has = (values: Record<string, unknown>, id: string, option: string) => [values[id]].flat().includes(option);
  return Object.fromEntries(
    Object.entries(touched).map(([id, options]) => [id, options.filter((o) => has(a, id, o) !== has(b, id, o))])
  );
};

type MintedIds = Map<string, string>;

function keepaliveFlush(url: string, body: TaskEdits) {
  fetch(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    keepalive: true,
  }).catch(() => {});
}

const afterAtMost = (previous: Promise<void>) =>
  Promise.race([previous, new Promise<void>((resolve) => setTimeout(resolve, SAVE_QUEUE_WAIT_MS))]);

function withMintedIds(items: ChecklistDraftItem[], minted: MintedIds): ChecklistDraftItem[] {
  if (!items.some((item) => !item._id && item.clientKey && minted.has(item.clientKey))) return items;
  return items.map((item) =>
    item._id || !item.clientKey || !minted.has(item.clientKey) ? item : { ...item, _id: minted.get(item.clientKey) }
  );
}

// Sent bare, a criterion gets a fresh id on every save, and History reads its edit as a removal and an addition
function withKnownIds(edited: TaskEdits, minted: MintedIds): TaskEdits {
  return edited.checklist ? { ...edited, checklist: withMintedIds(edited.checklist, minted) } : edited;
}

function recordMinted(sent: ChecklistDraftItem[], stored: { _id?: string }[] | undefined, minted: MintedIds) {
  if (!stored || stored.length !== sent.length) return;
  sent.forEach((item, i) => {
    const id = stored[i]._id;
    if (!item._id && item.clientKey && id) minted.set(item.clientKey, id);
  });
}

export function useTaskEditor(
  projectId: string,
  task: ApiTask,
  onRefused?: (err: unknown) => boolean,
  onWritten?: () => void
) {
  const refused = useRef(onRefused);
  refused.current = onRefused;
  const written = useRef(onWritten);
  written.current = onWritten;
  const api = useApi();
  const [draft, setDraft] = useState<TaskDraft>(() => draftFromTask(task));
  const [autoSaveState, setAutoSaveState] = useState<AutoSaveState>("idle");
  // Why the last save was refused. `use-api` puts the server's own message on the Error, and a
  // refusal a person can act on — "Title is required" — is the whole difference from "Save failed".
  const [autoSaveError, setAutoSaveError] = useState<string | null>(null);
  const [savedCount, setSavedCount] = useState(0);

  // What the server last told us each field holds. A field counts as edited only when it
  // differs from this, and auto-save sends edited fields alone — so a concurrent change to
  // a field this view never touched (a PM status move, say) is not written back over.
  const serverValues = useRef<TaskDraft>(draftFromTask(task));
  const localValues = useRef(draft);
  localValues.current = draft;
  // Options sent since the last save that answered: the server may hold them or not, so each save says
  // again how every one of them should be
  const unanswered = useRef<TouchedOptions>({});
  const savesOut = useRef(0);

  // The task was reloaded: adopt whatever changed underneath us, but only for fields the
  // user has not edited — their in-progress edits win and stay pending.
  useEffect(() => {
    const next = draftFromTask(task);
    const previous = serverValues.current;
    serverValues.current = next;
    if (savesOut.current === 0) {
      unanswered.current = optionsStillApart(unanswered.current, next.customFieldValues, localValues.current.customFieldValues);
    }
    const sent = unanswered.current;
    localValues.current = adoptReload(localValues.current, previous, next, sent);
    setDraft((d) => adoptReload(d, previous, next, sent));
  }, [task]);

  const editedFields = useCallback(() => editsBetween(serverValues.current, draft, unanswered.current), [draft]);

  const signature = JSON.stringify(editedFields());

  const minted = useRef<MintedIds>(new Map());
  // Autosaves go one at a time, so each leaves after the one that mints the ids it needs has answered
  const lastSave = useRef<Promise<void>>(Promise.resolve());
  // A flush carries every pending edit, so the autosaves still queued behind it would only write older values
  const generation = useRef(0);
  const closingFlush = useRef<Promise<boolean>>(Promise.resolve(true));

  // Read as the save leaves: the one before it, or a reload, may have moved what the server holds
  const bodyLeaving = useCallback((pending: TaskEdits): TaskEdits => {
    const { customFieldChanges, ...fields } = withKnownIds(pending, minted.current);
    const server = serverValues.current;
    const unsaved = Object.entries(fields).filter(([key, value]) => !same(value, server[key as keyof TaskDraft]));
    const edited: TaskEdits = Object.fromEntries(unsaved);
    if (!customFieldChanges) return edited;
    const now = fieldChanges(server.customFieldValues, localValues.current.customFieldValues, unanswered.current);
    if (isEmpty(now)) return edited;
    unanswered.current = touchedOptions(now);
    return { ...edited, customFieldChanges: now };
  }, []);

  const save = useCallback(
    async (pending: TaskEdits): Promise<boolean> => {
      const edited = bodyLeaving(pending);
      if (isEmpty(edited)) return true;
      const sent = unanswered.current;
      setAutoSaveState("saving");
      savesOut.current++;
      try {
        const saved: Partial<ApiTask> | undefined = await api.put(`/api/projects/${projectId}/tasks/${task._id}`, edited);
        written.current?.();
        if (edited.checklist) recordMinted(edited.checklist, saved?.checklist, minted.current);
        const { customFieldChanges = {}, ...fields } = withKnownIds(edited, minted.current);
        if (unanswered.current === sent) unanswered.current = {};
        serverValues.current = {
          ...serverValues.current,
          ...fields,
          customFieldValues: applyFieldChanges(customFieldChanges, serverValues.current.customFieldValues),
        };
        setDraft((d) => {
          const checklist = withMintedIds(d.checklist, minted.current);
          return checklist === d.checklist ? d : { ...d, checklist };
        });
        setAutoSaveError(null);
        setAutoSaveState("saved");
        setSavedCount((n) => n + 1);
        emitBoardRefresh(projectId);
        return true;
      } catch (err) {
        if (refused.current?.(err)) return false;
        setAutoSaveError(err instanceof Error && err.message ? err.message : null);
        setAutoSaveState("error");
        return false;
      } finally {
        savesOut.current--;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectId, task._id]
  );

  const persist = useCallback(
    (edited: TaskEdits): Promise<boolean> => {
      if (isEmpty(edited)) return Promise.resolve(true);
      const queuedIn = generation.current;
      const run = afterAtMost(lastSave.current).then(() => (queuedIn === generation.current ? save(edited) : undefined));
      lastSave.current = run.then(() => {});
      // The closing flush carries again what a save did not get through
      return run.then((saved) => (saved || queuedIn === generation.current ? !!saved : closingFlush.current));
    },
    [save]
  );

  const debounce = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    if (signature === "{}") return;
    const timer = setTimeout(() => persist(JSON.parse(signature)), AUTOSAVE_DEBOUNCE_MS);
    debounce.current = timer;
    return () => clearTimeout(timer);
  }, [signature, persist]);

  /** For a write that is judged by what the server holds: false when an edit made here did not get there */
  const saveNow = useCallback(async (): Promise<boolean> => {
    clearTimeout(debounce.current);
    const askedIn = generation.current;
    await afterAtMost(lastSave.current);
    if (askedIn !== generation.current) return closingFlush.current;
    return persist(editsBetween(serverValues.current, localValues.current, unanswered.current));
  }, [persist]);

  // Closing within the debounce window used to drop the edit on the floor: the
  // cleanup above also runs on unmount. Now the pending edit goes out on the way.
  const pendingRef = useRef("{}");
  pendingRef.current = signature;
  useEffect(() => {
    const taskId = task._id;
    return () => {
      const pending = pendingRef.current;
      if (pending === "{}") return;
      generation.current++;
      const url = `/api/projects/${projectId}/tasks/${taskId}`;
      const body = () => bodyLeaving(JSON.parse(pending));
      // Waiting behind a save is waiting on the document, which may be closed before the wait ends
      let sent = false;
      const sendOnUnload = () => {
        sent = true;
        keepaliveFlush(url, body());
      };
      window.addEventListener("pagehide", sendOnUnload, { once: true });
      closingFlush.current = afterAtMost(lastSave.current)
        .then(() => {
          window.removeEventListener("pagehide", sendOnUnload);
          const edited = body();
          if (!sent && !isEmpty(edited)) return api.put(url, edited);
        })
        .then(() => {
          emitBoardRefresh(projectId);
          return true;
        })
        .catch(() => false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task._id, projectId]);

  // And a document load is not an unmount, so the cleanup above never runs for it: closing the
  // tab, following a task key out of a description, or leaving the page for another task
  // (BP-521). `keepalive` is what lets the write outlive the document it started in.
  useEffect(() => {
    const taskId = task._id;
    const flush = (event: PageTransitionEvent) => {
      const pending = pendingRef.current;
      if (pending === "{}") return;
      // A page kept in the back-forward cache comes back, and its queued saves are still the way out
      if (!event.persisted) generation.current++;
      keepaliveFlush(`/api/projects/${projectId}/tasks/${taskId}`, bodyLeaving(JSON.parse(pending)));
    };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, [task._id, projectId]);

  const set = useCallback(<K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
  }, []);

  const retry = useCallback(() => persist(editedFields()), [persist, editedFields]);

  return { draft, set, autoSaveState, autoSaveError, retry, saveNow, savedCount };
}
