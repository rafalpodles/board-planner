"use client";

import { assigneeOptions } from "@/components/tasks/detail/assignee-display";
import { useState, useCallback, useRef, FormEvent, useEffect, useId, type CSSProperties } from "react";
import { useApi } from "@/hooks/use-api";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { MultiSelect } from "@/components/ui/MultiSelect";
import { Switch } from "@/components/ui/Switch";
import { MarkdownEditor } from "@/components/ui/MarkdownEditor";
import { DuplicatesCheck } from "@/ee/ai/DuplicatesCheck";
import { Button } from "@/components/ui/Button";
import { DialogActions } from "@/components/ui/DialogActions";
import { Checkbox } from "@/components/ui/Checkbox";
import { IconButton } from "@/components/ui/IconButton";
import { X } from "lucide-react";
import { useToast } from "@/components/ui/Toast";
import { RefusedByRules } from "@/components/tasks/RefusedMove";
import { overrideFailed, ruleConflictIn } from "@/lib/move-refusal";
import {
  ApiUserSummary,
  ApiTaskTemplate,
  ApiSprint,
  ApiCustomField,
  RecurrenceFrequency,
  TaskStatus,
  Priority,
  Category,
  ApiProjectColumn,
  RuleConflict,
  PRIORITIES,
  PRIORITY_LABELS,
  CATEGORIES,
} from "@/types";
import { effectiveColumns } from "@/lib/columns";
import { parseChecklistString } from "@/lib/checklist";
import { AI_PROMPT_MAX_LENGTH, TASK_TITLE_MAX_LENGTH } from "@/lib/identifiers";
import { MAX_RECURRENCE_INTERVAL, clampInterval } from "@/lib/recurrence";
import { activeFields, sortedFields, orderedOptions } from "@/lib/custom-fields";
import type { GeneratedTask } from "@/lib/ai";
import { AiKeyUnreadable, AiLocked, AiNeedsKey } from "@/components/AiNeedsKey";
import { AiTag } from "@/components/ui/SourceTag";

/**
 * Creates a task. An existing one is edited in place by the detail view, which owns
 * the autosave — see `detail/useTaskEditor`.
 */
interface TaskFormProps {
  projectId: string;
  projectKey?: string;
  categories?: string[];
  columns?: ApiProjectColumn[];
  taskTemplates?: ApiTaskTemplate[];
  sprints?: ApiSprint[];
  /** Pre-selects a sprint on the new task */
  defaultSprint?: string;
  customFields?: ApiCustomField[];
  onSaved: () => void;
  // When set, the created task is linked as this task's child
  parentTaskId?: string;
  onCancel: () => void;
  /** Told when the create is in flight, so a dialog wrapping this form can refuse to be dismissed
      out from under it — the form is where the typed task lives (BP-565) */
  onBusyChange?: (busy: boolean) => void;
  mayPlace?: boolean;
  mayAssign?: boolean;
  /** Whether the reader may put the task past a column's rules */
  mayOverride?: boolean;
}

