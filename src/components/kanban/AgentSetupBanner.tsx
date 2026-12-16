"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { holds } from "@/lib/permissions";
import { agentSetupHref } from "@/lib/agent-setup";
import { useApi } from "@/hooks/use-api";
import type { ApiAgentSetup, ApiProject } from "@/types";

/** An empty board whose owner has no machine for it yet: the way to both is one prompt */
export function AgentSetupBanner({ project, looksEmpty }: { project: ApiProject; looksEmpty: boolean }) {
  const api = useApi();
  const [shown, setShown] = useState(false);
  const asks = looksEmpty && holds(project, "worker.manage");

  useEffect(() => {
    if (!asks) {
      setShown(false);
      return;
    }
    let live = true;
    api
      .get(`/api/onboarding/agent-setup?project=${encodeURIComponent(project._id)}`)
      .then((setup: ApiAgentSetup) => {
        if (!live) return;
        const machine = setup.steps.find((step) => step.key === "machine");
        const empty = setup.steps.some((step) => step.key === "task");
        setShown(setup.offered && empty && machine?.state !== "done");
      })
      .catch(() => {
        if (live) setShown(false);
      });
    return () => {
      live = false;
    };
  }, [api, asks, project._id]);

  if (!shown) return null;
  return (
    <div
      role="status"
      data-testid="agent-setup-banner"
      className="mx-3 mt-3 sm:mx-6 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-primary/40 bg-primary/10 px-3 py-2 text-sm"
    >
      <span>No machine runs this board yet. Your coding agent can connect this Mac and add a first task.</span>
      <Link href={agentSetupHref(project.key)} className="focus-ring shrink-0 rounded font-medium text-primary underline">
        Set up with your coding agent
      </Link>
    </div>
  );
}
