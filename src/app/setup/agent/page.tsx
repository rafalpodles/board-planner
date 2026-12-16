"use client";

import { Suspense, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { AuthGuard } from "@/components/AuthGuard";
import { AgentSetup } from "@/components/onboarding/AgentSetup";
import { projectPath } from "@/lib/urls";

export default function AgentSetupPage() {
  return (
    <AuthGuard>
      <Suspense>
        <AgentSetupFromQuery />
      </Suspense>
    </AuthGuard>
  );
}

function AgentSetupFromQuery() {
  const params = useSearchParams();
  const project = params.get("project") || undefined;
  const firstVisit = params.get("first") === "1";
  return (
    <AgentSetup
      key={project ?? ""}
      project={project}
      fallback={project && firstVisit ? <GoToBoard project={project} /> : undefined}
    />
  );
}

function GoToBoard({ project }: { project: string }) {
  const router = useRouter();
  useEffect(() => {
    router.replace(projectPath(project));
  }, [router, project]);
  return null;
}
