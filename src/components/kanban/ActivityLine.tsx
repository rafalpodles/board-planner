import { HoldLabel } from "@/components/tasks/HoldLabel";
import { columnFor, type AnyColumn } from "@/lib/columns";
import { runLook } from "@/lib/run-state";
import type { TaskActivity } from "@/lib/task-activity";
import { agoOrOn, forHowLong } from "@/lib/time";
import type { ApiBoardTask } from "@/types";

const nameOf = (task: ApiBoardTask) => (task.assignee && (task.assignee.fullName || task.assignee.username)) || "Its assignee";

function Since({ at, children }: { at: string; children: React.ReactNode }) {
  return (
    <span className="whitespace-nowrap text-text-muted" title={new Date(at).toLocaleString()} data-testid="activity-since">
      {children}
    </span>
  );
}

const NO_TIME = "The history does not show when this started";
const inColumn = (at: string | undefined) => at && <Since at={at}>in this column for {forHowLong(at)}</Since>;

function Waiting({ task, activity, columns }: ActivityLineProps) {
  const { reason, since } = activity.waitingFor!;
  switch (reason) {
    case "verdict":
      return (
        <>
          <span>A refused change waits for an answer</span>
          {since && <Since at={since}>asked {agoOrOn(since)}</Since>}
        </>
      );
    case "question":
      return (
        <>
          <span>An agent needs an answer</span>
          {since && <Since at={since}>asked {agoOrOn(since)}</Since>}
        </>
      );
    case "handover":
      return (
        <>
          <span className="wrap-anywhere" title={since ? undefined : NO_TIME}>{nameOf(task)} has not accepted it</span>
          {inColumn(since)}
        </>
      );
    default:
      return (
        <>
          <span className="wrap-anywhere" title={since ? undefined : NO_TIME}>
            Column: {columnFor({ columns }, task.status)?.label ?? task.status}
          </span>
          {since && <Since at={since}>for {forHowLong(since)}</Since>}
        </>
      );
  }
}

interface ActivityLineProps {
  task: ApiBoardTask;
  activity: TaskActivity;
  columns?: AnyColumn[];
}

/** Under a row's title: who or what has the task, or what it waits for, and since when */
export function ActivityLine({ task, activity, columns }: ActivityLineProps) {
  const { execution: run, hold } = task;
  const quiet = activity.group === "quiet";
  const line = "mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 text-caption font-medium";

  if (activity.group === "waiting") {
    return (
      <div data-testid="activity-line" className={`${line} text-text`}>
        <Waiting task={task} activity={activity} columns={columns} />
      </div>
    );
  }
  if (run) {
    const look = runLook(quiet ? "quiet" : "live");
    const heard = run.phaseAt ?? run.startedAt;
    return (
      <div data-testid="activity-line" className={`${line} ${look.text}`}>
        <span className="min-w-0 wrap-anywhere">
          <span aria-hidden className={`mr-1.5 inline-block h-1.5 w-1.5 rounded-full align-middle ${look.dot}`} />
          <span className="sr-only">Worker: </span>
          {quiet && "Quiet · "}
          {run.workerName || run.workerId || "a worker"} · {run.phase ?? "starting"}
        </span>
        {quiet
          ? heard && <Since at={heard}>last heard {agoOrOn(heard)}</Since>
          : run.startedAt && <Since at={run.startedAt}>started {agoOrOn(run.startedAt)}</Since>}
      </div>
    );
  }
  if (hold) {
    return (
      <div data-testid="activity-line" className={line}>
        <HoldLabel hold={hold} where="row" />
        {quiet
          ? hold.lastHeardAt && <Since at={hold.lastHeardAt}>last heard {agoOrOn(hold.lastHeardAt)}</Since>
          : <Since at={hold.since}>took it {agoOrOn(hold.since)}</Since>}
      </div>
    );
  }
  return (
    <div data-testid="activity-line" className={`${line} text-text`}>
      <span className="wrap-anywhere" title={task.activeSince ? undefined : NO_TIME}>{nameOf(task)}</span>
      {inColumn(task.activeSince)}
    </div>
  );
}
