"use client";

import type { Permission } from "@/lib/permissions";
import Link from "next/link";
import { useRef, useState, type CSSProperties } from "react";
import {
  ApiCustomField,
  ApiProjectCategory,
  ApiSprint,
  ApiUserSummary,
  Category,
  PRIORITIES,
  PRIORITY_LABELS,
  Priority,
  type ApiHandoverReadiness,
  type ColumnRole,
  RecurrenceFrequency,
} from "@/types";
import { activeFields, orderedOptions, sortedFields } from "@/lib/custom-fields";
import { categoryAccent } from "@/lib/category-colors";
import { roundForDisplay } from "@/lib/estimates";
import { EXECUTION_DOCS_URL } from "@/lib/docs-urls";
import { Switch } from "@/components/ui/Switch";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Avatar, PriorityBars, SectionLabel } from "./atoms";
import {
  ComboboxRow,
  EmptyValue,
  FieldRow,
  OptionItem,
  OptionList,
  PickerRow,
} from "./FieldRow";
import type { TaskDraft } from "./useTaskEditor";
import type { ApiAgent, ApiTask, WorkerHaltSource } from "@/types";
import {
  awaitingClaim,
  handoverOf,
  finalProblem,
  refIdOf,
  type Handover,
  type HandoverProblem,
} from "@/lib/handover";
import { missingRolesText, orList, readinessGaps, type ReadinessGap } from "@/lib/project-readiness";
import { mergesWithoutAPerson } from "@/lib/agent-rules";
import { describeBindingError } from "@/lib/binding-error";
import { assigneeToShow, assigneeOptions } from "./assignee-display";
import type { AnyColumn } from "@/lib/columns";
import { MAX_RECURRENCE_INTERVAL, clampInterval } from "@/lib/recurrence";
import { formatDateOnly } from "@/lib/date-only";
import { UPGRADE_HREF } from "@/lib/machine-limit-copy";
import { PROVIDERS } from "@/lib/agent-kinds";

const RECURRENCE_UNITS: Record<RecurrenceFrequency, string> = {
  daily: "day",
  weekly: "week",
  monthly: "month",
};

function recurrenceLabel(recurrence: TaskDraft["recurrence"]): string | null {
  if (!recurrence) return null;
  const unit = RECURRENCE_UNITS[recurrence.frequency];
  const every =
    recurrence.interval === 1 ? `Every ${unit}` : `Every ${recurrence.interval} ${unit}s`;
  return recurrence.endDate ? `${every} until ${formatDate(recurrence.endDate)}` : every;
}

function formatDate(value: string): string {
  return formatDateOnly(value, { day: "numeric", month: "short", year: "numeric" });
}

const CONNECT_MACHINE_URL = `${EXECUTION_DOCS_URL}#setting-one-up`;

/** What GET /handover answers: the board's own readiness, read fresh rather than off the page */
export type BoardReadiness = ApiHandoverReadiness;

type Blocker = HandoverProblem | { reason: ReadinessGap };

function whoFixes(ctx: BlockerContext, permission: Permission): string {
  return ctx.permissions.includes(permission) ? "you" : "the board's owner";
}

function MachineLink({ children }: { children: string }) {
  return (
    <a href={CONNECT_MACHINE_URL} target="_blank" rel="noreferrer" className="underline">
      {children}
    </a>
  );
}

function ConnectMachineLink() {
  return (
    <Link href="/settings/machines" className="underline">
      How to Connect One
    </Link>
  );
}

interface BlockerContext {
  permissions: readonly string[];
  viewerIsInstanceAdmin: boolean;
  projectKey: string | null;
  columns: { role: ColumnRole }[];
  /** Runs-off beside a lock: the owners' switch only matters once the lock is lifted */
  locked: boolean;
  /** Why the reader's own machine refuses its checkout of this board, as the worker said it */
  bindingError: string;
  /** Who paused or stopped the reader's own machine: the board, or somebody at the machine */
  haltedBy: WorkerHaltSource | null;
  /** The repositories the reader's machine has no checkout of */
  missingRepositories: string[];
  /** The coding CLIs the task's agent needs that none of the reader's machines can run */
  agentLacks: string[];
  /** Each of them runs on one of the reader's machines, but no machine runs them all */
  agentLacksTogether: boolean;
  /** Why the reader's machines' checkouts refuse the build and test gates, as the machines said it */
  gatesRefusedReason: string;
  /** Some of the machines lack a CLI, the others' checkouts refuse the gates */
  agentSplit: { lacks: string[]; reason: string } | null;
  /** The one person who can accept a hand-over somebody else made */
  viewerIsAssignee: boolean;
  assigneeName: string;
}

const SIGN_IN_COMMAND: Record<string, string> = { claude: "claude auth login", codex: "codex login" };

function providerLabel(provider: string): string {
  return PROVIDERS.find((p) => p.value === provider)?.label ?? provider;
}

