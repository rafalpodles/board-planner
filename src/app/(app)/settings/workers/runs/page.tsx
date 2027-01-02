"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { useToast } from "@/components/ui/Toast";
import { timeAgo } from "@/lib/time";
import { COST_PLUS_NOTE, costLabel, endedBadly, endState, repairsLabel, skillsLabel } from "@/lib/run-outcome";
import { ApiFleetRun } from "@/types";
import { Loading } from "@/components/ui/Spinner";
import { SettingsHeading } from "@/components/settings/SettingsHeading";
import { EmptyState, SettingsCard } from "@/components/settings/SettingsCard";

// A run's detail is the only durable account of why it ended the way it did — the gate's reason,
// the pull request it opened, the sentence the agent gave for handing the task back. The fleet page
// shows the phase of a run in flight and nothing at all once it is over; this is the other half.
export default function FleetRunsPage() {
  const api = useApi();
  const router = useRouter();
  const { isAdmin, isLoading: authLoading } = useAuth();
  const { toast } = useToast();

  const [runs, setRuns] = useState<ApiFleetRun[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      setRuns(await api.get("/api/admin/runs"));
    } catch {
      toast("Failed to load the run history", "error");
      setFailed(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (authLoading) return;
    if (!isAdmin) {
      router.replace("/projects");
      return;
    }
    load();
  }, [isAdmin, authLoading, router, load]);

  if (authLoading || (runs === null && !failed)) {
    return <Loading label="Loading run history" />;
  }
  if (!isAdmin) return null;

  return (
    <>
      <SettingsHeading
        title="Run History"
        description="Every run that has finished in this organisation, newest first, with what it said on the way out. A project's own recent runs are on that project, under Workers."
        back={{ href: "/settings/workers", label: "Back to the Fleet" }}
      />

      <SettingsCard title="Finished Runs">
        {failed || runs === null ? (
          // Not the empty state: "nothing has finished yet" is a claim about every run on this
          // instance, and a read that never answered supports none
          <LoadFailed
            testId="fleet-runs-error"
            message="Failed to load the run history."
            onRetry={load}
          />
        ) : runs.length === 0 ? (
          <EmptyState>Nothing has finished yet.</EmptyState>
        ) : (
          <div data-testid="fleet-runs" className="@container -m-4 overflow-x-auto rounded-b-xl">
            <table className="w-full text-sm">
              <thead className="hidden @min-[34rem]:table-header-group">
                <tr className="border-b border-border bg-bg-input text-xs text-text-muted">
                  <th className="px-4 py-2 text-left font-medium">Ended</th>
                  <th className="px-2 py-2 text-left font-medium">Task</th>
                  <th className="px-2 py-2 text-left font-medium">Agent and Machine</th>
                  <th className="w-px whitespace-nowrap px-2 py-2 text-right font-medium">Took</th>
                  <th className="w-px whitespace-nowrap px-4 py-2 text-right font-medium">Cost</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((run) => [
                  <tr
                    key={run._id}
                    data-testid="fleet-run"
                    className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 px-4 pb-1.5 pt-3 @min-[34rem]:table-row @min-[34rem]:p-0"
                  >
                    <td
                      className={`w-full ${CELL} @min-[34rem]:w-auto @min-[34rem]:pl-4`}
                    >
                      <span
                        className={`font-medium [overflow-wrap:anywhere] ${endedBadly(run) ? "text-danger" : "text-success"}`}
                      >
                        {endState(run)}
                      </span>
                      <span
                        className="ml-2 whitespace-nowrap text-xs text-text-muted @min-[34rem]:ml-0 @min-[34rem]:block"
                        title={new Date(run.finishedAt).toLocaleString()}
                      >
                        {timeAgo(run.finishedAt)}
                      </span>
                      {repairsLabel(run) && (
                        <span data-testid="run-repairs" className="block text-xs text-text-muted">
                          {repairsLabel(run)}
                        </span>
                      )}
                    </td>
                    <td className={`w-full ${CELL} @min-[34rem]:w-auto`}>
                      <NamedValue label="Task">
                        <span className="font-mono text-xs">{run.taskKey}</span>
                      </NamedValue>
                      <NamedValue label="Project" second>
                        {run.projectDeleted ? (
                          <span className="italic">Deleted project</span>
                        ) : (
                          run.projectName || run.projectKey
                        )}
                      </NamedValue>
                    </td>
                    {/* A run written before the machine reported itself, or by hand through the
                        API, has no worker — and a blank is the honest answer for it */}
                    <td className={`w-full ${CELL} @min-[34rem]:w-auto`}>
                      <NamedValue label="Agent">{run.agentName}</NamedValue>
                      <NamedValue label="Machine" second>
                        {run.workerName}
                      </NamedValue>
                    </td>
                    <td className={`${CELL} whitespace-nowrap text-text-muted @min-[34rem]:text-right`}>
                      <NarrowLabel>Took</NarrowLabel>
                      {run.minutes} min
                    </td>
                    <td className={`${CELL} whitespace-nowrap text-text-muted @min-[34rem]:pr-4 @min-[34rem]:text-right`}>
                      <NarrowLabel>Cost</NarrowLabel>
                      {costLabel(run)}
                    </td>
                  </tr>,
                  <tr
                    key={`${run._id}-detail`}
                    className="flex border-b border-border px-4 pb-3 last:border-b-0 @min-[34rem]:table-row @min-[34rem]:p-0"
                  >
                    <td colSpan={5} className="w-full min-w-0 @min-[34rem]:table-cell @min-[34rem]:px-4 @min-[34rem]:pb-3 @min-[34rem]:pt-0">
                      {run.detail ? (
                        <p
                          data-testid="run-detail"
                          className="max-h-40 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded border border-border bg-bg-input px-2 py-1.5 text-xs text-text-muted"
                        >
                          {run.detail}
                        </p>
                      ) : (
                        <p data-testid="run-detail-empty" className="text-xs text-text-muted">
                          {/* A refusal puts its reason in the gate's name, so the empty detail on
                              one is expected rather than missing */}
                          {run.refusedBy
                            ? `The ${run.refusedBy} gate refused it and said nothing further.`
                            : "Nothing was recorded about how this run ended."}
                        </p>
                      )}
                      {skillsLabel(run) && <p className="mt-1.5 text-xs text-text-muted wrap-anywhere">{skillsLabel(run)}</p>}
                    </td>
                  </tr>,
                ])}
              </tbody>
            </table>
            {runs.some((run) => run.costUsd !== null && run.costComplete === false) && (
              <p className="px-4 py-3 text-xs text-text-muted">{COST_PLUS_NOTE}</p>
            )}
          </div>
        )}
      </SettingsCard>
    </>
  );
}

const CELL = "@min-[34rem]:table-cell @min-[34rem]:px-2 @min-[34rem]:pb-1.5 @min-[34rem]:pt-3 @min-[34rem]:align-top";

function NarrowLabel({ children }: { children: React.ReactNode }) {
  return <span className="mr-1.5 text-xs text-text-muted @min-[34rem]:hidden">{children}</span>;
}

/** One of two values that share a column: the header cannot name them apart, so a reader still hears the label */
function NamedValue({ label, second = false, children }: { label: string; second?: boolean; children: React.ReactNode }) {
  return (
    <div className={`flex items-baseline @min-[34rem]:block ${second ? "@min-[34rem]:text-xs @min-[34rem]:text-text-muted" : ""}`}>
      <span className="w-16 shrink-0 text-xs leading-5 text-text-muted @min-[34rem]:sr-only">{label}</span>
      <span className="min-w-0 [overflow-wrap:anywhere] @min-[34rem]:[overflow-wrap:break-word]">{children || "-"}</span>
    </div>
  );
}
