"use client";

import { useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { ApiProject, ApiTask } from "@/types";
import { useCanonicalUrl } from "@/hooks/use-canonical-url";
import { projectPath } from "@/lib/urls";
import { TaskDetail } from "@/components/tasks/TaskDetail";
import { useDeclareTaskPage } from "@/hooks/use-open-task";

export default function TaskDetailPage() {
  const { projectId, taskId } = useParams<{ projectId: string; taskId: string }>();
  const router = useRouter();
  const [loaded, setLoaded] = useState<{ task: ApiTask; project: ApiProject } | null>(null);

  useCanonicalUrl(loaded?.project.key, loaded?.task.taskNumber);
  useDeclareTaskPage();

  // The same card the intercepting modal draws, so both routes render one view.
  // `flex-1 min-h-0`: the card takes the height <main> has and the task scrolls inside the
  // card, which is what holds the header still. <main> is left with nothing to scroll, so
  // there is no page-level overscroll to drag the header either.
  return (
    <div
      className="flex min-h-0 max-w-[1240px] flex-1 flex-col overflow-clip border-border bg-bg-card
        max-md:-mx-2 max-md:-my-2 md:mx-auto md:w-full md:rounded-2xl md:border"
    >
      <TaskDetail
        projectId={projectId}
        taskId={taskId}
        onClose={() => router.push(projectPath(projectId))}
        onLoaded={(task, project) => setLoaded({ task, project })}
      />
    </div>
  );
}
