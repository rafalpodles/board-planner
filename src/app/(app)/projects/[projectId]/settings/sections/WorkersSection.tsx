"use client";

import { holds } from "@/lib/permissions";
import { useEffect, useId, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useDraft } from "@/hooks/use-draft";
import { useToast } from "@/components/ui/Toast";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Switch } from "@/components/ui/Switch";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { AgentPerformanceCard } from "@/components/settings/AgentPerformanceCard";
import { useDirtyGroup } from "@/components/settings/settings-context";
import {
  GATE_COMMAND_FIELDS,
  gateFieldProblem,
  POLICY_FIELD_LABELS,
  PROJECT_POLICY_DEFAULTS,
  PROJECT_POLICY_FIELDS_MOVED_TO_BLOCKS,
  type ProjectPolicyField,
} from "@/lib/worker-policy";
import { whyNoFollowUp } from "@/lib/follow-up";
import { projectRemotes, sameRepo } from "@/lib/repo-match";
import { ApiAgentRun, ApiProject, ApiWorker } from "@/types";
import { SectionProps } from "./types";
import { COST_PLUS_NOTE, costLabel, endedBadly, endState, repairsLabel, skillsLabel } from "@/lib/run-outcome";
import Link from "next/link";
import { agentSetupHref } from "@/lib/agent-setup";
import { useStore } from "@/app/(app)/agents/store";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { isWorkerLockedByInstance } from "@/lib/worker-gate";
import { bindingErrorFor, describeBindingError } from "@/lib/binding-error";
import { HELD_BY_PLAN } from "@/lib/machine-limit-copy";
import { UpgradeLink } from "@/components/settings/UpgradeLink";

function sentence(clause: string): string {
  return clause.charAt(0).toUpperCase() + clause.slice(1);
}

const NUMBER_FIELDS = new Set(["taskTimeoutMs", "runCeilingMs", "maxDiffLines", "maxDiffFiles"]);

type PolicyValue = string | number | boolean;
type Draft = Record<string, PolicyValue>;

// Moved onto the block that does the thing: size thresholds are the Size gate's, review is the
// Reviewed gate's presence and parameters, and the models belong to the step that calls them.
const MOVED_TO_BLOCKS = new Set([
  "autoMerge",
  "reviewGate",
  ...PROJECT_POLICY_FIELDS_MOVED_TO_BLOCKS,
]);

const FIELDS = Object.keys(PROJECT_POLICY_DEFAULTS).filter((f) => !MOVED_TO_BLOCKS.has(f));
const isCommand = (field: string) => (GATE_COMMAND_FIELDS as readonly string[]).includes(field);
const isGateField = (field: string) => isCommand(field) || field === "workingDirectory";

// Once the project has left npm a blank command is no command, which is fine for one of Install and
// Build and fails the run for the other cases, so the row says which
function blankMeans(field: string, draft: Draft): string {
  if (field === "testCommand") return "needed by the Tests pass gate";
  const partner = field === "installCommand" ? "buildCommand" : "installCommand";
  return String(draft[partner]).trim() ? "none" : "needed by the Builds gate";
}
const PLACEHOLDERS: Record<string, string> = {
  installCommand: "npm ci",
  buildCommand: "npm run build",
  testCommand: "npm test",
  workingDirectory: "the repository's root",
};
const DEFAULTS = PROJECT_POLICY_DEFAULTS as unknown as Record<string, PolicyValue>;

// An inherited field shows the default rather than the stored copy of it: the two diverge once a
// default changes, and the default is what a worker will actually run under.
function draftFrom(project: ApiProject): Draft {
  const stored = (project.worker?.policy ?? {}) as unknown as Record<string, PolicyValue>;
  const pinned = new Set(project.worker?.policyOverrides ?? []);
  const draft: Draft = {
    enabled: !!project.worker?.enabled,
    lockedByInstance: isWorkerLockedByInstance(project.worker),
  };
  for (const field of FIELDS) draft[field] = pinned.has(field) ? stored[field] : DEFAULTS[field];
  return draft;
}