export function TaskForm({
  projectId,
  projectKey,
  categories = [],
  columns,
  taskTemplates = [],
  sprints = [],
  defaultSprint = "",
  customFields = [],
  onSaved,
  parentTaskId,
  onCancel,
  onBusyChange,
  mayPlace = true,
  mayAssign = true,
  mayOverride = false,
}: TaskFormProps) {
  const [title, setTitle] = useState("");
  const intervalId = useId();
  const [description, setDescription] = useState("");
  const [duplicateOf, setDuplicateOf] = useState<string[]>([]);
  const [priority, setPriority] = useState<Priority>("medium");
  const [category, setCategory] = useState<Category>(
    categories.includes("user-story") ? "user-story" : categories[0] || "user-story"
  );
  const formColumns = effectiveColumns(columns);
  const [status, setStatus] = useState<TaskStatus>(
    (formColumns.find((c) => c.role === "backlog")?.id ?? formColumns[0].id) as TaskStatus
  );
  const [assignee, setAssignee] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [checklist, setChecklist] = useState<{ text: string; done: boolean }[]>([]);
  const [newChecklistItem, setNewChecklistItem] = useState("");
  const [sprint, setSprint] = useState(defaultSprint || "");
  const [customFieldValues, setCustomFieldValues] = useState<Record<string, unknown>>({});
  const [recurrenceFreq, setRecurrenceFreq] = useState<RecurrenceFrequency | "">("");
  const [recurrenceInterval, setRecurrenceInterval] = useState(1);
  const [recurrenceEnd, setRecurrenceEnd] = useState("");
  const [users, setUsers] = useState<ApiUserSummary[]>([]);
  const [error, setError] = useState("");
  const submitButton = useRef<HTMLButtonElement>(null);
  const [refused, setRefused] = useState<RuleConflict | null>(null);
  const [loading, setLoading] = useState(false);
  const [aiPrompt, setAiPrompt] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [uploads, setUploads] = useState(0);
  const [aiEnabled, setAiEnabled] = useState(false);
  const [aiNeedsPlan, setAiNeedsPlan] = useState(false);
  const [aiKeyUnreadable, setAiKeyUnreadable] = useState(false);
  const [aiLocked, setAiLocked] = useState(false);
  const [aiInsights, setAiInsights] = useState<GeneratedTask | null>(null);
  const api = useApi();
  // What a dialog around this form must not be dismissed during: the create, and an upload whose
  // markdown lands in the description. Both are short and both take the whole typed task with them
  // (BP-565).
  //
  // Deliberately NOT the AI fill. It is an enrichment the reader asked for, it can run for tens of
  // seconds, and nothing can abort it — a dialog locked for that long with no way out is a worse
  // bargain than a fill that lands on a form somebody closed. Its own button already says
  // "Generating…" and refuses a second press.
  const busy = loading || uploads > 0;
  const { toast } = useToast();

  useEffect(() => {
    api
      .get(`/api/projects/${projectId}/assignable-users`)
      .then(setUsers)
      .catch(() => toast("Failed to load users", "error"));
    api
      .get(`/api/projects/${projectId}/ai/generate-task`)
      .then((res: { enabled: boolean; needsPlan?: boolean; keyUnreadable?: boolean; locked?: boolean }) => {
        setAiEnabled(res.enabled);
        setAiNeedsPlan(!!res.needsPlan);
        setAiKeyUnreadable(!!res.keyUnreadable);
        setAiLocked(!!res.locked);
      })
      .catch(() => setAiEnabled(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Through a ref, so a caller passing an inline arrow does not make every one of its renders
  // report false and then true again
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  useEffect(() => {
    onBusyChangeRef.current?.(busy);
  }, [busy]);

  // A form torn down mid-request would otherwise leave the flag set on whoever owns it
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      onBusyChangeRef.current?.(false);
    };
  }, []);

  const handleFileUpload = useCallback(
    async (file: File): Promise<string> => {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("projectId", projectId);
      setUploads((n) => n + 1);
      try {
        const result = await api.upload("/api/uploads", formData);
        return result.markdown;
      } finally {
        setUploads((n) => n - 1);
      }
    },
    [api, projectId]
  );

  async function handleAiGenerate() {
    if (!aiPrompt.trim()) return;
    setAiLoading(true);
    try {
      const result: GeneratedTask = await api.post(
        `/api/projects/${projectId}/ai/generate-task`,
        { prompt: aiPrompt.trim() }
      );
      setTitle(result.title || "");
      setDescription(result.description || "");
      setCategory(result.category || "user-story");
      setChecklist(parseChecklistString(result.acceptanceCriteria || ""));
      if (result.customFieldValues) {
        setCustomFieldValues((prev) => ({ ...prev, ...result.customFieldValues }));
      }
      setAiInsights(result);
      // The fill is deliberately not gated (see `busy` above), so the form can be gone by now —
      // and a line telling somebody to review fields they cannot see is worse than silence. The
      // failure below is deliberately not held back the same way: a request that failed is worth
      // hearing about wherever the reader ended up.
      if (mounted.current) toast("Fields filled by AI. Review and save", "success");
    } catch (err) {
      // The server's words: a prompt that is too long or a day's budget spent is something to act on
      toast(err instanceof Error && err.message ? err.message : "AI generation failed", "error");
    } finally {
      setAiLoading(false);
    }
  }

  const body = {
    title,
    description,
    priority,
    category,
    ...(mayPlace ? { status } : {}),
    ...(mayAssign ? { assignee: assignee || null } : {}),
    dueDate: dueDate || null,
    checklist,
    sprint: sprint || null,
    recurrence: recurrenceFreq
      ? {
          frequency: recurrenceFreq,
          interval: recurrenceInterval,
          endDate: recurrenceEnd || null,
        }
      : null,
    customFieldValues,
  };

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void create();
  }

  async function create(overrideReason?: string) {
    setError("");
    setLoading(true);

    try {
      const created = await api.post(`/api/projects/${projectId}/tasks`, overrideReason ? { ...body, overrideReason } : body);
      let unmarked = 0;
      for (const original of duplicateOf) {
        try {
          await api.post(`/api/projects/${projectId}/tasks/${created._id}/links`, { taskId: original, type: "duplicates" });
        } catch {
          unmarked++;
        }
      }
      if (unmarked > 0) toast("Task created, but marking it as a duplicate failed", "error");
      if (parentTaskId) {
        try {
          await api.post(`/api/projects/${projectId}/tasks/${parentTaskId}/links`, {
            taskId: created._id,
            type: "parent_of",
          });
        } catch {
          // The task exists by now; reporting a plain failure would invite a
          // second submit and a duplicate
          toast("Task created, but linking it to the parent failed", "error");
        }
      }
      toast("Task created", "success");
      setRefused(null);
      onSaved();
    } catch (err) {
      const rules = ruleConflictIn(err);
      if (rules) setRefused(rules);
      else if (overrideReason) setError(overrideFailed(err, "created"));
      else setError(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <form onSubmit={handleSubmit} className="space-y-4">
        {taskTemplates.length > 0 && (
          <Select
            label="Template"
            value=""
            onChange={(e) => {
              const tpl = taskTemplates.find((t) => t._id === e.target.value);
              if (tpl) {
                if (tpl.title) setTitle(tpl.title);
                if (tpl.description) setDescription(tpl.description);
                setCategory(tpl.category);
                if (tpl.acceptanceCriteria) setChecklist(parseChecklistString(tpl.acceptanceCriteria));
              }
            }}
            options={taskTemplates.map((t) => ({ value: t._id, label: t.name }))}
            placeholder="Select a template"
          />
        )}

        {!aiEnabled && aiNeedsPlan && <AiNeedsKey what="AI Assist" />}
        {!aiEnabled && aiKeyUnreadable && <AiKeyUnreadable what="AI Assist" />}
        {!aiEnabled && aiLocked && <AiLocked what="AI Assist" />}

        {aiEnabled && (
          <div className="bg-bg-input border border-border rounded-lg p-3 space-y-2">
            <label className="flex items-center gap-1.5 text-sm font-medium">
              AI Assist <AiTag title="Uses an AI model" />
            </label>
            <div className="flex gap-2">
              <Input
                type="text"
                size="sm"
                value={aiPrompt}
                maxLength={AI_PROMPT_MAX_LENGTH}
                onChange={(e) => setAiPrompt(e.target.value)}
                placeholder="Describe what you need, e.g. 'add dark mode toggle'"
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAiGenerate();
                  }
                }}
                disabled={aiLoading}
              />
              <Button
                type="button"
                size="sm"
                onClick={handleAiGenerate}
                disabled={aiLoading || !aiPrompt.trim()}
              >
                {aiLoading ? "Generating…" : "Generate"}
              </Button>
            </div>
            <p className="text-xs text-text-muted">
              An AI model fills every field below. Check and edit them before saving.
            </p>
          </div>
        )}

        {aiInsights && (
          <div className="space-y-2">
            {aiInsights.duplicateOf && (
              <div className="bg-danger/10 border border-danger/30 rounded-lg p-3">
                <p className="text-sm font-medium text-danger">
                  Possible duplicate of {projectKey}-{aiInsights.duplicateOf}
                </p>
                {aiInsights.duplicateReason && (
                  <p className="text-xs text-text-muted mt-1">
                    {aiInsights.duplicateReason}
                  </p>
                )}
              </div>
            )}

            {(aiInsights.suggestedBlockedBy.length > 0 ||
              aiInsights.suggestedBlocking.length > 0) && (
              <div className="bg-warning/10 border border-warning/30 rounded-lg p-3 space-y-1">
                <p className="text-sm font-medium text-warning">
                  Suggested Dependencies
                </p>
                {aiInsights.suggestedBlockedBy.length > 0 && (
                  <p className="text-xs text-text-muted">
                    Blocked by:{" "}
                    {aiInsights.suggestedBlockedBy
                      .map((n) => `${projectKey}-${n}`)
                      .join(", ")}
                  </p>
                )}
                {aiInsights.suggestedBlocking.length > 0 && (
                  <p className="text-xs text-text-muted">
                    Would block:{" "}
                    {aiInsights.suggestedBlocking
                      .map((n) => `${projectKey}-${n}`)
                      .join(", ")}
                  </p>
                )}
                {aiInsights.dependencyReason && (
                  <p className="text-xs text-text-muted mt-1">
                    {aiInsights.dependencyReason}
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        <Input
          label="Title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={TASK_TITLE_MAX_LENGTH}
          required
        />

        <DuplicatesCheck projectId={projectId} projectKey={projectKey} title={title} description={description} selected={duplicateOf} onSelect={setDuplicateOf} />

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {mayPlace && (
            <Select
              label="Status"
              value={status}
              onChange={(e) => setStatus(e.target.value as TaskStatus)}
              options={formColumns.map((c) => ({
                value: c.id,
                label: c.label,
              }))}
            />
          )}
          <Select
            label="Priority"
            value={priority}
            onChange={(e) => setPriority(e.target.value as Priority)}
            options={PRIORITIES.map((p) => ({ value: p, label: PRIORITY_LABELS[p] }))}
          />
          <Select
            label="Category"
            value={category}
            onChange={(e) => setCategory(e.target.value as Category)}
            options={(categories.length > 0 ? categories : CATEGORIES).map((c) => ({ value: c, label: c }))}
          />
          {sprints.length > 0 && (
            <Select
              label="Sprint"
              value={sprint}
              onChange={(e) => setSprint(e.target.value)}
              options={sprints
                .filter((s) => s.status !== "completed")
                .map((s) => ({ value: s._id, label: `${s.name}${s.status === "active" ? " (Active)" : ""}` }))}
              placeholder="No Sprint (Backlog)"
            />
          )}
          {mayAssign && (
            <Select
              label="Assignee"
              value={assignee}
              onChange={(e) => setAssignee(e.target.value)}
              options={assigneeOptions(users, assignee).map((u) => ({
                value: u.username,
                label: `${u.fullName} (${u.username})`,
              }))}
              placeholder="Unassigned"
            />
          )}
          <Input label="Due Date" type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          <Select
            label="Repeats"
            value={recurrenceFreq}
            onChange={(e) => setRecurrenceFreq(e.target.value as RecurrenceFrequency | "")}
            options={[
              { value: "daily", label: "Daily" },
              { value: "weekly", label: "Weekly" },
              { value: "monthly", label: "Monthly" },
            ]}
            placeholder="No Recurrence"
          />
          {recurrenceFreq && (
            <>
              <div>
                <label htmlFor={intervalId} className="mb-1 block text-sm font-medium text-text-muted">Every</label>
                <div className="flex items-center gap-2">
                  <Input
                    id={intervalId}
                    type="number"
                    min={1}
                    max={MAX_RECURRENCE_INTERVAL}
                    value={recurrenceInterval}
                    onChange={(e) => setRecurrenceInterval(clampInterval(e.target.value))}
                    wrapperClassName="w-20 shrink-0"
                  />
                  <span className="text-sm text-text-muted">
                    {recurrenceFreq === "daily" ? "day(s)" : recurrenceFreq === "weekly" ? "week(s)" : "month(s)"}
                  </span>
                </div>
              </div>
              <div>
                <Input
                  label="Repeats Until"
                  type="date"
                  value={recurrenceEnd}
                  onChange={(e) => setRecurrenceEnd(e.target.value)}
                />
                <p className="mt-1 text-xs text-text-muted">Leave empty for a series with no end</p>
              </div>
            </>
          )}
        </div>

        {activeFields(customFields).length > 0 && (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="col-span-full block text-sm font-medium">Custom Fields</label>
            {sortedFields(activeFields(customFields)).map((field) => {
              const val = customFieldValues[field._id];
              if (field.fieldType === "checkbox") {
                return (
                  <Switch
                    key={field._id}
                    label={field.required ? `${field.name} *` : field.name}
                    checked={!!val}
                    onChange={(checked) =>
                      setCustomFieldValues((prev) => ({ ...prev, [field._id]: checked }))
                    }
                  />
                );
              }
              if (field.fieldType === "dropdown") {
                return (
                  <Select
                    key={field._id}
                    label={field.name}
                    value={(val as string) || ""}
                    onChange={(e) =>
                      setCustomFieldValues((prev) => ({ ...prev, [field._id]: e.target.value }))
                    }
                    options={orderedOptions(field).map((o) => ({ value: o.id, label: o.value }))}
                    placeholder="Select"
                    required={field.required}
                  />
                );
              }
              if (field.fieldType === "multiselect") {
                return (
                  <MultiSelect
                    key={field._id}
                    label={field.name}
                    required={field.required}
                    value={Array.isArray(val) ? (val as string[]) : []}
                    options={orderedOptions(field).map((o) => ({
                      value: o.id,
                      label: o.value,
                      color: o.color,
                    }))}
                    onChange={(next) =>
                      setCustomFieldValues((prev) => ({ ...prev, [field._id]: next }))
                    }
                  />
                );
              }
              return (
                <Input
                  key={field._id}
                  label={field.name}
                  type={field.fieldType === "number" ? "number" : field.fieldType === "date" ? "date" : "text"}
                  value={(val as string) ?? ""}
                  onChange={(e) =>
                    setCustomFieldValues((prev) => ({
                      ...prev,
                      [field._id]: field.fieldType === "number" ? (e.target.value ? Number(e.target.value) : "") : e.target.value,
                    }))
                  }
                  required={field.required}
                />
              );
            })}
          </div>
        )}

        <MarkdownEditor
          label="Description"
          value={description}
          onChange={setDescription}
          onFileUpload={handleFileUpload}
          previewFirst
          placeholder="Markdown supported. Use the toolbar, or Cmd/Ctrl+B and Cmd/Ctrl+I"
        />

        <div>
          <label className="block text-sm font-medium mb-1">Acceptance Criteria</label>
          <div className="space-y-1 mb-2">
            {checklist.map((item, i) => (
              <div key={i} className="flex items-center gap-3.5 pl-2.5 group sm:gap-2 sm:pl-0">
                <Checkbox
                  checked={item.done}
                  aria-label={item.text || `Criterion ${i + 1}`}
                  onChange={() =>
                    setChecklist((prev) =>
                      prev.map((it, idx) =>
                        idx === i ? { ...it, done: !it.done } : it
                      )
                    )
                  }
                />
                <input
                  type="text"
                  value={item.text}
                  onChange={(e) =>
                    setChecklist((prev) =>
                      prev.map((it, idx) =>
                        idx === i ? { ...it, text: e.target.value } : it
                      )
                    )
                  }
                  className="focus-ring min-h-11 min-w-0 flex-1 border-b border-transparent bg-transparent py-0.5 text-sm focus:border-border sm:min-h-0"
                />
                <IconButton
                  variant="dangerGhost"
                  size="xs"
                  aria-label={`Remove criterion ${i + 1}`}
                  onClick={() =>
                    setChecklist((prev) => prev.filter((_, idx) => idx !== i))
                  }
                  className="group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:hover)]:opacity-0"
                >
                  <X aria-hidden className="h-3.5 w-3.5" />
                </IconButton>
              </div>
            ))}
          </div>
          <div className="flex gap-2">
            <Input
              type="text"
              size="sm"
              value={newChecklistItem}
              onChange={(e) => setNewChecklistItem(e.target.value)}
              placeholder="Add criterion"
              aria-label="Add criterion"
              onKeyDown={(e) => {
                // Safari reports the composition-ending Enter as keyCode 229 with isComposing false
                if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
                // Enter here adds an item, so an empty one must not fall through to submitting the task
                e.preventDefault();
                if (newChecklistItem.trim()) {
                  setChecklist((prev) => [
                    ...prev,
                    { text: newChecklistItem.trim(), done: false },
                  ]);
                  setNewChecklistItem("");
                }
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                if (newChecklistItem.trim()) {
                  setChecklist((prev) => [
                    ...prev,
                    { text: newChecklistItem.trim(), done: false },
                  ]);
                  setNewChecklistItem("");
                }
              }}
            >
              Add
            </Button>
          </div>
        </div>

        {error && !refused && <p className="text-sm text-danger">{error}</p>}

        <DialogActions>
          <Button type="button" variant="secondary" onClick={onCancel} disabled={busy}>
            Cancel
          </Button>
          <Button ref={submitButton} type="submit" disabled={busy}>
            {loading ? "Saving…" : "Create Task"}
          </Button>
        </DialogActions>
      </form>

      {refused && (
        <RefusedByRules
          conflict={refused}
          done="Created"
          anyway="Create Anyway"
          sendingLabel="Creating…"
          mayOverride={mayOverride}
          sending={loading}
          onOverride={(reason) => void create(reason)}
          error={error}
          returnFocusTo={submitButton}
          onClose={() => {
            setRefused(null);
            setError("");
          }}
        />
      )}
    </>
  );
}
