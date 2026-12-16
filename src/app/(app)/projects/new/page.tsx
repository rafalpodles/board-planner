"use client";

import { Suspense, useEffect } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { ProjectWizard } from "@/components/project-wizard/ProjectWizard";
import { AgentSetup } from "@/components/onboarding/AgentSetup";

export default function NewProjectPage() {
  const router = useRouter();
  const { isAdmin, isLoading: authLoading } = useAuth();

  useEffect(() => {
    if (authLoading) return;
    if (!isAdmin) router.replace("/projects");
  }, [isAdmin, authLoading, router]);

  if (authLoading) {
    return (
      <div className="flex justify-center py-12">
        <div className="animate-spin rounded-full h-8 w-8 border-2 border-primary border-t-transparent" />
      </div>
    );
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
