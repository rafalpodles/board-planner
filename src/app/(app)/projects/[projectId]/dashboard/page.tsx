"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { useApi } from "@/hooks/use-api";
import { boardRefusal } from "@/lib/board-load-failure";
import { ApiProject, ROLE_LABELS, STATUS_LABELS, TaskStatus } from "@/types";
import { columnIdsWithRole, effectiveColumns } from "@/lib/columns";
import { Button } from "@/components/ui/Button";
import { statusAccent } from "@/components/ui/Badge";
import { categoryAccent } from "@/lib/category-colors";
import { PageHeader } from "@/components/shell/PageHeader";
import { PageContent } from "@/components/shell/PageContent";
import { NotFoundExperience } from "@/components/not-found/NotFoundExperience";
import { Loading } from "@/components/ui/Spinner";

interface Stats {
  total: number;
  done: number;
  statusBreakdown: Record<string, number>;
  categoryBreakdown: Record<string, number>;
  assigneeBreakdown: Record<string, number>;
  difficultyBreakdown: Record<string, number>;
  velocity: { week: string; count: number }[];
  createdOverTime: { week: string; created: number; completed: number }[];
}

function EmptyChart({ message }: { message: string }) {
  return (
    <div className="flex h-32 items-center justify-center rounded border border-dashed border-border px-4">
      <p className="text-center text-xs text-text-muted">{message}</p>
    </div>
  );
}

