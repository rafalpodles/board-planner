"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useApi } from "@/hooks/use-api";
import { useToast } from "@/components/ui/Toast";
import { Badge } from "@/components/ui/Badge";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { ApiReviewQueue, PRIORITY_LABELS, DEFAULT_PROJECT_ICON, ColumnRole, Priority, TaskStatus } from "@/types";
import { ROLE_ORDER } from "@/lib/columns";
import { projectPath, taskPath } from "@/lib/urls";
import { PageHeader } from "@/components/shell/PageHeader";
import { PageContent } from "@/components/shell/PageContent";
import { ListRow, ListRows } from "@/components/ui/ListRow";
import { Checkbox } from "@/components/ui/Checkbox";
import { EmptyState } from "@/components/settings/SettingsCard";
import { Loading } from "@/components/ui/Spinner";
import { ReviewQueue } from "@/components/my-tasks/ReviewQueue";
import { useAuth } from "@/hooks/use-auth";

interface MyTask {
  _id: string;
  taskNumber: number;
  title: string;
  status: TaskStatus;
  priority: Priority;
  category: string;
  updatedAt: string;
  project: { _id: string; name: string; key: string; icon?: string };
  // Resolved by the server from each task's own project, because this list spans boards that agree
  // on roles and on nothing else. Null when the task sits in a column that no longer exists.
  statusRole: ColumnRole | null;
  statusLabel: string;
  statusColor: string | null;
}

/**
 * What the endpoint actually answers. A task whose board has been deleted arrives with no project
 * at all, and such a row can be neither grouped, named nor linked to — so it never becomes a
 * MyTask.
 */
type IncomingTask = Omit<MyTask, "project"> & { project: MyTask["project"] | null };

// By what a column means, not by what it is called. Keyed on ids this ordered seven names and put
// every custom column last, so a renamed board sorted arbitrarily against its own workflow.
const orderOf = (task: MyTask) =>
  task.statusRole ? ROLE_ORDER[task.statusRole] : Object.keys(ROLE_ORDER).length;

export default function MyTasksPage() {
  const [tasks, setTasks] = useState<MyTask[]>([]);
  const [queue, setQueue] = useState<ApiReviewQueue | "failed" | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [hideDone, setHideDone] = useState(true);
  const api = useApi();
  const { toast } = useToast();
  const { user } = useAuth();
  const loadSeq = useRef(0);
  const queueSeq = useRef(0);

  const loadQueue = useCallback(() => {
    const seq = ++queueSeq.current;
    setQueue(null);
    api.get("/api/tasks/review").then(
      (waiting: ApiReviewQueue) => void (seq === queueSeq.current && setQueue(waiting)),
      () => void (seq === queueSeq.current && setQueue("failed"))
    );
  }, [api]);

  const load = useCallback(() => {
    // A request overtaken by a later one applies nothing: without this, a retry that succeeds is
    // replaced by the failure of the load it replaced, or the other way round
    const seq = ++loadSeq.current;
    setLoading(true);
    api
      .get("/api/tasks/mine")
      .then((mine: IncomingTask[]) => {
        if (seq !== loadSeq.current) return;
        setTasks(mine.filter((task): task is MyTask => !!task.project));
        setFailed(false);
      })
      .catch(() => {
        if (seq !== loadSeq.current) return;
        setFailed(true);
        toast("Failed to load tasks", "error");
      })
      .finally(() => {
        if (seq === loadSeq.current) setLoading(false);
      });
  }, [api, toast]);

  useEffect(load, [load]);
  useEffect(loadQueue, [loadQueue]);

  const filtered = hideDone ? tasks.filter((t) => t.statusRole !== "done") : tasks;
  const sorted = [...filtered].sort((a, b) => orderOf(a) - orderOf(b));

  // Group by project
  const grouped: Record<string, { project: MyTask["project"]; tasks: MyTask[] }> = {};
  for (const task of sorted) {
    const pid = task.project._id;
    if (!grouped[pid]) {
      grouped[pid] = { project: task.project, tasks: [] };
    }
    grouped[pid].tasks.push(task);
  }

  const count = sorted.length === 1 ? "1 task" : `${sorted.length} tasks`;

  return (
    <>
      <PageHeader
        title="My Tasks"
        subtitle={loading || failed ? undefined : count}
        actions={
          <Checkbox
            label="Hide Done"
            checked={hideDone}
            onChange={(e) => setHideDone(e.target.checked)}
          />
        }
      />

      <PageContent width="narrow">
        {loading ? (
          <Loading label="Loading your tasks" />
        ) : failed ? (
          // Not the empty state: "no tasks assigned to you" is a claim about this person's work, and a
          // request that never answered supports no claim about it at all
          <LoadFailed
            testId="my-tasks-error"
            className="py-16"
            message="Failed to load your tasks."
            onRetry={load}
          />
        ) : (
          <div className="space-y-6">
            {queue === "failed" ? (
              <LoadFailed variant="row" className="mb-0" testId="review-queue-error" message="Failed to load what waits for you." onRetry={loadQueue} />
            ) : (
              queue && <ReviewQueue queue={queue} viewerId={user?._id} />
            )}
            {sorted.length === 0 && (
              <EmptyState page>
                {tasks.length === 0
                  ? "No tasks assigned to you. A task appears here once somebody assigns it to you."
                  : "All your tasks are done. Clear Hide Done to see them."}
              </EmptyState>
            )}
            {Object.values(grouped).map(({ project, tasks: projectTasks }) => (
              <section key={project._id} aria-label={project.name}>
                <Link
                  href={projectPath(project.key)}
                  className="focus-ring mb-2 inline-flex items-center gap-2 rounded-control text-title-xs text-text-muted transition-colors hover:text-text"
                >
                  <span aria-hidden="true">{project.icon || DEFAULT_PROJECT_ICON}</span>
                  <span className="font-mono text-key">{project.key}</span>
                  {project.name}
                </Link>

                <ListRows>
                  {projectTasks.map((task) => (
                    <ListRow
                      key={task._id}
                      href={taskPath(project.key, task.taskNumber)}
                      itemKey={`${project.key}-${task.taskNumber}`}
                      status={<Badge color={statusAccent(task)}>{task.statusLabel}</Badge>}
                      title={task.title}
                      meta={
                        <Badge variant="priority" value={task.priority}>
                          {PRIORITY_LABELS[task.priority] ?? task.priority}
                        </Badge>
                      }
                    />
                  ))}
                </ListRows>
              </section>
            ))}
          </div>
        )}
      </PageContent>
    </>
  );
}

// The project's own colour, not a guess from a fixed list of ids. The switch this replaces had a
// branch per seeded column and a fallback for everything else, so every custom column on every
// board rendered as "planned" grey.
function statusAccent(task: MyTask): string {
  return task.statusColor || "var(--color-status-planned)";
}