function BlockerText({ blocker, ctx }: { blocker: Blocker; ctx: BlockerContext }) {
  switch (blocker.reason) {
    case "not-approved-yet":
      return <>A machine only looks at the column work is approved in; move it there when it is ready.</>;
    case "unassigned":
      return <>A machine takes only work its owner assigned to themselves; assign it to yourself.</>;
    case "assigner-unrecorded":
      return ctx.viewerIsAssignee ? (
        <>The board has no record of who handed this to you; accept it to run it on your machine.</>
      ) : (
        <>
          It was assigned before the board recorded who hands work over; waiting for{" "}
          {ctx.assigneeName} to accept it.
        </>
      );
    case "pm-assigned-for-someone-else":
      return ctx.viewerIsAssignee ? (
        <>
          The PM handed this to you on somebody else&apos;s instruction; accept it to run it on
          your machine.
        </>
      ) : (
        <>
          The PM handed it over on somebody else&apos;s instruction; waiting for {ctx.assigneeName}{" "}
          to accept it.
        </>
      );
    case "assigned-by-someone-else": {
      const by = ("by" in blocker && blocker.by) || "Somebody else";
      return ctx.viewerIsAssignee ? (
        <>{by} handed this to you; accept it to run it on your machine.</>
      ) : (
        <>Waiting for {ctx.assigneeName} to accept it; their machine won&apos;t run it until they do.</>
      );
    }
    case "blocked": {
      const keys = (("blockers" in blocker && blocker.blockers) || []).map((n) =>
        ctx.projectKey ? `${ctx.projectKey}-${n}` : `#${n}`
      );
      return (
        <>
          It waits on {keys.length === 1 ? "an unfinished blocker" : "unfinished blockers"},{" "}
          {keys.join(", ")}; a machine takes it once {keys.length === 1 ? "that is" : "they are"}{" "}
          done.
        </>
      );
    }
    case "no-repository":
      return (
        <>
          This board names no repository, so no machine can match it; {whoFixes(ctx, "integration.manage")} can add one in
          Project settings → Integrations.
        </>
      );
    case "runs-off":
      return ctx.locked ? (
        <>
          Agent runs are also off; once the lock is lifted, {whoFixes(ctx, "worker.manage")} can switch them on in Project
          settings → Workers.
        </>
      ) : (
        <>
          Agent runs are off for this board; {whoFixes(ctx, "worker.manage")} can switch them on in Project settings →
          Workers.
        </>
      );
    case "runs-locked":
      return (
        <>
          An admin has locked agent runs off for this board;{" "}
          {ctx.viewerIsInstanceAdmin ? "you" : "an admin"} can lift the lock in Project
          settings → Workers.
        </>
      );
    case "missing-columns":
      return (
        <>
          This board has no {missingRolesText(ctx.columns)} column, so no machine can run work on
          it; {whoFixes(ctx, "column.manage")} can give a column that role in Project settings → Board.
        </>
      );
    case "no-machine":
      return (
        <>
          You have no machine connected with this board&apos;s repository checked out.{" "}
          <ConnectMachineLink />
        </>
      );
    case "machine-stale":
      return (
        <>
          Your machine with this board&apos;s repository has not reported in for over five minutes.{" "}
          <MachineLink>Check it is running</MachineLink>
        </>
      );
    case "machine-disabled":
      return ctx.viewerIsInstanceAdmin ? (
        <>
          Your machine is switched off in{" "}
          <a href="/settings/workers" className="underline">
            Settings → Workers
          </a>
          , so it takes no work; switch it back on there.
        </>
      ) : (
        <>
          An admin switched your machine off, so it takes no work, and only an
          admin can switch it back on.
        </>
      );
    case "machine-paused":
    case "machine-stopped": {
      const done = blocker.reason === "machine-paused" ? "paused" : "stopped";
      if (ctx.haltedBy === "machine") {
        return (
          <>
            Your machine is connected but not taking work: it was {done} on the machine itself.
            Resume it from the menubar app there.
          </>
        );
      }
      // The board's own pause or stop comes from the fleet console, which only an instance admin
      // opens — and the menubar app's Resume lifts it too
      return ctx.viewerIsInstanceAdmin ? (
        <>
          Your machine is connected but not taking work: it is {done}. Resume it in{" "}
          <a href="/settings/workers" className="underline">
            Settings → Workers
          </a>
          , or from the menubar app on that machine.
        </>
      ) : (
        <>
          Your machine is connected but not taking work: an admin {done} it. Resume it from
          the menubar app on that machine, or ask an admin to.
        </>
      );
    }
    case "machine-held":
      return (
        <>
          Your machine is connected but not taking work: the Free plan runs one machine per
          organisation, and another one was connected first.{" "}
          {ctx.viewerIsInstanceAdmin ? (
            <a href={UPGRADE_HREF} className="underline">
              Upgrade to Pro
            </a>
          ) : (
            "An admin can upgrade to Pro"
          )}{" "}
          to use it too.
        </>
      );
    case "machine-unbound":
      return (
        <>
          Your machine is connected but not taking work for this board:{" "}
          {describeBindingError(ctx.bindingError)}
        </>
      );
    case "machine-missing-repository":
      return (
        <>
          This board runs a task in all of its repositories at once, and your machine has no checkout of{" "}
          {orList(ctx.missingRepositories)}. Clone {ctx.missingRepositories.length === 1 ? "it" : "them"} on that
          machine, next to the others, and it takes the task.
        </>
      );
    case "machine-needs-update":
      return (
        <>
          Your machine has this board&apos;s checkouts, but its worker is too old to run this board&apos;s
          tasks: it lists several repositories or names its own gate commands. Update the worker on that
          machine.
        </>
      );
    case "machine-lacks-cli": {
      const labels = ctx.agentLacks.map(providerLabel);
      return (
        <>
          This task&apos;s agent runs on {labels.join(" and ")}, and{" "}
          {ctx.agentLacksTogether
            ? "none of your machines runs both. Sign in to the one it lacks on one of them"
            : `none of your machines can run ${labels.length === 1 ? "it" : "them"}. Sign in on one of them`}
          <SignInCommands providers={ctx.agentLacks} /> and restart its worker, or choose another agent.
        </>
      );
    }
    case "machine-refuses-gates":
      return (
        <>
          This task&apos;s agent has a build or test gate, and your machines take no task with one from this board
          {ctx.gatesRefusedReason ? `: ${ctx.gatesRefusedReason}. Fix that` : ". Fix their checkouts"}, or compose an
          agent without those gates in Agents.
        </>
      );
    case "machines-split": {
      const { lacks, reason } = ctx.agentSplit ?? { lacks: [], reason: "" };
      const labels = lacks.map(providerLabel).join(" and ");
      return (
        <>
          This task&apos;s agent runs on {labels} and has a build or test gate, and none of your machines can do
          both. Where {labels} can run, this board&apos;s checkout refuses those gates{reason ? `: ${reason}` : ""}.
          Fix that, or sign in to {labels} on another machine
          <SignInCommands providers={lacks} /> and restart its worker, or choose another agent.
        </>
      );
    }
    case "machine-failing":
      return (
        <>
          Your machine is connected but not taking work: a check it needs is failing. The menubar app,
          or the worker&apos;s log on that machine, says what to fix.
        </>
      );
    case "attempts-exhausted":
      return (
        <>
          Machines have already tried it as many times as they may, so none will take it again; a
          person has to finish it.
        </>
      );
    default:
      return null;
  }
}