function DonutChart({
  data,
  colors,
  labels,
  emptyMessage,
}: {
  data: Record<string, number>;
  colors: Record<string, string>;
  labels?: Record<string, string>;
  emptyMessage: string;
}) {
  const entries = Object.entries(data).filter(([, v]) => v > 0);
  const total = entries.reduce((s, [, v]) => s + v, 0);
  if (total === 0) return <EmptyChart message={emptyMessage} />;

  const size = 120;
  const strokeWidth = 24;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;

  let offset = 0;
  const segments = entries.map(([key, value]) => {
    const pct = value / total;
    const dashArray = `${pct * circumference} ${circumference}`;
    const rotation = offset * 360;
    offset += pct;
    return {
      key,
      label: labels?.[key] ?? STATUS_LABELS[key as TaskStatus] ?? key,
      value,
      pct,
      dashArray,
      rotation,
      color: colors[key] || "var(--color-text-muted)",
    };
  });

  return (
    <div className="flex items-center gap-4">
      <svg width={size} height={size} className="flex-shrink-0">
        {segments.map((seg) => (
          <circle
            key={seg.key}
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke={seg.color}
            strokeWidth={strokeWidth}
            strokeDasharray={seg.dashArray}
            strokeDashoffset={0}
            transform={`rotate(${seg.rotation - 90} ${size / 2} ${size / 2})`}
          />
        ))}
        <text x={size / 2} y={size / 2} textAnchor="middle" dy="0.35em" className="fill-text text-lg font-bold">
          {total}
        </text>
      </svg>
      <div className="space-y-1">
        {segments.map((seg) => (
          <div key={seg.key} className="flex items-center gap-2 text-xs">
            <span className="w-3 h-3 rounded-sm flex-shrink-0" style={{ backgroundColor: seg.color }} />
            <span className="text-text-muted">{seg.label}</span>
            <span className="font-medium">{seg.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

const BAR_TRACK_PX = 112;
const MIN_VISIBLE_BAR_PX = 4;

const AXIS_LABEL =
  "flex w-0 flex-1 justify-center whitespace-nowrap text-caption text-text-muted " +
  "@max-xs:not-first:not-last:invisible @max-xs:first:justify-start @max-xs:last:justify-end";

function BarChart({
  data,
  label,
  emptyMessage,
}: {
  data: { label: string; value: number }[];
  label: string;
  emptyMessage: string;
}) {
  if (!data.some((d) => d.value > 0)) return <EmptyChart message={emptyMessage} />;

  const max = Math.max(...data.map((d) => d.value), 1);
  // px, not %: each column sizes to its content, and a percentage height against
  // an auto-height parent resolves to zero — every bar then collapsed to its minimum
  const barHeight = (value: number) =>
    value > 0 ? Math.max(Math.round((value / max) * BAR_TRACK_PX), MIN_VISIBLE_BAR_PX) : 0;

  return (
    <div>
      <div className="flex items-end gap-1">
        {data.map((d, i) => (
          <div key={i} className="flex-1 flex flex-col items-center gap-1">
            <span className="text-caption text-text-muted">{d.value || ""}</span>
            <div
              className="w-full bg-primary rounded-t transition-all"
              style={{ height: barHeight(d.value) }}
            />
          </div>
        ))}
      </div>
      <div className="@container mt-1 flex gap-1">
        {data.map((d, i) => (
          <span key={i} className={AXIS_LABEL}>
            {d.label}
          </span>
        ))}
      </div>
      <p className="text-xs text-text-muted text-center mt-2">{label}</p>
    </div>
  );
}

function HorizontalBars({
  data,
  colors,
  emptyMessage,
}: {
  data: Record<string, number>;
  colors?: Record<string, string>;
  emptyMessage: string;
}) {
  const entries = Object.entries(data).sort((a, b) => b[1] - a[1]);
  const max = Math.max(...entries.map(([, v]) => v), 1);

  if (entries.length === 0) return <EmptyChart message={emptyMessage} />;

  return (
    <div className="space-y-2">
      {entries.map(([key, value]) => (
        <div key={key} className="flex items-center gap-2">
          <span className="text-xs text-text-muted w-24 truncate text-right">{key}</span>
          <div className="flex-1 h-5 bg-bg-input rounded overflow-hidden">
            <div
              className="h-full rounded transition-all"
              style={{
                width: `${(value / max) * 100}%`,
                backgroundColor: colors?.[key] || "var(--color-primary)",
              }}
            />
          </div>
          <span className="text-xs font-medium w-6 text-right">{value}</span>
        </div>
      ))}
    </div>
  );
}

function CreatedVsCompletedChart({ data }: { data: Stats["createdOverTime"] }) {
  if (!data.some((d) => d.created > 0 || d.completed > 0)) {
    return (
      <EmptyChart message="Nothing created or completed in the last 8 weeks. New and finished tasks show up here." />
    );
  }

  const max = Math.max(...data.map((d) => Math.max(d.created, d.completed)), 1);

  return (
    <div className="space-y-1">
      <div className="flex items-end gap-1 h-32">
        {data.map((d, i) => (
          <div key={i} className="flex-1 flex gap-px items-end h-full">
            <div
              className="flex-1 bg-primary/60 rounded-t"
              style={{ height: `${(d.created / max) * 100}%`, minHeight: d.created > 0 ? 4 : 0 }}
            />
            <div
              className="flex-1 bg-status-done rounded-t"
              style={{ height: `${(d.completed / max) * 100}%`, minHeight: d.completed > 0 ? 4 : 0 }}
            />
          </div>
        ))}
      </div>
      <div className="@container flex gap-1">
        {data.map((d, i) => (
          <span key={i} className={AXIS_LABEL}>
            {d.week}
          </span>
        ))}
      </div>
      <div className="flex gap-4 justify-center mt-2">
        <span className="flex items-center gap-1 text-xs text-text-muted">
          <span className="w-3 h-3 rounded-sm bg-primary/60" /> Created
        </span>
        <span className="flex items-center gap-1 text-xs text-text-muted">
          <span className="w-3 h-3 rounded-sm bg-status-done" /> Completed
        </span>
      </div>
    </div>
  );
}

function whyItFailed(reason: unknown): string {
  const message = (reason as { message?: string } | null)?.message;
  return message ? `The dashboard could not be loaded: ${message}` : "The dashboard could not be loaded.";
}

export default function DashboardPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const api = useApi();

  const [stats, setStats] = useState<Stats | null>(null);
  const [project, setProject] = useState<ApiProject | null>(null);
  const projectName = project?.name ?? "";
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState("");
  const [refused, setRefused] = useState(false);
  const [settingsFailed, setSettingsFailed] = useState(false);

  /**
   * Which load is the current one. Retry is a button, so two can be in flight at once and
   * `use-api` takes no AbortSignal — without this, pressing it while the server is still broken
   * and again after it recovers lets the slow rejection land last and put the banner back over
   * charts that had already rendered.
   */
  const generation = useRef(0);

  const load = useCallback(() => {
    const mine = (generation.current += 1);
    setLoading(true);
    /**
     * Settled rather than all. `Promise.all` rejects on the first failure, so a perfectly good
     * `/stats` was thrown away because the *project* request failed — and the project is only the
     * subtitle and the column names. Each answer is now taken on its own (BP-448).
     */
    Promise.allSettled([
      api.get(`/api/projects/${projectId}/stats`),
      api.get(`/api/projects/${projectId}`),
    ])
      .then(([s, p]) => {
        if (mine !== generation.current) return;
        setProject(p.status === "fulfilled" ? p.value : null);
        setSettingsFailed(p.status === "rejected");
        setStats(s.status === "fulfilled" ? s.value : null);
        const refusal = s.status === "rejected" ? boardRefusal(s.reason) : null;
        setRefused(refusal !== null);
        setFailure(s.status === "rejected" ? (refusal ?? whyItFailed(s.reason)) : "");
      })
      .finally(() => {
        if (mine === generation.current) setLoading(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(load, [load]);

  if (loading) {
    return <Loading label="Loading the dashboard" />;
  }

  /**
   * `loading` going false while `stats` stayed null used to leave the old guard holding, so the
   * page showed a toast for three seconds and then span for ever. Nothing said what happened.
   */
  if (!stats) {
    if (refused) return <div data-testid="dashboard-error"><NotFoundExperience /></div>;
    return (
      <>
        <PageHeader title="Dashboard" subtitle={projectName} />
        <PageContent width="wide">
          <div
            data-testid="dashboard-error"
            className="rounded-xl border border-danger/40 bg-danger/10 px-4 py-6 text-center"
          >
            <p className="text-sm">{failure || "The dashboard could not be loaded."}</p>
            {!refused && (
              <Button variant="secondary" className="mt-4" onClick={load}>
                Try Again
              </Button>
            )}
          </div>
        </PageContent>
      </>
    );
  }

  const completionPct = stats.total > 0 ? Math.round((stats.done / stats.total) * 100) : 0;

  // The board's own columns and categories decide what every chart is called and painted, so the
  // dashboard and the board cannot disagree about the same column or category
  const columns = effectiveColumns(project?.columns);
  const columnLabels = Object.fromEntries(columns.map((c) => [c.id, c.label]));
  const columnColorById = new Map(columns.map((c) => [c.id, c.color]));
  const columnColors = Object.fromEntries(
    Object.keys(stats.statusBreakdown).map((id) => [
      id,
      columnColorById.get(id) || statusAccent(id) || "var(--color-text-muted)",
    ]),
  );
  const categoryColors = Object.fromEntries(
    Object.keys(stats.categoryBreakdown).map((name) => [
      name,
      categoryAccent(project?.categories, name),
    ]),
  );
  /**
   * The only figure on the page this component computes rather than reads: `statusBreakdown` is
   * keyed by the board's OWN column ids, so without the board there is no way to know which of
   * them are in flight. The defaults would answer 0 for any board that renamed its active column
   * — a wrong number sitting in a row of right ones, which is worse than no number.
   *
   * Plural: a board may carry more than one column in flight, and task-service already sums them.
   *
   * A board with NO such column cannot express "in progress" at all, so its answer is not 0 but
   * none: 0 would be a statement about the tasks when it is one about the board — the sprint
   * header's own reasoning for a board with no Done column (BP-311, BP-512).
   */
  const activeIds = project ? columnIdsWithRole(project, "active") : null;
  const noActiveColumn = activeIds !== null && activeIds.length === 0;
  const inFlight =
    activeIds && activeIds.length > 0
      ? activeIds.reduce((n, id) => n + (stats.statusBreakdown[id] || 0), 0)
      : null;

  return (
    <>
      <PageHeader title="Dashboard" subtitle={projectName} />
      <PageContent width="wide">

        {noActiveColumn && (
          <div
            data-testid="dashboard-no-active-column"
            className="mb-4 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm"
          >
            This board has no column meaning {ROLE_LABELS.active.label}, so In Progress cannot be
            counted. Give a column that role in Settings → Board.
          </div>
        )}

        {settingsFailed && (
          <div
            data-testid="dashboard-settings-warning"
            className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-warning/40 bg-warning/10 px-4 py-3 text-sm"
          >
            <span>
              The board&apos;s own settings could not be loaded. Columns and categories show default
              names and colours, and In Progress cannot be counted without them.
            </span>
            <Button variant="secondary" size="sm" onClick={load}>
              Try Again
            </Button>
          </div>
        )}

        {/* Summary cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-8">
          <div className="bg-bg-card border border-border rounded-lg p-4">
            <p className="text-sm text-text-muted">Total Tasks</p>
            <p className="text-metric tabular-nums">{stats.total}</p>
          </div>
          <div className="bg-bg-card border border-border rounded-lg p-4">
            <p className="text-sm text-text-muted">Completed</p>
            <p className="text-metric tabular-nums text-status-done">{stats.done}</p>
          </div>
          <div className="bg-bg-card border border-border rounded-lg p-4">
            <p className="text-sm text-text-muted">In Progress</p>
            <p className="text-metric tabular-nums text-status-in-progress">{inFlight ?? "-"}</p>
          </div>
          <div className="bg-bg-card border border-border rounded-lg p-4">
            <p className="text-sm text-text-muted">Completion</p>
            <p className="text-metric tabular-nums">{completionPct}%</p>
          </div>
        </div>

        {/* Charts */}
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6 mb-8">
          <div className="bg-bg-card border border-border rounded-lg p-4">
            <h2 className="font-semibold mb-4">Status Breakdown</h2>
            <DonutChart
              data={stats.statusBreakdown}
              colors={columnColors}
              labels={columnLabels}
              emptyMessage="No tasks on the board yet. Every task counts towards its column here."
            />
          </div>

          <div className="bg-bg-card border border-border rounded-lg p-4">
            <h2 className="font-semibold mb-4">Velocity (Tasks Done/Week)</h2>
            <BarChart
              data={stats.velocity.map((v) => ({ label: v.week, value: v.count }))}
              label="Last 8 Weeks"
              emptyMessage="No tasks completed in the last 8 weeks. Each week a task reaches Done adds a bar."
            />
          </div>

          <div className="bg-bg-card border border-border rounded-lg p-4">
            <h2 className="font-semibold mb-4">By Category</h2>
            <HorizontalBars
              data={stats.categoryBreakdown}
              colors={categoryColors}
              emptyMessage="No tasks yet. Categories appear as soon as the board has tasks."
            />
          </div>

          <div className="bg-bg-card border border-border rounded-lg p-4">
            <h2 className="font-semibold mb-4">By Assignee</h2>
            <HorizontalBars
              data={stats.assigneeBreakdown}
              emptyMessage="Nobody is assigned yet. Assign a task to see the split per person."
            />
          </div>

          <div className="bg-bg-card border border-border rounded-lg p-4">
            <h2 className="font-semibold mb-4">By Difficulty</h2>
            <HorizontalBars
              data={stats.difficultyBreakdown}
              emptyMessage="No tasks yet. The S/M/L/XL split shows up once tasks exist."
            />
          </div>

          <div className="bg-bg-card border border-border rounded-lg p-4">
            <h2 className="font-semibold mb-4">Created vs Completed</h2>
            <CreatedVsCompletedChart data={stats.createdOverTime} />
          </div>
        </div>
      </PageContent>
    </>
  );
}