export function WorkersSection({ projectId, project, replaceProject, isAdmin }: SectionProps) {
  // A <p> beside a control is not its name (BP-498)
  // One useId for the whole policy list; the field name makes each row's id unique
  const policyFieldId = useId();
  const gateHintId = useId();
  const store = useStore();
  const agentApi = useApi();
  const defaultAgent = useDraft({ agentId: String(project.worker?.agent ?? "") });
  const agentsRead = !store.loading && !store.failed;
  const offeredDefaults = store.allAgents.filter(
    (a) => a.scope !== "user" && (a.scope !== "project" || a.projectId === String(project._id))
  );
  const chosenAgentUnlisted =
    !!defaultAgent.value.agentId && !offeredDefaults.some((a) => a._id === defaultAgent.value.agentId);
  const [runs, setRuns] = useState<ApiAgentRun[]>([]);

  useEffect(() => {
    agentApi
      .get(`/api/projects/${projectId}/runs?limit=10`)
      .then((r) => setRuns(Array.isArray(r) ? (r as ApiAgentRun[]) : []))
      .catch(() => setRuns([]));
  }, [agentApi, projectId]);

  const api = useApi();
  const { toast } = useToast();

  useDirtyGroup(
    {
      id: "workers-agent",
      section: "workers",
      label: "Workers · Default Agent",
      count: defaultAgent.count,
    },
    {
      save: async () => {
        const { agentId } = defaultAgent.value;
        try {
          await agentApi.put(`/api/projects/${projectId}/agent`, { agentId });
          defaultAgent.rebase({ agentId });
        } catch (error) {
          // The server's refusals are specific — which board the agent belongs to, or that it has
          // nothing in it yet — so they are shown as they are, and the choice stays to retry
          toast(error instanceof Error ? error.message : "Could not set the default agent", "error");
        }
      },
      discard: defaultAgent.discard,
    }
  );

  const [workers, setWorkers] = useState<ApiWorker[] | null>(null);
  const draft = useDraft<Draft>(draftFrom(project));
  // Un-pinning is intent, not a value, so it cannot live in the draft's diff: a field reset to the
  // default is byte-identical to one that was already inheriting it.
  const [unpinned, setUnpinned] = useState<Set<string>>(new Set());

  // Board sets it too, beside the rules of a done column
  const storedBranch = draftFrom(project).baseBranch;
  useEffect(() => {
    if (draft.baseline.baseBranch === storedBranch) return;
    if (!draft.isDirty("baseBranch")) draft.set("baseBranch", storedBranch);
    draft.rebase((prev) => ({ ...prev, baseBranch: storedBranch }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storedBranch]);
  const pinned = new Set(project.worker?.policyOverrides ?? []);

  const wanted = projectRemotes(project);
  // Any command at all and the gates stop using npm, so a blank one is no command rather than npm's
  const leftNpm = GATE_COMMAND_FIELDS.some((field) => String(draft.value[field]).trim() !== "");

  useEffect(() => {
    if (!isAdmin) return;
    api
      .get("/api/admin/workers")
      .then(setWorkers)
      .catch(() => setWorkers([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdmin]);

  async function save(): Promise<void> {
    // The row already says what is wrong, and the toast goes away
    const problem = FIELDS.map((field) => (isGateField(field) ? gateFieldProblem(field, String(draft.value[field])) : null)).find(Boolean);
    if (problem) {
      toast(problem, "error");
      return;
    }
    const policy: Record<string, PolicyValue> = {};
    for (const field of draft.dirtyKeys) {
      const name = String(field);
      if (name === "enabled" || name === "lockedByInstance" || unpinned.has(name)) continue;
      policy[name] = draft.value[name];
    }

    const patch: Record<string, unknown> = {};
    if (draft.isDirty("enabled")) patch.enabled = draft.value.enabled;
    if (draft.isDirty("lockedByInstance")) patch.lockedByInstance = draft.value.lockedByInstance;
    if (Object.keys(policy).length > 0) patch.policy = policy;
    if (unpinned.size > 0) patch.reset = [...unpinned];
    if (Object.keys(patch).length === 0) return;

    try {
      const updated: ApiProject = await api.put(`/api/projects/${projectId}`, { worker: patch });
      replaceProject(updated);
      draft.commit(draftFrom(updated));
      setUnpinned(new Set());
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not save worker settings", "error");
    }
  }

  useDirtyGroup(
    {
      id: "workers",
      section: "workers",
      label: "Workers",
      count:
        draft.count + [...unpinned].filter((f) => !draft.dirtyKeys.includes(f)).length,
    },
    {
      save,
      discard: () => {
        draft.discard();
        setUnpinned(new Set());
      },
    }
  );

  function resetField(field: string): void {
    draft.set(field, DEFAULTS[field]);
    setUnpinned((prev) => new Set(prev).add(field));
  }

  // Editing pins the field again, so a reset followed by a change does not send both
  function editField(field: string, value: PolicyValue): void {
    draft.set(field, value);
    setUnpinned((prev) => {
      if (!prev.has(field)) return prev;
      const next = new Set(prev);
      next.delete(field);
      return next;
    });
  }

  // Which machines could serve this project. A worker offers a checkout; the operator granted it
  // locally in repos.json, and no path is ever set from here.
  const offering = (workers ?? []).filter((w) =>
    (w.repos ?? []).some((r) => wanted.some((candidate) => sameRepo(candidate, r.remote)))
  );

  const canEdit = holds(project, "worker.manage");
  const locked = isWorkerLockedByInstance(project.worker);
  const followsUp = store.allAgents.some((a) => a.followUp && (a.scope !== "project" || a.projectId === String(project._id)));
  const noFollowUp = followsUp ? whyNoFollowUp(project, project.githubTokenSet) : "";

  return (
    <div className="space-y-6">
      {locked && (
        <div
          data-testid="workers-locked"
          className="flex gap-3 rounded-xl border border-danger/40 bg-danger/10 px-4 py-3 text-sm"
        >
          <span aria-hidden="true">⛔</span>
          <p>
            <strong className="font-semibold">An admin has locked workers off.</strong> No
            machine runs this project, and the switch below cannot override it.
          </p>
        </div>
      )}
      {isAdmin && (
        <SettingsCard title="Admin Lock" instanceScoped>
          <Switch
            checked={!!draft.value.lockedByInstance}
            onChange={(v) => draft.set("lockedByInstance", v)}
            label="Lock Workers Off for This Project"
            hint="Wins over the project owner's switch below."
          />
        </SettingsCard>
      )}
      <SettingsCard
        title="Autonomous Workers"
        description="A worker claims approved tasks, runs the coding agent in its own checkout, and opens a pull request. Nothing runs until you enable it here."
      >
        {!project.repositoryUrl ? (
          <p className="text-sm text-danger">
            This project names no repository, so no machine can be matched to it. Set the GitHub or
            GitLab repository under Integrations first, or{" "}
            <Link href={agentSetupHref(project.key)} className="font-medium underline" data-testid="workers-agent-setup">
              let your coding agent name it and connect a Mac
            </Link>
            .
          </p>
        ) : (
          <>
            <Switch
              checked={!!draft.value.enabled}
              disabled={!canEdit || (locked && !isAdmin && !project.worker?.enabled)}
              onChange={(v) => draft.set("enabled", v)}
              label="Let Workers Run Tasks for This Project"
              hint="A task goes to the machine of the person it is assigned to, once it names an agent."
            />
            {noFollowUp && (
              <p className="mt-3 text-sm text-warning" data-testid="workers-no-follow-up">
                Failed CI is not sent back: {noFollowUp}.
              </p>
            )}
            <p className="mt-3 text-sm text-text-muted">
              Your coding agent can connect a Mac to this board from one prompt.{" "}
              <Link href={agentSetupHref(project.key)} className="font-medium underline" data-testid="workers-agent-setup">
                Set Up with Your Coding Agent
              </Link>
            </p>

            {isAdmin && (
              <div className="mt-4">
                <p className="text-sm font-medium mb-2">Machines Offering This Repository</p>
                {workers === null ? (
                  <p className="text-sm text-text-muted">Loading…</p>
                ) : offering.length === 0 ? (
                  <p className="text-sm text-text-muted">
                    None yet. A machine appears here once its worker reports a checkout of{" "}
                    <code className="text-text">{project.repositoryUrl}</code>,
                    granted locally in <code className="text-text">repos.json</code> on that machine,
                    never set from here.
                  </p>
                ) : (
                  <ul className="border border-border rounded-lg divide-y divide-border">
                    {offering.map((w) => {
                      const state = w.condition?.state ?? (w.stale ? "stale" : "live");
                      const quiet = state === "disabled" || state === "stale" || state === "held";
                      const refused = quiet ? "" : bindingErrorFor(w.bindingError, String(project._id));
                      const halted = state === "paused" || state === "stopped" ? state : "";
                      const label =
                        state === "disabled"
                          ? "switched off"
                          : state === "stale"
                            ? "not reporting"
                            : state === "held"
                              ? "waiting: the Free plan runs one machine"
                              : halted ||
                              (state === "failing"
                                ? "not taking work: a check is failing"
                                : refused
                                  ? "cannot use its checkout"
                                  : "live");
                      const tone = halted || state === "held" ? "text-warning" : label === "live" ? "text-success" : "text-danger";
                      return (
                        <li
                          key={w._id}
                          data-testid="offering-machine"
                          className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm"
                        >
                          <span className="font-medium">{w.name}</span>
                          <span className="text-text-muted">{w.host}</span>
                          <span data-testid="offering-machine-state" className={`ml-auto text-xs ${tone}`}>
                            {label}
                          </span>
                          {refused && (
                            <p
                              data-testid="offering-machine-error"
                              className="basis-full text-xs text-danger break-words"
                              title={refused}
                            >
                              {sentence(describeBindingError(refused))}
                            </p>
                          )}
                          {state === "held" && (
                            <p data-testid="offering-machine-held" className="basis-full text-xs text-text-muted">
                              {HELD_BY_PLAN} <UpgradeLink />
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </>
        )}
      </SettingsCard>

      <SettingsCard
        title="How Work Is Done Here"
        description="These describe this repository, so every machine serving it runs under the same values. A field you have not set follows the default."
      >
        <p className="mb-3 text-xs text-text-muted">
          Diff limits, review, merging and the models moved to the{" "}
          <Link href="/agents" className="text-primary underline">
            steps and gates
          </Link>{" "}
          that do them.
        </p>
        <div className="space-y-3">
          {FIELDS.map((field) => {
            const value = draft.value[field];
            const label = POLICY_FIELD_LABELS[field as ProjectPolicyField];
            const fieldId = `${policyFieldId}-${field}`;
            // What the row will mean once saved, not what is stored right now
            const inherits = unpinned.has(field) || (!pinned.has(field) && !draft.isDirty(field));
            return (
              <div key={field} className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
                {/* A boolean carries its own label, so the shared one would say it twice */}
                {typeof value !== "boolean" && (
                  <label htmlFor={fieldId} className="text-sm sm:w-52 sm:shrink-0">
                    {label}
                  </label>
                )}
                {typeof value === "boolean" ? (
                  <Switch
                    checked={value}
                    disabled={!canEdit}
                    onChange={(v) => editField(field, v)}
                    label={label}
                  />
                ) : (
                  <Input
                    // Controlled: an uncontrolled input keeps showing the old number after a reset
                    // or a discard, under a label that has already changed
                    id={fieldId}
                    value={String(value)}
                    placeholder={leftNpm && isCommand(field) ? blankMeans(field, draft.value) : PLACEHOLDERS[field]}
                    className={isGateField(field) ? "font-mono text-sm" : undefined}
                    error={isGateField(field) ? (gateFieldProblem(field, String(value)) ?? undefined) : undefined}
                    aria-describedby={isGateField(field) ? gateHintId : undefined}
                    maxLength={isCommand(field) ? 500 : field === "workingDirectory" ? 255 : undefined}
                    autoCapitalize={isGateField(field) ? "none" : undefined}
                    autoCorrect={isGateField(field) ? "off" : undefined}
                    spellCheck={isGateField(field) ? false : undefined}
                    disabled={!canEdit}
                    onChange={(e) =>
                      editField(
                        field,
                        NUMBER_FIELDS.has(field) ? Number(e.target.value) : e.target.value
                      )
                    }
                  />
                )}
                {inherits ? (
                  <span className="text-xs text-text-muted sm:w-24">
                    {leftNpm && isCommand(field) && !String(value).trim() ? "not set" : "default"}
                  </span>
                ) : (
                  <span className="inline-flex sm:w-24">
                    <Button
                      type="button"
                      variant="link"
                      size="sm"
                      disabled={!canEdit}
                      onClick={() => resetField(field)}
                      // One per pinned field, and "set · reset" is the same on every one of them.
                      // `title` is a tooltip, not a name — the aria-label below is what wins, and it
                      // keeps the visible text at the FRONT: WCAG 2.5.3 asks that what a
                      // voice-control user can see is what they can say, so "click set reset" still
                      // reaches this button.
                      aria-label={`set · reset ${label}`}
                      title="Follow the default again"
                    >
                      set · reset
                    </Button>
                  </span>
                )}
              </div>
            );
          })}
        </div>
        <p id={gateHintId} className="mt-3 text-xs text-text-muted" data-testid="gate-commands-hint">
          Leave all three commands blank to use npm. Set any one and npm stops: the Builds gate then
          needs an install or build command, and Tests pass a test command. One command each, with no
          quotes, && or |: for more, run a script such as ./ci/test.sh. They run in the working
          directory with the network on, and cannot read the home folder of the machine they run on.
        </p>
      </SettingsCard>

      <SettingsCard
        title="Agent"
        description="Offered first when somebody picks the agent for a task here. It runs nothing by itself; a task with no agent chosen is one a person is doing."
      >
        <div className="max-w-md">
          <Select
            label="Default Agent"
            dirty={defaultAgent.count > 0}
            value={defaultAgent.value.agentId}
            disabled={!canEdit || !agentsRead}
            aria-busy={store.loading || undefined}
            onChange={(e) => defaultAgent.set("agentId", e.target.value)}
            options={[
              { value: "", label: "No default: the task picker starts empty" },
              ...(chosenAgentUnlisted
                ? [
                    {
                      value: defaultAgent.value.agentId,
                      label: store.failed
                        ? "An agent: the list could not be loaded"
                        : store.loading
                          ? "Loading…"
                          : "An agent this board no longer offers",
                    },
                  ]
                : []),
              ...offeredDefaults.map((a) => ({ value: a._id, label: a.name })),
            ]}
          />
          {store.failed && (
            <LoadFailed
              variant="row"
              className="mt-2"
              testId="default-agent-unread"
              message="The agents could not be loaded, so the default cannot be changed here."
              onRetry={store.retry}
              busy={store.loading}
            />
          )}
          <p className="mt-1 text-xs text-text-muted">
            {offeredDefaults.find((a) => a._id === defaultAgent.value.agentId)?.description ?? ""}{" "}
            <Link href="/agents" className="text-primary hover:underline">
              Manage Agents
            </Link>
          </p>
        </div>

        <div className="mt-6">
          <p className="text-sm font-medium mb-2">Recent Runs</p>
          {runs.length === 0 ? (
            <p className="text-xs text-text-muted">Nothing has run yet.</p>
          ) : (
            <div
              role="region"
              aria-label="Recent Runs"
              tabIndex={0}
              className="overflow-x-auto rounded-lg border border-border"
            >
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border bg-bg-input text-xs text-text-muted">
                    <th className="px-3 py-2 text-left font-normal">Task</th>
                    <th className="px-3 py-2 text-left font-normal">Agent</th>
                    <th className="px-3 py-2 text-left font-normal">Outcome</th>
                    <th className="px-3 py-2 text-right font-normal">Took</th>
                    <th className="px-3 py-2 text-right font-normal">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.map((run) => (
                    <tr key={run._id} className="border-b border-border last:border-0">
                      <td className="px-3 py-2">{run.taskKey}</td>
                      <td className="px-3 py-2 text-text-muted">{run.agentName || "-"}</td>
                      <td
                        className={`px-3 py-2 ${endedBadly(run) ? "text-danger" : "text-success"}`}
                      >
                        {endState(run, "project")}
                        {repairsLabel(run) && (
                          <span data-testid="run-repairs" className="mt-0.5 block text-xs text-text-muted">
                            {repairsLabel(run)}
                          </span>
                        )}
                        {/* What the run said on the way out. It was written to the database and
                            rendered nowhere, so the only way to read it was a Mongo shell. */}
                        {run.detail && (
                          <span
                            data-testid="run-detail"
                            className="mt-0.5 block max-h-24 overflow-auto whitespace-pre-wrap break-words text-xs font-normal text-text-muted"
                          >
                            {run.detail}
                          </span>
                        )}
                        {skillsLabel(run) && (
                          <span className="mt-0.5 block text-xs font-normal text-text-muted wrap-anywhere">{skillsLabel(run)}</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right text-text-muted">{run.minutes} min</td>
                      <td className="whitespace-nowrap px-3 py-2 text-right text-text-muted">
                        {costLabel(run)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {runs.some((run) => run.costUsd !== null && run.costComplete === false) && (
            <p className="mt-2 text-xs text-text-muted">{COST_PLUS_NOTE}</p>
          )}
        </div>
      </SettingsCard>

      <AgentPerformanceCard projectId={projectId} />
    </div>
  );
}