function SignInCommands({ providers }: { providers: string[] }) {
  const commands = providers.map((provider) => SIGN_IN_COMMAND[provider]).filter(Boolean);
  if (commands.length === 0) return null;
  return (
    <>
      {" "}
      ({commands.map((command, i) => (
        <span key={command}>
          {i > 0 && ", "}
          <code>{command}</code>
        </span>
      ))})
    </>
  );
}

const ACCEPTABLE = new Set<string>([
  "assigned-by-someone-else",
  "pm-assigned-for-someone-else",
  "assigner-unrecorded",
]);

function AcceptHandover({ onAccept }: { onAccept: () => Promise<void> }) {
  const [accepting, setAccepting] = useState(false);
  return (
    <Button
      size="sm"
      variant="secondary"
      className="mt-2"
      data-testid="accept-handover"
      disabled={accepting}
      onClick={async () => {
        setAccepting(true);
        try {
          await onAccept();
        } finally {
          setAccepting(false);
        }
      }}
    >
      {accepting ? "Accepting…" : "Accept and Run It on My Machine"}
    </Button>
  );
}

// The claim takes a task or it does not, and logs nothing either way. An agent chosen on a task no
// machine will touch is the one state nobody could diagnose: the card looks entirely normal.
function HandoverNotice({
  handover,
  awaiting,
  board,
  agent,
  assignee,
  viewer,
  viewerIsInstanceAdmin,
  projectKey,
  onAccept,
}: {
  handover: Handover | null;
  awaiting: boolean;
  board: BoardReadiness | null;
  agent: string | null;
  assignee: ApiUserSummary | null;
  viewer: string | null;
  viewerIsInstanceAdmin: boolean;
  projectKey: string | null;
  onAccept: () => Promise<void>;
}) {
  // "No agent" is the ordinary case and the default — it is what the picker already says, and
  // repeating it as a warning would put a notice on almost every task on the board. Past the
  // approved column a machine has had its chance, and a run may be holding the task right now.
  if (!handover || !awaiting) return null;
  const final = finalProblem(handover);
  if (final?.reason === "no-agent") return null;

  const viewerIsAssignee = !!viewer && assignee?.username === viewer;
  const outOfReach = board?.agentsOutOfReach?.find((entry) => entry.agent === agent);
  const agentLacks = outOfReach?.lacks ?? [];
  const agentSplit = board?.splitOutOfReach?.find((entry) => entry.agent === agent) ?? null;
  const agentGatesRefused = !!agent && (board?.gatesOutOfReach?.agents.includes(agent) ?? false);
  const gaps =
    board && !final
      ? readinessGaps({
          repositoryUrl: board.repositoryUrl,
          workerEnabled: board.workerEnabled,
          lockedByInstance: board.lockedByInstance,
          columns: board.columns,
          // Only the assignee's own machine is judged, and both facts below are judged only for a ready one
          machine: viewerIsAssignee ? board.machine : null,
          machineMissing: board.machineMissing,
          machineNeedsUpdate: board.machineNeedsUpdate,
          agentLacks,
          agentGatesRefused,
          agentSplit: agentSplit !== null,
        })
      : [];
  const blockers: Blocker[] = [
    ...(handover.runs ? [] : handover.problems),
    ...gaps.map((reason) => ({ reason })),
  ];
  const ctx: BlockerContext = {
    permissions: board?.permissions ?? [],
    viewerIsInstanceAdmin,
    projectKey,
    columns: board?.columns ?? [],
    locked: gaps.includes("runs-locked"),
    bindingError: board?.bindingError ?? "",
    haltedBy: board?.haltedBy ?? null,
    missingRepositories: board?.machineMissing ?? [],
    agentLacks,
    agentLacksTogether: outOfReach?.together === true,
    gatesRefusedReason: board?.gatesOutOfReach?.reason ?? "",
    agentSplit,
    viewerIsAssignee,
    assigneeName: assignee ? assignee.fullName || assignee.username : "its assignee",
  };
  const accept =
    viewerIsAssignee && blockers.some((b) => ACCEPTABLE.has(b.reason)) ? (
      <AcceptHandover onAccept={onAccept} />
    ) : null;

  if (blockers.length === 0) {
    if (!board || !assignee) return null;
    return (
      <p data-testid="handover-waiting" className="mt-1 text-xs text-muted">
        {viewerIsAssignee
          ? "Waiting for your machine to take it."
          : `Waiting for ${assignee.fullName || assignee.username}'s machine.`}
      </p>
    );
  }

  const reasons = blockers.map((b) => b.reason).join(" ");
  if (blockers.length === 1) {
    return (
      <>
        <p data-testid="handover-notice" data-reason={reasons} className="mt-1 text-xs text-warning">
          Nothing will run this yet. <BlockerText blocker={blockers[0]} ctx={ctx} />
        </p>
        {accept}
      </>
    );
  }
  return (
    <>
      <div data-testid="handover-notice" data-reason={reasons} className="mt-1 text-xs text-warning">
        <p>Nothing will run this yet:</p>
        <ul className="mt-1 flex list-disc flex-col gap-1 pl-4">
          {blockers.map((b) => (
            <li key={b.reason} data-testid="handover-problem" data-reason={b.reason}>
              <BlockerText blocker={b} ctx={ctx} />
            </li>
          ))}
        </ul>
      </div>
      {accept}
    </>
  );
}

