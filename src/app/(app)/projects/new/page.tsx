"use client";

import { Suspense, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { ProjectWizard } from "@/components/project-wizard/ProjectWizard";
import { AgentSetup } from "@/components/onboarding/AgentSetup";
import { Loading } from "@/components/ui/Spinner";

export default function NewProjectPage() {
  const router = useRouter();
  const { isAdmin, isLoading: authLoading } = useAuth();

  useEffect(() => {
    if (authLoading) return;
    if (!isAdmin) router.replace("/projects");
  }, [isAdmin, authLoading, router]);

  if (authLoading) {
    return <Loading label="Loading the project form" />;
  }
  if (!isAdmin) return null;

  return (
    <Suspense>
      <SetupOrWizard />
    </Suspense>
  );
}

function SetupOrWizard() {
  if (useSearchParams().get("by") === "hand") return <ProjectWizard />;
  return <AgentSetup embedded fallback={<ProjectWizard />} />;
}
