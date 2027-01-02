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

/** The server writes for agents too, at length: a person reads one short sentence */
function inPageWords(err: unknown): unknown {
  const other = (err as { body?: { holdConflict?: ApiTaskHold } } | null)?.body?.holdConflict;
  if (!other) return err;
  return Object.assign(new Error(`${nameOf(other.user)} holds this task now.`), { status: 409 });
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
      <p ref={line} role="status" tabIndex={-1} className={ended ? "focus-ring rounded-tag text-body text-text-muted" : "sr-only"}>
        {ended && outcome.text}
        {notRefreshed && " Reload the page."}
      </p>
      {hold && !notRefreshed && (
        <div className="flex flex-wrap items-center gap-2 text-body">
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
      {hold?.over && !notRefreshed && <p className="text-body text-text-muted">Another session may take this task.</p>}
      {hold && canTakeBack && !notRefreshed && (
        <StopControl
          label="Take It Back"
          title={`Take ${taskKey} Back?`}
          message={`The agent loses this task${hold.expiresAt === null ? " and its open question" : ""}. Its work stays on its machine.`}
          busyLabel="Taking it back…"
          onStop={async () => {
            try {
              await api.del(`/api/projects/${projectId}/tasks/${taskId}/hold`, { since: hold.since });
            } catch (err) {
              throw inPageWords(err);
            }
            await onTakenBack();
            setOutcome({ text: "Task taken back.", takenBack: hold.since });
          }}
          onRefusalSeen={async () => {
            await onReload();
            setOutcome({ text: "Nobody holds this task any more." });
          }}
        />
      )}
    </section>
  );
}
