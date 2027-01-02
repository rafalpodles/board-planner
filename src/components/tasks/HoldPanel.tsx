"use client";

import { useEffect, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { SectionLabel } from "@/components/tasks/detail/atoms";
import { StopControl } from "@/components/tasks/StopControl";
import { formatMoment } from "@/lib/connection-health";
import { runLook } from "@/lib/run-state";
import type { ApiTaskHold } from "@/types";

interface HoldPanelProps {
  projectId: string;
  taskId: string;
  taskKey: string;
  /** Gone once the hold has ended, which the person who tried to take it back is still told. */
  hold?: ApiTaskHold;
  canTakeBack: boolean;
  onTakenBack: () => void | Promise<void>;
  onReload: () => void | Promise<void>;
}

export const nameOf = (user: { username: string; fullName: string } | null) => user?.fullName || user?.username || "Somebody";

function consequences(hold: ApiTaskHold): string {
  const goes = hold.back
    ? ` The task goes to ${hold.back.column} and ${hold.back.assignee ? `is assigned to ${nameOf(hold.back.assignee)}` : "nobody is assigned to it"}.`
    : "";
  return `${nameOf(hold.user)}'s session through ${hold.client} stops holding this task.${goes} What the agent has already written stays on its machine. The agent is not told until it next tries to move or take the task, so it may work on for a while. That attempt is refused.`;
}

/** The server writes for agents too, who compare the exact time: a person reads the page's own format */
function inPageWords(err: unknown, taskKey: string): unknown {
  const other = (err as { body?: { holdConflict?: ApiTaskHold } } | null)?.body?.holdConflict;
  if (!other) return err;
  const message = `${taskKey} was not taken back: the hold on it is no longer the one this page showed. ${nameOf(other.user)} has held it through ${other.client} since ${formatMoment(new Date(other.since))}.`;
  return Object.assign(new Error(message), { status: 409 });
}

export function HoldPanel({ projectId, taskId, taskKey, hold, canTakeBack, onTakenBack, onReload }: HoldPanelProps) {
  const api = useApi();
  const line = useRef<HTMLParagraphElement>(null);
  const [outcome, setOutcome] = useState<{ text: string; takenBack?: string } | null>(null);
  const notRefreshed = !!hold && outcome?.takenBack === hold.since;
  const ended = !!outcome && (!hold || notRefreshed);

  // Told of this hold only: when it ends later on its own, nobody here asked and the focus stays where it is
  if (outcome && !ended) setOutcome(null);

  // The button that had the focus is gone by now
  useEffect(() => {
    if (ended) line.current?.focus();
  }, [ended]);

  if (!hold && !outcome) return null;

  return (
    <section className="flex flex-col gap-2.5">
      <SectionLabel>Agent Session</SectionLabel>
      <p ref={line} role="status" tabIndex={-1} className={ended ? "focus-ring rounded-sm text-sm text-text-muted" : "sr-only"}>
        {ended && outcome.text}
        {notRefreshed && " The page could not be refreshed, so it still shows the task as it was. Reload it."}
      </p>
      {hold && !notRefreshed && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span
            aria-hidden
            data-testid={hold.quiet ? "hold-quiet" : "hold-live"}
            className={`inline-block h-2 w-2 rounded-full ${runLook(hold.quiet ? "quiet" : "live").dot}`}
          />
          <span className="font-medium">{nameOf(hold.user)}</span>
          <span className="text-text-muted">· {hold.client}</span>
          {hold.session && <span className="text-text-muted">· session <span className="font-mono">{hold.session}</span></span>}
          <span className="text-text-muted">· since {formatMoment(new Date(hold.since))}</span>
          <span className={hold.quiet ? "text-warning" : "text-text-muted"}>
            · {hold.quiet ? "quiet, last heard from" : "last heard from"} {formatMoment(new Date(hold.renewedAt))}
          </span>
        </div>
      )}
      {hold?.over && !notRefreshed && <p className="text-sm text-text-muted">It has been silent for over two hours, so another session may take the task.</p>}
      {hold && canTakeBack && !notRefreshed && (
        <StopControl
          label="Take It Back"
          title={`Take ${taskKey} Back?`}
          message={consequences(hold)}
          busyLabel="Taking it back…"
          onStop={async () => {
            try {
              await api.del(`/api/projects/${projectId}/tasks/${taskId}/hold`, { since: hold.since });
            } catch (err) {
              throw inPageWords(err, taskKey);
            }
            await onTakenBack();
            setOutcome({ text: `You took this task back from ${nameOf(hold.user)}'s session.`, takenBack: hold.since });
          }}
          onRefusalSeen={async () => {
            await onReload();
            setOutcome({ text: "No agent session holds this task any more." });
          }}
        />
      )}
    </section>
  );
}
