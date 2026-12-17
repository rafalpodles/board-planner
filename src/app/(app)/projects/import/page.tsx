"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { PageHeader } from "@/components/shell/PageHeader";
import { ProjectImport } from "@/components/project-import/ProjectImport";

export default function ImportProjectPage() {
  const router = useRouter();
  const { isAdmin, isLoading } = useAuth();

  useEffect(() => {
    if (!isLoading && !isAdmin) router.replace("/projects");
  }, [isAdmin, isLoading, router]);

  if (isLoading || !isAdmin) return null;

  return (
    <div>
      <PageHeader title="Import a project" subtitle="From a Board Planner project export" />
      <div className="max-w-3xl pb-12">
        <ProjectImport />
      </div>
    </div>
  );
}
