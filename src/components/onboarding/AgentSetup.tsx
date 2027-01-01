"use client";

import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { PageContent } from "@/components/shell/PageContent";
import { PageHeader } from "@/components/shell/PageHeader";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/components/ui/Toast";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { agentSetupComplete, type SetupStep, type SetupStepKey } from "@/lib/agent-setup";
import { projectPath, taskPath } from "@/lib/urls";
import { APP_NAME } from "@/lib/brand";
import type { ApiAgentSetup } from "@/types";
import { Loading } from "@/components/ui/Spinner";

const POLL_MS = 3000;
const SINCE_KEPT_MS = 24 * 60 * 60_000;
export const BY_HAND_HREF = "/projects/new?by=hand";

const TITLES: Record<SetupStepKey, string> = {
  agent: "Your coding agent connected",
  board: "Board created from your repository",
  gates: "Gates chosen with you",
  machine: "This Mac connected",
  task: "First task ready",
};

const sinceKey = (project: string | undefined) => (project ? `agent-setup-since:${project}` : "agent-setup-since");

function readSince(key: string): string | null {
  try {
    const since = localStorage.getItem(key);
    return since && Date.now() - new Date(since).getTime() < SINCE_KEPT_MS ? since : null;
  } catch {
    return null;
  }
}

function keepSince(key: string, since: string | null) {
  try {
    if (since) localStorage.setItem(key, since);
    else localStorage.removeItem(key);
  } catch {
    /* a private window keeps nothing; the screen still works for this visit */
  }
}

interface Props {
  /** An existing board, by key or id; absent, the coding agent creates a new one */
  project?: string;
  /** Inside the app's own frame, which already carries the logo */
  embedded?: boolean;
  /** Shown instead once the screen is no longer offered to this person */
  fallback?: ReactNode;
}