function HandoverRules() {
  return (
    <details data-testid="handover-rules" className="mt-1 text-xs text-muted">
      <summary className="focus-ring cursor-pointer rounded select-none hover:text-text">
        How Handing Work to an Agent Works
      </summary>
      <ol className="mt-1 flex list-decimal flex-col gap-1 pl-4">
        <li>
          Pick an agent, assign the task to yourself, and move it to the column work is approved
          in. A task somebody else hands you runs only once you accept it.
        </li>
        <li>
          It runs on your own machine, which needs a checkout of the board&apos;s repository, and
          only while agent runs are on for the board.
        </li>
        <li>
          An agent with a Merge step merges its own pull request; no person looks before it lands.
        </li>
      </ol>
      <a
        href={EXECUTION_DOCS_URL}
        target="_blank"
        rel="noreferrer"
        className="mt-1 inline-block underline hover:text-text"
      >
        Read More About Execution Workers
      </a>
    </details>
  );
}

interface PropertyRailProps {
  draft: TaskDraft;
  set: <K extends keyof TaskDraft>(key: K, value: TaskDraft[K]) => void;
  users: ApiUserSummary[];
  sprints: ApiSprint[];
  agents: ApiAgent[];
  /** Until the list has answered, `agents` says nothing about which agents exist */
  agentsStatus: AgentsStatus;
  onRetryAgents?: () => void;
  retryingAgents?: boolean;
  /** This task's board. A project agent runs on its own board's tasks and nowhere else. */
  projectId: string;
  /** Offered first in the picker once a machine is being chosen; never a fallback */
  projectDefaultAgent?: string;
  /**
   * The task as stored, not as edited. Whether a machine will take it depends on `assignedBy`,
   * which only the server writes — so a draft mid-edit has no answer, and judging one would
   * describe a state that has never existed.
   */
  stored: Pick<ApiTask, "agent" | "assignee" | "assignedBy" | "status"> &
    Partial<Pick<ApiTask, "pmAssignedFor" | "blockedBy">>;
  /** The board's own columns — a claim is defined in terms of their roles, not their names */
  columns?: AnyColumn[];
  /** What the board itself lacks for any run; null until read, and then nothing is judged */
  board?: BoardReadiness | null;
  /** Names blockers by key; without it they read as #N */
  projectKey?: string | null;
  /** Only an instance admin lifts a lock on agent runs */
  viewerIsInstanceAdmin?: boolean;
  /** The assignee taking on a hand-over somebody else made; resolves once the task has been read again */
  onAcceptHandover: () => Promise<void>;
  /**
   * Whoever is reading. Required rather than optional: a call site that forgot it would silently
   * stop offering this person their own agents everywhere, which looks exactly like having none.
   */
  currentUsername: string | null;
  /** Full rows, not names: the chip and the picker dot are tinted by the project's colour */
  categories: ApiProjectCategory[];
  customFields: ApiCustomField[];
  reporter: string | null;
  reporterUsername?: string | null;
  archived: boolean;
  canDelete: boolean;
  onArchive: () => void;
  onRestore: () => void;
  onDelete: () => void;
  /** Sheet rows are taller and the delete affordance sits beside the sheet's Done */
  touch?: boolean;
  /** A role that may not edit the task reads every field and changes none */
  readOnly?: boolean;
  canArchive?: boolean;
}

