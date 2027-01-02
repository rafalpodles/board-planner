"use client";

import { useEffect, useRef, useState } from "react";
import { ApiTaskExecution, ApiTaskProof } from "@/types";
import { ReportedBy } from "@/components/tasks/detail/PullRequestProof";
import { endState, endedBadly } from "@/lib/run-outcome";
import { SectionLabel } from "@/components/tasks/detail/atoms";
import { RunStop } from "@/components/tasks/RunStop";

interface ExecutionPanelProps {
  projectId: string;
  taskId: string;
  execution?: ApiTaskExecution;
  /** The newest finished run, when no pull request below speaks for it */
  lastRun?: ApiTaskProof["lastRunWithoutPullRequest"];
  onReload: () => void | Promise<void>;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// One definition for every view that judges a run: the card, the list row and this panel.
// Re-exported because callers already import them from here.
import { QUIET_MS, ageAt, runLook } from "@/lib/run-state";
export { QUIET_MS, ageAt };

export function durationLabel(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < MINUTE) return `${Math.floor(ms / 1000)}s`;
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  return `${Math.floor(ms / HOUR)}h ${Math.floor((ms % HOUR) / MINUTE)}m`;
}



export function ExecutionPanel({ projectId, taskId, execution, lastRun, onReload }: ExecutionPanelProps) {
  const { phase, phaseAt, startedAt, asOf, workerId, workerName } = execution ?? {};
  const receivedAt = useRef(Date.now());
  const [sinceFetch, setSinceFetch] = useState(0);
  const [answered, setAnswered] = useState<{ taskId: string; startedAt?: string | null } | null>(null);

  useEffect(() => {
    receivedAt.current = Date.now();
    setSinceFetch(0);
  }, [asOf, phase, phaseAt]);

  const held = !!phase || !!workerId;
  useEffect(() => {
    if (held) setAnswered((last) => (last && last.startedAt !== startedAt ? null : last));
  }, [held, startedAt]);

  useEffect(() => {
    if (!phase) return;
    const timer = setInterval(() => setSinceFetch(Date.now() - receivedAt.current), 1000);
    return () => clearInterval(timer);
  }, [phase]);

  // No phase means no run: the field is unset the moment a task leaves the active column, so an
  // absent phase is never a stale one. A worker that has claimed but not yet reported still shows,
  // as "starting", so a held task is never silently invisible.
  // Kept after the run for whoever asked to stop it here, whose focus is on the line that says so
  const askedHere = answered?.taskId === taskId;
  if (!held && !askedHere) {
    if (!lastRun) return null;
    return (
      <section className="flex flex-col gap-2.5" data-testid="last-run">
        <SectionLabel>Execution</SectionLabel>
        <div className="flex flex-col gap-0.5">
          <p className="break-words text-sm">
            <span className="text-text-muted">Last Run</span>{" "}
            <span className={`font-medium ${endedBadly(lastRun) ? "text-danger" : ""}`}>{endState(lastRun, "project")}</span>
          </p>
          <p className="break-words text-xs text-text-muted">
            <ReportedBy {...lastRun} />
          </p>
        </div>
      </section>
    );
  }

  const quietFor = ageAt(phaseAt, asOf, sinceFetch);
  const runningFor = ageAt(startedAt, asOf, sinceFetch);
  const quiet = Number.isFinite(quietFor) && quietFor > QUIET_MS;
  const look = runLook(quiet ? "quiet" : "live");
  const running = durationLabel(runningFor);
  const silent = durationLabel(quietFor);

  return (
    <section className="flex flex-col gap-2.5">
      <SectionLabel>Execution</SectionLabel>
      {held && <div className="flex flex-wrap items-center gap-2 text-sm">
        <span
          className={`inline-block w-2 h-2 rounded-full ${look.dot}`}
          data-testid={quiet ? "run-quiet" : "run-live"}
          aria-hidden="true"
        />
        <span className="font-medium">{phase ?? "starting"}</span>
        {/* Two clocks that mean different things: during the agent stage every tool call refreshes
            phaseAt, so its age is time since the last sign of life, not time spent. Only startedAt
            answers "how long has this been going". */}
        {running && <span className="text-text-muted">· running {running}</span>}
        {silent && (
          <span className={quiet ? "text-warning" : "text-text-muted"}>
            · last sign of life {silent} ago
          </span>
        )}
        {(workerName || workerId) && (
          <span className="text-text-muted">· {workerName || workerId}</span>
        )}
      </div>}
      {(execution?.stop || askedHere) && (
        <RunStop
          projectId={projectId}
          taskId={taskId}
          execution={held ? execution : undefined}
          onReload={onReload}
          onAnswered={() => setAnswered({ taskId, startedAt })}
        />
      )}
    </section>
  );
}