export function AgentSetup({ project, embedded = false, fallback }: Props) {
  const api = useApi();
  const { user } = useAuth();
  const { toast } = useToast();
  const router = useRouter();
  const [setup, setSetup] = useState<ApiAgentSetup | null>(null);
  const [arrival, setArrival] = useState<Pick<ApiAgentSetup, "offered" | "prompt" | "machineConnected"> | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [running, setRunning] = useState(false);
  const since = useRef<string | null>(null);
  const storageKey = sinceKey(project);

  const load = useCallback(async () => {
    try {
      const query = new URLSearchParams();
      if (project) query.set("project", project);
      if (since.current) query.set("since", since.current);
      const suffix = query.toString() ? `?${query}` : "";
      const next: ApiAgentSetup = await api.get(`/api/onboarding/agent-setup${suffix}`);
      if (!since.current) {
        since.current = next.since;
        keepSince(storageKey, next.since);
      }
      setSetup(next);
      setArrival((first) => first ?? { offered: next.offered, prompt: next.prompt, machineConnected: next.machineConnected });
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not read the setup");
    }
  }, [api, project, storageKey]);

  useEffect(() => {
    since.current = readSince(storageKey);
    load();
  }, [load, storageKey]);

  const showFallback = fallback !== undefined && arrival?.offered === false;
  const complete = setup ? agentSetupComplete(setup.steps) : false;
  const polling = setup !== null && !showFallback;
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => {
      if (!document.hidden) load();
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [polling, load]);

  if (fallback !== undefined && setup === null) {
    if (error) return <>{fallback}</>;
    return <Loading label="Loading the setup" />;
  }
  if (showFallback) return <>{fallback}</>;

  async function copy() {
    if (!setup) return;
    try {
      await navigator.clipboard.writeText(arrival?.prompt ?? setup.prompt);
      setCopied(true);
    } catch {
      toast("Could not copy. Select the prompt and copy it instead.", "error");
    }
  }

  async function run() {
    const target = setup?.run;
    if (!target || !user) return;
    if (!target.status) {
      toast("This board has no column for approved work, so nothing would take the task.", "error");
      return;
    }
    setRunning(true);
    try {
      await api.put(`/api/projects/${target.projectId}/tasks/${target.taskId}`, {
        agent: target.agentId,
        assignee: user.username,
        status: target.status,
      });
      keepSince(storageKey, null);
      router.push(taskPath(target.projectKey, target.taskNumber));
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not hand the task over", "error");
      setRunning(false);
    }
  }

  const forBoard = setup?.variant === "board" || (!setup && !!project);
  const boardKey = setup?.projectKey ?? null;
  const asksForTask = setup?.steps.some((step) => step.key === "task") ?? true;

  const title = forBoard
    ? `Let Your Coding Agent Connect This Mac${boardKey ? ` to ${boardKey}` : ""}`
    : "Let Your Coding Agent Set This Up";
  const body = (
    <>
      <p className="max-w-3xl text-sm text-text-muted">
        {forBoard
          ? "Open your coding agent in a checkout of this board's repository, and paste this prompt. It installs the Board Planner skill, connects to the board and connects this Mac. You watch it here."
          : "Open your coding agent in the repository you want on a board, and paste this prompt. It installs the Board Planner skill, creates the board and connects this Mac. You watch it here."}
      </p>

      {!forBoard && user && user.role !== "admin" && (
        <p className="mt-6 rounded-lg border border-border bg-bg-card p-3 text-sm text-text-muted">
          This screen walks an instance admin through creating a board. If you were added to an existing board, connect
          this Mac under{" "}
          <Link href="/settings/machines" className="text-primary underline">
            Settings → Machines
          </Link>
          {" "}instead.
        </p>
      )}

      {error && (
        <p role="alert" className="mt-6 rounded-lg border border-danger/40 bg-danger/10 p-3 text-sm text-danger">
          {error}
        </p>
      )}

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <section className="min-w-0 rounded-xl border border-border bg-bg-card p-5" aria-labelledby="prompt-title">
          <div className="flex items-center gap-3">
            <h2 id="prompt-title" className="flex-1 text-title-sm text-text">
              Paste Into Your Coding Agent
            </h2>
            <Button onClick={copy} disabled={!setup} data-testid="copy-prompt">
              {copied ? "Copied" : "Copy Prompt"}
            </Button>
          </div>
          <pre
            data-testid="setup-prompt"
            className="mt-4 whitespace-pre-wrap break-words rounded-lg border border-border bg-bg p-4 font-mono text-xs leading-relaxed text-text"
          >
            {arrival?.prompt ?? "Loading…"}
          </pre>
          <p className="mt-3 text-xs text-text-muted">
            {arrival && !arrival.machineConnected && "The approval of this Mac stays yours: the agent prints a link, and you approve it in the browser. "}
            {forBoard ? (
              boardKey && (
                <Link href={projectPath(boardKey)} className="text-primary underline" data-testid="setup-skip">
                  Open the Board Instead
                </Link>
              )
            ) : (
              <Link href={BY_HAND_HREF} className="text-primary underline" data-testid="setup-by-hand">
                Set It Up by Hand Instead
              </Link>
            )}
          </p>
        </section>

        <section
          className="min-w-0 self-start rounded-xl border border-border bg-bg-card p-5"
          aria-labelledby="progress-title"
          aria-live="polite"
        >
          <h2 id="progress-title" className="text-title-sm text-text">
            What Your Agent Has Done
          </h2>
          <ol className="mt-3">
            {(setup?.steps ?? []).map((step) => (
              <StepRow key={step.key} step={step} />
            ))}
          </ol>
          {setup && complete && setup.needsAgent && setup.projectKey && (
            <p className="mt-4 text-sm text-text-muted" data-testid="setup-needs-agent">
              {setup.projectKey} has no default agent, so nothing can run its first task yet.{" "}
              {setup.needsAgent.maySetDefault && (
                <>
                  <Link href={`${projectPath(setup.projectKey)}/settings?section=workers`} className="text-primary underline">
                    Set a Default Agent
                  </Link>
                  , or choose one for the task alone:{" "}
                </>
              )}
              {!setup.needsAgent.maySetDefault && "Choose one on the task: "}
              <Link href={taskPath(setup.projectKey, setup.needsAgent.taskNumber)} className="text-primary underline">
                Open {setup.projectKey}-{setup.needsAgent.taskNumber}
              </Link>
            </p>
          )}
          {setup && complete && !setup.run && !setup.needsAgent && !running && setup.projectKey && (
            <p className="mt-4 text-sm text-text-muted" data-testid="setup-finished">
              {asksForTask ? "Its first task is no longer waiting to start." : `${setup.projectKey}'s tasks can run on this Mac now.`}{" "}
              <Link href={projectPath(setup.projectKey)} className="text-primary underline">
                Open the Board
              </Link>
            </p>
          )}
          {setup?.run && complete && (
            <Button className="mt-4 w-full" size="lg" onClick={run} disabled={running} data-testid="run-first-task">
              {running ? "Handing it over…" : `Run ${setup.run.projectKey}-${setup.run.taskNumber}`}
            </Button>
          )}
        </section>
      </div>
    </>
  );

  if (embedded) {
    return (
      <div data-testid="agent-setup">
        <PageHeader title={title} />
        <PageContent width="default">{body}</PageContent>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6" data-testid="agent-setup">
      <div className="mb-8 flex items-center gap-2">
        <Image src="/logo.svg" alt="" width={24} height={24} />
        <span className="text-sm font-semibold text-text">{APP_NAME}</span>
      </div>
      <h1 className="mb-2 text-title-xl text-text">{title}</h1>
      {body}
    </div>
  );
}

function StepRow({ step }: { step: SetupStep }) {
  return (
    <li className="flex items-start gap-3 border-t border-border py-3 first:border-t-0" data-testid={`setup-step-${step.key}`} data-state={step.state}>
      <span aria-hidden className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs">
        {step.state === "done" ? (
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-success/15 text-success">✓</span>
        ) : step.state === "waiting" ? (
          <span className="h-2 w-2 animate-pulse rounded-full bg-primary" />
        ) : (
          <span className="h-5 w-5 rounded-full border border-dashed border-border" />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className={`block text-sm ${step.state === "todo" ? "text-text-muted" : "text-text"}`}>
          {TITLES[step.key]}
          <span className="sr-only">: {step.state === "done" ? "done" : step.state === "waiting" ? "in progress" : "not yet"}</span>
        </span>
        {step.detail &&
          (step.href && step.linkText ? (
            <LinkedDetail detail={step.detail} href={step.href} linkText={step.linkText} />
          ) : step.href ? (
            <Link href={step.href} className="block break-words text-xs text-primary hover:underline">
              {step.detail}
            </Link>
          ) : (
            <span className={`block break-words text-xs ${step.state === "waiting" ? "text-primary" : "text-text-muted"}`}>
              {step.detail}
            </span>
          ))}
      </span>
    </li>
  );
}

function LinkedDetail({ detail, href, linkText }: { detail: string; href: string; linkText: string }) {
  const at = detail.lastIndexOf(linkText);
  return (
    <span className="block break-words text-xs text-primary">
      {detail.slice(0, at)}
      <Link href={href} className="font-medium underline">
        {linkText}
      </Link>
      {detail.slice(at + linkText.length)}
    </span>
  );
}