export type AgentsStatus = "loading" | "failed" | "loaded";

export function PropertyRail({
  draft,
  set,
  users,
  sprints,
  agents,
  agentsStatus,
  onRetryAgents,
  retryingAgents = false,
  projectId,
  projectDefaultAgent,
  stored,
  columns,
  board = null,
  projectKey = null,
  viewerIsInstanceAdmin = false,
  onAcceptHandover,
  currentUsername,
  categories,
  customFields,
  reporter,
  reporterUsername,
  archived,
  canDelete,
  onArchive,
  onRestore,
  onDelete,
  touch = false,
  readOnly = false,
  canArchive = true,
}: PropertyRailProps) {
  /**
   * Someone assigned before they lost access is still this task's assignee, and the roster this
   * view is handed holds only people who reach the board. Combobox resolves its closed-state label
   * out of `options` and hands `undefined` when nothing matches, so such an assignee rendered as
   * "Unassigned" — the rail saying the task belongs to nobody while the server has it assigned.
   * ListView has carried a comment about exactly this for as long as it has had the row.
   *
   * Added back as a VALUE. They stay pickable, which is deliberate and matches what the API does:
   * re-sending the assignee already stored is allowed, and only a move to somebody who cannot
   * reach the board is refused. Offering a control that 400s on click would be worse than either.
   */
  const handoverLive = useRef<HTMLDivElement>(null);
  const shown = assigneeToShow(users, draft.assignee, stored.assignee);
  const pickable = assigneeOptions(users, draft.assignee);
  const offeredUsers =
    shown && !pickable.some((u) => u.username === shown.username) ? [...pickable, shown] : pickable;
  const sprint = sprints.find((s) => s._id === draft.sprint);
  const fields = sortedFields(activeFields(customFields));
  const selectableSprints = sprints.filter((s) => s.status !== "completed");
  // Suppressed while the draft and the stored task disagree: the answer changes as soon as the
  // pending edit saves, and a hint that contradicts what the person just typed is worse than none.
  const storedAgent = refIdOf(stored.agent);
  const pending =
    (draft.agent ?? null) !== storedAgent ||
    (draft.assignee ?? null) !== (stored.assignee?.username ?? null);
  const handover = pending ? null : handoverOf(stored, columns);
  const awaiting = !columns || awaitingClaim(columns, stored.status);
  /**
   * A personal agent is a composition nobody vetted — anyone may compose one out of the admin's
   * blocks — so the server runs it only on a task its owner assigned to themselves. Offering one
   * elsewhere would be a control that 400s on click: the reader is told what the server refused
   * and offered a retry that fails the same way.
   *
   * Keyed on the DRAFT assignee, which is what the same save will send, so taking a task on and
   * picking your own agent in one gesture works. The agent already on the task stays listed
   * whatever it is, or the row would name "No agent" for a task that is carrying one.
   */
  const ownTask = !!currentUsername && draft.assignee === currentUsername;
  const onThisTask = (a: ApiAgent) => a._id === draft.agent;
  const mayRunForThisPerson = (a: ApiAgent) => a.scope !== "user" || ownTask || onThisTask(a);
  /**
   * The same reasoning one scope across. `/api/agents` sends the project agents of every project
   * the reader can reach — every one of them, for an instance admin — and the server refuses any
   * whose project is not this task's (`agentUsableOnProject`). Offered here, they were a control
   * that 400s on click, with a retry whose only possible outcome is the same refusal.
   */
  const mayRunOnThisBoard = (a: ApiAgent) =>
    a.scope !== "project" || a.projectId === projectId || onThisTask(a);
  const offeredAgents = agents.filter((a) => mayRunForThisPerson(a) && mayRunOnThisBoard(a));
  /**
   * Set, and not among the agents this reader may choose — which after the filter above means
   * `/api/agents` never sent it at all — somebody else's personal agent, or a project
   * agent on a board this reader cannot reach. Withholding it as an OPTION is right; hiding the current VALUE is not, and the picker
   * does exactly that, rendering "No agent" over the very field the consent model rests on. So the
   * row stops being a picker and becomes what it can honestly be: the name, and why it is not
   * yours to choose. Re-offering it instead would be a control that 400s on click.
   */
  const agentsRead = agentsStatus === "loaded";
  const notOffered = agentsRead && !!draft.agent && !agents.some((a) => a._id === draft.agent);
  const storedAgentName =
    stored.agent && typeof stored.agent === "object" ? stored.agent.name : null;
  // Not while the row is a read-only name: a note explaining a shortened list, printed where there
  // is no list, is the same kind of lie one row up.
  // Counted on the personal rule alone. Comparing the two lengths would print "your own agents are
  // not offered here" over a list shortened by another board's agent, which is a different fact.
  const personalAgentsWithheld =
    agentsRead && !notOffered && agents.some((a) => !mayRunForThisPerson(a));

  return (
    <div className="flex h-full flex-col gap-6">
      <fieldset disabled={readOnly} className="m-0 flex min-w-0 flex-col gap-6 border-0 p-0">
      <div className="flex flex-col gap-1">
        <div className="mb-1">
          <SectionLabel>Details</SectionLabel>
        </div>

        <ComboboxRow
          label="Assignee"
          touch={touch}
          value={draft.assignee || ""}
          options={offeredUsers.map((user) => ({
            value: user.username,
            label: user.fullName,
            adornment: <Avatar name={user.fullName} username={user.username} size={20} />,
          }))}
          emptyOption="Unassigned"
          onChange={(username) => set("assignee", username || null)}
        >
          {(selected) => (
            <span className="flex items-center gap-2">
              <Avatar name={selected?.label} username={selected?.value} size={20} />
              {selected ? selected.label : <EmptyValue>Unassigned</EmptyValue>}
            </span>
          )}
        </ComboboxRow>

        {/* Whoever may edit the task. It was instance-admin under BP-345, when choosing an agent
            could arm a machine belonging to somebody else; a claim now takes only what its own
            owner assigned to themselves, so the routing holds that boundary instead of the bar. */}
        {!agentsRead ? (
          <FieldRow label="Agent" touch={touch}>
            <span
              data-testid="agent-unread"
              aria-busy={agentsStatus === "loading" || undefined}
              className="truncate"
            >
              {draft.agent ? storedAgentName ?? "An agent" : <EmptyValue>No agent</EmptyValue>}
            </span>
          </FieldRow>
        ) : notOffered ? (
          <FieldRow label="Agent" touch={touch}>
            <span data-testid="agent-not-offered" className="truncate">
              {storedAgentName ?? "An agent you cannot see"}
            </span>
          </FieldRow>
        ) : (
          <ComboboxRow
            label="Agent"
            touch={touch}
            value={draft.agent || ""}
            options={[...offeredAgents]
              .sort((a, b) =>
                a._id === projectDefaultAgent ? -1 : b._id === projectDefaultAgent ? 1 : 0
              )
              .map((a) => ({
                value: a._id,
                label: a.name,
                description: a.description || undefined,
                marker: mergesWithoutAPerson(a.composition) ? "Merges without a person" : undefined,
              }))}
            emptyOption="No agent: a person does it"
            onChange={(id) => set("agent", id || null)}
          >
            {(selected) =>
              selected ? (
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate">{selected.label}</span>
                  {selected.marker && (
                    <span
                      data-testid="agent-marker"
                      className="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-caption font-medium text-warning"
                    >
                      {selected.marker}
                    </span>
                  )}
                </span>
              ) : (
                <EmptyValue>No agent</EmptyValue>
              )
            }
          </ComboboxRow>
        )}

        {agentsStatus === "failed" && (
          <LoadFailed
            variant="row"
            className="mt-1"
            testId="agents-unread"
            message="The agents could not be loaded, so none can be chosen here."
            onRetry={onRetryAgents}
            busy={retryingAgents}
          />
        )}

        {notOffered && (
          <p data-testid="agent-not-offered-reason" className="mt-1 text-xs text-muted">
            Not yours to choose: a personal agent is only offered to the person who composed it. It
            stays on this task until the task changes hands.
          </p>
        )}

        {personalAgentsWithheld && (
          <p data-testid="personal-agents-withheld" className="mt-1 text-xs text-muted">
            Your own agents are not offered here: a personal agent only runs on a task you have
            assigned to yourself.
          </p>
        )}

        {/* Always rendered, so a screen reader hears the reasons change as the task is fixed. Focus
            lands here after Accept, since the button it was on is gone */}
        <div aria-live="polite" data-testid="handover-live" ref={handoverLive} tabIndex={-1} className="focus-ring rounded">
          <HandoverNotice
            handover={handover}
            awaiting={awaiting}
            board={board}
            agent={storedAgent}
            assignee={stored.assignee ?? null}
            viewer={currentUsername}
            viewerIsInstanceAdmin={viewerIsInstanceAdmin}
            projectKey={projectKey}
            onAccept={async () => {
              await onAcceptHandover();
              handoverLive.current?.focus();
            }}
          />
        </div>
        {!notOffered && <HandoverRules />}

        <ComboboxRow
          label="Priority"
          touch={touch}
          value={draft.priority}
          options={PRIORITIES.map((priority) => ({
            value: priority,
            label: PRIORITY_LABELS[priority],
            adornment: <PriorityBars priority={priority} />,
          }))}
          onChange={(priority) => set("priority", priority as Priority)}
        >
          {() => (
            <span className="flex items-center gap-2">
              <PriorityBars priority={draft.priority} />
              {PRIORITY_LABELS[draft.priority]}
            </span>
          )}
        </ComboboxRow>

        <ComboboxRow
          label="Type"
          touch={touch}
          value={draft.category}
          options={categories.map((category) => ({
            value: category.name,
            label: category.name,
            color: category.color,
          }))}
          onChange={(category) => set("category", category as Category)}
        >
          {(selected) => (
            <span
              className="chip chip-custom inline-flex rounded px-2 py-0.5 text-xs"
              style={
                {
                  "--chip":
                    categoryAccent(categories, draft.category),
                } as CSSProperties
              }
            >
              {selected?.label || draft.category}
            </span>
          )}
        </ComboboxRow>

        <PickerRow
          label="Due Date"
          touch={touch}
          value={
            draft.dueDate ? formatDate(draft.dueDate) : <EmptyValue>Add date</EmptyValue>
          }
          panel={() => (
            <div className="flex flex-col gap-2 p-1">
              <Input
                type="date"
                size="sm"
                value={draft.dueDate || ""}
                onChange={(e) => set("dueDate", e.target.value || null)}
              />
              {draft.dueDate && (
                <Button
                  type="button"
                  variant="linkMuted"
                  onClick={() => set("dueDate", null)}
                  className="min-h-11 self-start sm:min-h-0"
                >
                  Clear
                </Button>
              )}
            </div>
          )}
        />

        {sprints.length > 0 && (
          <ComboboxRow
            label="Sprint"
            touch={touch}
            value={draft.sprint || ""}
            options={selectableSprints.map((s) => ({
              value: s._id,
              label: s.status === "active" ? `${s.name} · active` : s.name,
            }))}
            emptyOption="No Sprint (Backlog)"
            onChange={(sprintId) => set("sprint", sprintId || null)}
          >
            {() => (sprint ? sprint.name : <EmptyValue>Backlog</EmptyValue>)}
          </ComboboxRow>
        )}

        <PickerRow
          label="Repeats"
          touch={touch}
          width="w-64"
          value={recurrenceLabel(draft.recurrence) || <EmptyValue>Never</EmptyValue>}
          panel={() => (
            <div className="flex flex-col gap-1">
              <OptionList label="Repeats">
                <OptionItem
                  selected={!draft.recurrence}
                  onClick={() => set("recurrence", null)}
                >
                  Never
                </OptionItem>
                {(Object.keys(RECURRENCE_UNITS) as RecurrenceFrequency[]).map((frequency) => (
                  <OptionItem
                    key={frequency}
                    selected={draft.recurrence?.frequency === frequency}
                    onClick={() =>
                      set("recurrence", {
                        frequency,
                        interval: draft.recurrence?.interval || 1,
                        endDate: draft.recurrence?.endDate ?? null,
                      })
                    }
                  >
                    {frequency}
                  </OptionItem>
                ))}
              </OptionList>
              {draft.recurrence && (
                <>
                  <label className="flex items-center gap-2 px-2.5 text-sm text-text-muted sm:py-2">
                    Every
                    <Input
                      type="number"
                      size="sm"
                      min={1}
                      max={MAX_RECURRENCE_INTERVAL}
                      value={draft.recurrence.interval}
                      onChange={(e) =>
                        set("recurrence", {
                          ...draft.recurrence!,
                          interval: clampInterval(e.target.value),
                        })
                      }
                      wrapperClassName="w-16 shrink-0"
                    />
                    {RECURRENCE_UNITS[draft.recurrence.frequency]}s
                  </label>
                  <label className="flex items-center gap-2 px-2.5 text-sm text-text-muted sm:py-2">
                    Until
                    <Input
                      type="date"
                      size="sm"
                      aria-label="Repeats until"
                      value={draft.recurrence.endDate ?? ""}
                      onChange={(e) =>
                        set("recurrence", {
                          ...draft.recurrence!,
                          endDate: e.target.value || null,
                        })
                      }
                    />
                  </label>
                </>
              )}
            </div>
          )}
        />

      </div>

      {fields.length > 0 && (
        <div className="flex flex-col gap-1">
          <div className="mb-1">
            <SectionLabel>Custom Fields</SectionLabel>
          </div>
          {fields.map((field) => (
            <CustomFieldRow
              key={field._id}
              field={field}
              value={draft.customFieldValues[field._id]}
              touch={touch}
              onChange={(value) =>
                set("customFieldValues", { ...draft.customFieldValues, [field._id]: value })
              }
            />
          ))}
        </div>
      )}

      </fieldset>

      <div className="mt-auto flex flex-col gap-3 border-t border-border pt-4">
        {reporter && (
          <div className="flex items-center gap-2 px-2.5 text-xs text-text-muted">
            <Avatar name={reporter} username={reporterUsername} size={22} />
            Reported by {reporter}
          </div>
        )}
        {canArchive && (
          <Button
            type="button"
            variant="linkMuted"
            onClick={archived ? onRestore : onArchive}
            className={`self-start ${touch ? "min-h-11" : ""}`}
          >
            {archived ? "Restore Task" : "Archive Task"}
          </Button>
        )}
        {canDelete && (
          <Button
            type="button"
            variant="linkDanger"
            onClick={onDelete}
            className={`self-start ${touch ? "min-h-11" : ""}`}
          >
            Delete Task
          </Button>
        )}
      </div>
    </div>
  );
}

