"use client";

import { useState } from "react";
import { ApiProject, ApiSprint } from "@/types";
import { creationRights, holds } from "@/lib/permissions";
import { TaskForm } from "@/components/tasks/TaskForm";
import { Modal } from "@/components/ui/Modal";
import { ALL_TASKS, sprintDefaultForNewTask } from "@/lib/sprint-scope";

interface NewTaskModalProps {
  projectId: string;
  project: ApiProject;
  sprints: ApiSprint[];
  scope: string | null;
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
}

export function NewTaskModal({
  projectId,
  project,
  sprints,
  scope,
  open,
  onClose,
  onSaved,
}: NewTaskModalProps) {
  const [saving, setSaving] = useState(false);
  const rights = creationRights(project.permissions ?? []);

  return (
    <Modal open={open} onClose={onClose} closeDisabled={saving} title="New Task" size="lg">
      <TaskForm
        projectId={projectId}
        projectKey={project.key}
        categories={(project.categories || []).map((c) => c.name)}
        columns={project.columns || []}
        taskTemplates={project.taskTemplates || []}
        sprints={sprints}
        defaultSprint={sprintDefaultForNewTask(scope ?? ALL_TASKS)}
        customFields={project.customFields || []}
        onSaved={onSaved}
        onCancel={onClose}
        onBusyChange={setSaving}
        mayPlace={rights.place}
        mayAssign={rights.assign}
        mayOverride={holds(project, "column.override")}
      />
    </Modal>
  );
}
