"use client";

import { useEffect, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { EmptyState, SettingsCard } from "@/components/settings/SettingsCard";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Pill } from "@/components/ui/Pill";
import { Select } from "@/components/ui/Select";
import {
  DEFAULT_PERFORMANCE_DAYS,
  PERFORMANCE_PERIODS,
  type AgentPerformance,
  type AgentPerformanceReport,
} from "@/lib/agent-performance";
import { AGENT_PERFORMANCE_DOCS_URL } from "@/lib/docs-urls";
import { costLabel, endState } from "@/lib/run-outcome";

type Answer = { days: number; agents: AgentPerformance[] | null };

export function AgentPerformanceCard({ projectId }: { projectId: string }) {
  const api = useApi();
  const [days, setDays] = useState(DEFAULT_PERFORMANCE_DAYS);
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState<Answer | null>(null);

  useEffect(() => {
    let current = true;
    const settle = (agents: AgentPerformance[] | null) => {
      if (current) setAnswer({ days, agents });
    };
    api
      .get(`/api/projects/${projectId}/runs/agents?days=${days}`)
      .then((report: AgentPerformanceReport) => settle(Array.isArray(report?.agents) ? report.agents : null))
      .catch(() => settle(null));
    return () => {
      current = false;
    };
  }, [api, projectId, days, attempt]);

  const shown = answer?.days === days ? answer : null;

  return (
    <SettingsCard title="How Each Agent Is Doing">
      <Select
        label="Period"
        size="sm"
        wrapperClassName="w-full sm:w-44"
        value={String(days)}
        onChange={(e) => setDays(Number(e.target.value))}
        options={PERFORMANCE_PERIODS.map((period) => ({ value: String(period), label: `Last ${period} Days` }))}
      />
      {!shown ? (
        <p className="text-body text-text-muted">Loading…</p>
      ) : shown.agents === null ? (
        <LoadFailed
          variant="row"
          className=""
          testId="agent-performance-error"
          message="The agents' numbers could not be loaded."
          onRetry={() => {
            setAnswer(null);
            setAttempt((n) => n + 1);
          }}
        />
      ) : shown.agents.length === 0 ? (
        <EmptyState>No run finished in this period.</EmptyState>
      ) : (
        <>
          <ul className="divide-y divide-border rounded-control border border-border">
            {shown.agents.map((agent) => (
              <AgentRow key={agent.id} agent={agent} />
            ))}
          </ul>
          <a href={AGENT_PERFORMANCE_DOCS_URL} target="_blank" rel="noreferrer" className="text-body text-primary underline">
            What the Numbers Mean
          </a>
        </>
      )}
    </SettingsCard>
  );
}

function AgentRow({ agent }: { agent: AgentPerformance }) {
  const { asDelivered, changedFirst, unknown } = agent.merged;
  const mergedNotes = [
    asDelivered && `${asDelivered} as delivered`,
    changedFirst && `${changedFirst} changed first`,
    unknown && `${unknown} unknown`,
    agent.unlinked && `${agent.unlinked} not linked`,
  ].filter(Boolean);

  return (
    <li data-testid="agent-performance" className="space-y-3 px-3 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 text-body-strong [overflow-wrap:anywhere]">{agent.name || "Unnamed Agent"}</span>
        {agent.deleted && <Pill>Deleted</Pill>}
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 xl:grid-cols-5">
        <Figure
          label="Delivered"
          value={`${agent.delivered} of ${agent.runs}`}
          notes={agent.mergeRefused ? [`${agent.mergeRefused} stopped at the merge`] : []}
        />
        <Figure label="Merged" value={String(asDelivered + changedFirst + unknown)} notes={mergedNotes} />
        <Figure label="Questions" value={String(agent.questions)} />
        <Figure label="Median Time" value={`${agent.medianMinutes} min`} />
        <Figure label="Cost" value={costLabel(agent)} />
      </dl>
      {agent.undelivered.length > 0 && (
        <div className="text-meta">
          <p className="text-text-muted">Why Runs Did Not Deliver</p>
          <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
            {agent.undelivered.map((ending) => (
              <li key={`${ending.outcome} ${ending.refusedBy}`} className="min-w-0 [overflow-wrap:anywhere]">
                {endState(ending, "project")} <span className="text-text-muted">({ending.count})</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

function Figure({ label, value, notes = [] }: { label: string; value: string; notes?: React.ReactNode[] }) {
  return (
    <div className="min-w-0">
      <dt className="text-meta text-text-muted">{label}</dt>
      <dd className="text-body">
        {value}
        {notes.map((note) => (
          <span key={String(note)} className="block text-meta text-text-muted">
            {note}
          </span>
        ))}
      </dd>
    </div>
  );
}