interface CustomFieldRowProps {
  field: ApiCustomField;
  value: unknown;
  onChange: (value: unknown) => void;
  touch?: boolean;
}

function CustomFieldRow({ field, value, onChange, touch }: CustomFieldRowProps) {
  const [editing, setEditing] = useState(false);
  const options = orderedOptions(field);
  // The form marked required fields; losing the marker with the form would make a
  // required field indistinguishable from an optional one
  const label = field.required ? `${field.name} *` : field.name;

  if (field.fieldType === "checkbox") {
    return (
      <FieldRow label={label} touch={touch}>
        {/* The row already names the field on its left, so the switch carries the name
            for a screen reader and nothing visible */}
        <Switch
          labelHidden
          label={label}
          checked={!!value}
          onChange={onChange}
        />
      </FieldRow>
    );
  }

  if (field.fieldType === "dropdown" || field.fieldType === "multiselect") {
    const choices = options.map((option) => ({
      value: option.id,
      label: option.value,
      color: option.color,
    }));

    if (field.fieldType === "dropdown") {
      const selected = options.find((o) => o.id === value);
      return (
        <ComboboxRow
          label={label}
          touch={touch}
          value={typeof value === "string" ? value : ""}
          options={choices}
          emptyOption="Empty"
          onChange={onChange}
        >
          {() =>
            selected ? (
              <span
                className="chip chip-custom inline-flex rounded px-2 py-0.5 text-xs"
                style={{ "--chip": selected.color } as CSSProperties}
              >
                {selected.value}
              </span>
            ) : (
              <EmptyValue>Empty</EmptyValue>
            )
          }
        </ComboboxRow>
      );
    }

    const picked = Array.isArray(value) ? (value as string[]) : [];
    return (
      <ComboboxRow
        multiple
        label={label}
        touch={touch}
        align="start"
        value={picked}
        options={choices}
        emptyOption="Clear All"
        onChange={onChange}
      >
        {(selected) =>
          selected.length === 0 ? (
            <EmptyValue>Empty</EmptyValue>
          ) : (
            <span className="flex flex-wrap gap-1.5">
              {selected.map((option) => (
                <span
                  key={option.value}
                  className="chip chip-custom rounded px-2 py-0.5 text-xs"
                  style={{ "--chip": option.color } as CSSProperties}
                >
                  {option.label}
                </span>
              ))}
            </span>
          )
        }
      </ComboboxRow>
    );
  }

  const inputType =
    field.fieldType === "number" ? "number" : field.fieldType === "date" ? "date" : "text";

  // Typed in the row rather than in a popup: there is nothing to choose from, so a panel
  // only put a second box on top of the one you were already looking at. Chromeless until
  // hovered or focused, so a column of values does not read as a column of form fields.
  //
  // Rounded only while it is not being edited. roundForDisplay says never to feed its
  // result back into anything that stores, and an editable control does exactly that —
  // one keystroke on a field holding 1.005 would commit the 1.01 it was showing.
  const shown =
    value === undefined || value === ""
      ? ""
      : field.fieldType === "number" && !editing
        ? String(roundForDisplay(Number(value)))
        : String(value);

  return (
    <FieldRow label={label} touch={touch}>
      <input
        type={inputType}
        aria-label={label}
        value={shown}
        placeholder="Empty"
        onFocus={() => setEditing(true)}
        onBlur={() => setEditing(false)}
        // A number input takes the wheel while focused, so scrolling the rail past a
        // field you had just clicked silently rewrote it
        onWheel={(e) => e.currentTarget.blur()}
        onChange={(e) =>
          onChange(
            field.fieldType === "number"
              ? e.target.value
                ? Number(e.target.value)
                : ""
              : e.target.value,
          )
        }
        className={`focus-ring -mx-2 w-[calc(100%+1rem)] rounded-lg border border-transparent
          bg-transparent px-2 text-sm transition-colors placeholder:text-text-muted
          hover:border-border hover:bg-bg-input focus:border-border focus:bg-bg-input
          ${touch ? "min-h-[36px]" : "py-1"}`}
      />
    </FieldRow>
  );
}
