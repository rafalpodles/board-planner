"use client";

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
  hold?: ApiTaskHold;
  canTakeBack: boolean;
  onTakenBack: () => void | Promise<void>;
  onReload: () => void | Promise<void>;
}

export function HoldPanel({ projectId, taskId, taskKey, hold, canTakeBack, onTakenBack, onReload }: HoldPanelProps) {
  const api = useApi();
  if (!hold) return null;
  const person = hold.user?.fullName || hold.user?.username || "Somebody";
  const over = Date.parse(hold.expiresAt) < Date.now();

  return (
    <section className="flex flex-col gap-2.5">
      <SectionLabel>Agent Session</SectionLabel>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span
          aria-hidden
          data-testid={hold.quiet ? "hold-quiet" : "hold-live"}
          className={`inline-block h-2 w-2 rounded-full ${runLook(hold.quiet ? "quiet" : "live").dot}`}
        />
        <span className="font-medium">{person}</span>
        <span className="text-text-muted">· {hold.client}</span>
        {hold.session && <span className="text-text-muted">· session <span className="font-mono">{hold.session}</span></span>}
        <span className="text-text-muted">· since {formatMoment(new Date(hold.since))}</span>
        <span className={hold.quiet ? "text-warning" : "text-text-muted"}>
          · {hold.quiet ? "quiet, last heard from" : "last heard from"} {formatMoment(new Date(hold.renewedAt))}
        </span>
      </div>
      {over && <p className="text-sm text-text-muted">It has been silent for over two hours, so another session may take the task.</p>}
      {canTakeBack && (
        <StopControl
          label="Take It Back"
          title={`Take ${taskKey} Back?`}
          message={`${person}'s session in ${hold.client} stops holding this task, which goes back to the column and the person it had before. The agent is not told until it next tries to move or take the task, so it may work on for a while. That attempt is refused.`}
          busyLabel="Taking it back…"
          onStop={async () => {
            await api.del(`/api/projects/${projectId}/tasks/${taskId}/hold`);
            await onTakenBack();
          }}
          onRefusalSeen={() => void onReload()}
        />
      )}
    </section>
  );
}
