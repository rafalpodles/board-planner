"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { DEFAULT_PROJECT_ICON } from "@/types";
import { Button } from "@/components/ui/Button";
import { useAuth } from "@/hooks/use-auth";
import { useProjects } from "@/hooks/use-projects";
import { projectPath } from "@/lib/urls";
import { PageHeader } from "@/components/shell/PageHeader";
import { PageContent } from "@/components/shell/PageContent";
import { EmptyState } from "@/components/settings/SettingsCard";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { AgentSetup } from "@/components/onboarding/AgentSetup";
import { Loading } from "@/components/ui/Spinner";

export default function ProjectsPage() {
  const { projects, isLoading: loading, loadFailed, retrying, reload } = useProjects();
  const { isAdmin } = useAuth();
  const [setupFirst, setSetupFirst] = useState<boolean | null>(null);

  useEffect(() => {
    if (loading || setupFirst !== null) return;
    setSetupFirst(!loadFailed && isAdmin && projects.length === 0);
  }, [loading, loadFailed, isAdmin, projects.length, setupFirst]);

  if (loading || setupFirst === null) {
    return <Loading label="Loading projects" />;
  }

  const list = (
    <>
      <PageHeader
        title="Projects"
        subtitle={
          loadFailed
            ? undefined
            : projects.length === 1
              ? "1 project"
              : `${projects.length} projects`
        }
        actions={
          isAdmin ? (
            <>
              <Link href="/projects/import">
                <Button size="sm" variant="secondary">
                  Import
                </Button>
              </Link>
              <Link href="/projects/new">
                <Button size="sm">New Project</Button>
              </Link>
            </>
          ) : undefined
        }
      />

      <PageContent width="default">
        {loadFailed ? (
          <LoadFailed
            message="Your boards could not be loaded."
            onRetry={reload}
            busy={retrying}
            testId="projects-load-failed"
          />
        ) : projects.length === 0 && !isAdmin ? (
          <NotOnAnyBoard />
        ) : projects.length === 0 ? (
          <EmptyState
            page
            action={
              <Link href="/projects/new">
                <Button>Create Your First Project</Button>
              </Link>
            }
          >
            No projects yet
          </EmptyState>
        ) : (
          <div className="@container">
            <div className="grid grid-cols-1 gap-4 @lg:grid-cols-2 @3xl:grid-cols-3">
              {projects.map((project) => (
                <Link
                  key={project._id}
                  href={projectPath(project.key)}
                  className="rounded-xl border border-border bg-bg-card p-4 cursor-pointer hover:border-primary/50 transition-colors block"
                >
                  <div className="flex items-start justify-between gap-2 mb-2">
                    <h2 className="text-title-md flex items-center gap-2 min-w-0">
                      <span
                        className="text-xl leading-none shrink-0"
                        aria-hidden="true"
                      >
                        {project.icon || DEFAULT_PROJECT_ICON}
                      </span>
                      <span className="truncate">{project.name}</span>
                    </h2>
                    <span className="text-xs font-mono bg-bg-input px-2 py-1 rounded shrink-0">
                      {project.key}
                    </span>
                  </div>
                  {project.description && (
                    <p className="text-sm text-text-muted line-clamp-2">
                      {project.description}
                    </p>
                  )}
                </Link>
              ))}
            </div>
          </div>
        )}
      </PageContent>
    </>
  );

  return setupFirst ? <AgentSetup embedded fallback={list} /> : list;
}

function NotOnAnyBoard() {
  return (
    <div className="mx-auto max-w-md py-12 text-center text-text-muted" data-testid="not-on-any-board">
      <p className="font-medium text-text">You are not on any board yet.</p>
    </div>
  );
}
