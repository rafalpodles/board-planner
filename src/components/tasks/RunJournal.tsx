"use client";

import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { useApi } from "@/hooks/use-api";
import { usePollWhileVisible } from "@/hooks/use-poll-while-visible";
import { BOARD_POLL_MS } from "@/lib/board-poll";
import type { ApiRunJournal, ApiRunJournalEntry, RunJournalState } from "@/types";

interface RunJournalProps {
  projectId: string;
  taskId: string;
  /** When the run the page shows began; null while it shows none. */
  runningSince: string | null;
  /** A machine may take the task at any moment, or a run has only just ended, and the page is to learn of it. */
  awaitsRun: boolean;
  lastRunJournal?: string;
  onReload: () => void | Promise<void>;
}

const SAID: Record<Exclude<RunJournalState, "read" | "written">, string> = {
  started: "started",
  done: "finished",
  passed: "passed",
  failed: "failed",
  stopped: "stopped",
  asked: "waits for a person",
  "timed-out": "timed out",
  unfinished: "could not finish",
};

const clock = (at: string) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function whatHappened({ kind, state, name, repair, path, outside }: ApiRunJournalEntry): ReactNode {
  if (kind === "limit") return "Journal full. Files and commands are no longer listed.";
  if (kind === "command") {
    return name ? <>Started <bdi className="font-mono">{name}</bdi></> : "Started a command";
  }
  if (kind === "file") {
    const did = state === "written" ? "Wrote" : "Read";
    if (path) return <>{did} <bdi className="break-all font-mono">{path}</bdi></>;
    return outside ? `${did} a file outside the repository` : `${did} a file`;
  }
  const said = SAID[state as keyof typeof SAID];
  if (kind === "check") return name ? `${name}: ${said}` : `A check ${said}`;
  return `${name || "A step"}${repair ? " repair" : ""} ${said}`;
}

function Entry({ entry }: { entry: ApiRunJournalEntry }) {
  return (
    <>
      <time dateTime={entry.at} className="shrink-0 tabular-nums text-text-muted">{clock(entry.at)}</time>
      <span className={`min-w-0 ${entry.state === "failed" ? "text-danger" : ""}`}>
        {whatHappened(entry)}
        {entry.repository && <span className="text-text-muted"> · {entry.repository}</span>}
      </span>
    </>
  );
}

/** What a run does as it goes, and what the last one did: the newest line, and all of them one click away. */
export function RunJournal({ projectId, taskId, runningSince, awaitsRun, lastRunJournal, onReload }: RunJournalProps) {
  const api = useApi();
  const listId = useId();
  const held = useRef<{ of: string | null; entries: ApiRunJournalEntry[]; whole: boolean }>({ of: null, entries: [], whole: false });
  const reads = useRef({ begun: 0, taken: 0 });
  const arrived = useRef<string | null>(null);
  const [shown, setShown] = useState(held.current);
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);

  const look = useCallback(async () => {
    const read = (query: string): Promise<ApiRunJournal> => api.get(`/api/projects/${projectId}/tasks/${taskId}/journal?${query}`);
    const has = held.current;
    const turn = (reads.current.begun += 1);
    const after = has.whole ? (has.entries.at(-1)?.seq ?? 0) : 0;
    try {
      let answer = await read(open ? `after=${after}` : "latest=1");
      const another = answer.startedAt !== has.of;
      if (open && another && after > 0) answer = await read("after=0");
      // Two reads may be under way, and the one that began first knows less
      if (turn < reads.current.taken) return;
      reads.current.taken = turn;
      setFailed(false);
      const before = open && !another && has.whole ? has.entries : [];
      if (another || answer.entries.length > 0) {
        held.current = { of: answer.startedAt, entries: [...before, ...answer.entries], whole: open };
        setShown(held.current);
      }
      const late = !answer.runningSince && answer.startedAt !== (lastRunJournal ?? null) && answer.startedAt !== arrived.current;
      if (late) arrived.current = answer.startedAt;
      if (late || answer.runningSince !== runningSince) await onReload();
    } catch {
      if (open) setFailed(true);
    }
  }, [api, projectId, taskId, open, runningSince, lastRunJournal, onReload]);

  const follows = runningSince !== null || awaitsRun;
  usePollWhileVisible(look, BOARD_POLL_MS, follows);
  useEffect(() => {
    if (open && !follows) void look();
  }, [open, follows, look]);

  const current = runningSince ?? lastRunJournal ?? null;
  const entries = current !== null && shown.of === current ? shown.entries : [];
  const latest = entries.at(-1);
  if (current === null || (runningSince !== null && !latest)) return null;

  return (
    <div className="flex flex-col gap-2 text-body" data-testid="run-journal">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Button variant="secondary" size="sm" aria-expanded={open} aria-controls={open ? listId : undefined} onClick={() => setOpen(!open)}>
          {open ? "Hide Journal" : "Show Journal"}
        </Button>
        {runningSince !== null && latest && !open && (
          <p className="flex min-w-0 flex-1 basis-60 gap-2" data-testid="run-journal-latest">
            <Entry entry={latest} />
          </p>
        )}
      </div>
      {open && failed && <p role="alert" className="text-danger">The journal could not be loaded.</p>}
      {open && shown.whole && entries.length > 0 && (
        <ol
          id={listId}
          tabIndex={0}
          aria-label="Run Journal, newest first"
          className="focus-ring-inset flex max-h-80 flex-col gap-1.5 overflow-y-auto rounded-container border border-border bg-bg-card p-3"
        >
          {entries.toReversed().map((entry) => (
            <li key={entry.seq} className="flex gap-3"><Entry entry={entry} /></li>
          ))}
        </ol>
      )}
    </div>
  );
}
