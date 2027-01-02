"use client";

import { useEffect, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { StopControl } from "@/components/tasks/StopControl";
import type { ApiTaskExecution } from "@/types";

interface RunStopProps {
  projectId: string;
  taskId: string;
  /** Gone once the run has ended, which the person who asked to stop it is still told. */
  execution?: ApiTaskExecution;
  onReload: () => void | Promise<void>;
  /** The server answered a stop, either way, so what the panel says next is meant for this person. */
  onAnswered: () => void;
}

const SOON_POLL_MS = 5_000;
const SOON_FOR_MS = 2 * 60_000;
const LATER_POLL_MS = 60_000;

const shownState = (execution?: ApiTaskExecution) =>
  JSON.stringify([execution?.startedAt, execution?.stopAskedAt, execution?.stop?.machineSilent, execution?.stop?.leaseOver]);

function consequences(machine: string, leaseOver: boolean, silent: boolean): string {
  if (leaseOver) return "The task moves to review now. Unpushed work may be lost.";
  if (silent) return `The run ends when ${machine} is back. Unpushed work may be lost.`;
  return "Uncommitted work is lost. The task moves to review.";
}

export function RunStop({ projectId, taskId, execution, onReload, onAnswered }: RunStopProps) {
  const api = useApi();
  const status = useRef<HTMLParagraphElement>(null);
  const [answer, setAnswer] = useState<{ stopped: boolean } | null>(null);
  const [sentFor, setSentFor] = useState<string | null>(null);
  const { stop, startedAt, workerName } = execution ?? {};
  const asked = !!stop?.askedBy;
  // The stop went through and the page has not been read again since
  const unread = !!execution && !asked && sentFor !== null && sentFor === startedAt;
  const shown = shownState(execution);

  useEffect(() => {
    if (!asked && !unread) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const since = Date.now();
    const look = async () => {
      const task: { execution?: ApiTaskExecution } | null = await api
        .get(`/api/projects/${projectId}/tasks/${taskId}`)
        .catch(() => null);
      if (!live) return;
      if (task && shownState(task.execution) !== shown) void onReload();
      next();
    };
    const next = () => {
      timer = setTimeout(look, Date.now() - since < SOON_FOR_MS ? SOON_POLL_MS : LATER_POLL_MS);
    };
    next();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [asked, unread, shown, api, projectId, taskId, onReload]);

  // The button that had the focus is gone by now, unless the run goes on after a refusal
  useEffect(() => {
    if (!answer || !status.current?.textContent) return;
    if (answer.stopped || document.activeElement === document.body) status.current.focus();
  }, [answer]);

  async function readAgain(stopped: boolean) {
    onAnswered();
    await onReload();
    setAnswer({ stopped });
  }

  const machine = workerName || "the machine";
  const stopper = asked ? stop.askedBy : unread ? "you" : null;

  return (
    <div className="flex flex-col gap-2">
      <p ref={status} role="status" tabIndex={-1} className={stopper || !execution ? "focus-ring rounded-tag text-body text-text-muted" : "sr-only"}>
        {!execution && "The run has ended."}
        {stopper && `Stopped by ${stopper}. ${stop?.machineSilent ? `${workerName || "The machine"} is offline.` : `Waiting for ${machine}.`}`}
      </p>
      {stop?.allowed && !unread && (!asked || stop.leaseOver) && (
        <StopControl
          label="Stop This Run"
          title="Stop This Run?"
          message={consequences(machine, stop.leaseOver, stop.machineSilent)}
          unavailable={stop.unavailable}
          onStop={async () => {
            await api.post(`/api/projects/${projectId}/tasks/${taskId}/stop`, { startedAt });
            setSentFor(startedAt ?? null);
            await readAgain(true);
          }}
          onRefusalSeen={() => void readAgain(false)}
        />
      )}
    </div>
  );
}
