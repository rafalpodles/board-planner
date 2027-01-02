"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { SettingRow } from "@/components/settings/SettingRow";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { useDirtyGroup } from "@/components/settings/settings-context";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { MultiSelect } from "@/components/ui/MultiSelect";
import { Pill } from "@/components/ui/Pill";
import { Switch } from "@/components/ui/Switch";
import { useToast } from "@/components/ui/Toast";
import { useApi } from "@/hooks/use-api";
import { baseBranchOf, COLUMN_RULE_LABELS, PULL_REQUEST_RULES, ruleObstacle, sameRules } from "@/lib/column-rules";
import { effectiveColumns } from "@/lib/columns";
import { holds } from "@/lib/permissions";
import { inOrder, OBSTACLE_TEXT, RULE_SETS, setLabel, STOPPED_BY, switchedOn, usualCategories } from "@/lib/rule-sets";
import { isGitRefName } from "@/lib/worker-policy";
import { COLUMN_RULE_KINDS, type ApiProject, type ColumnRuleKind, type ColumnRulesPreview, type IColumnRule } from "@/types";
import type { SectionProps } from "./types";

const PREVIEW_AFTER_MS = 400;
const asksForPullRequest = ({ rule }: IColumnRule) => (PULL_REQUEST_RULES as readonly ColumnRuleKind[]).includes(rule);

function Preview({ answer, column }: { answer: ColumnRulesPreview; column: string }) {
  const found = answer.columns.find((one) => one.column === column);
  if (!found) return null;
  const { inReview } = answer;
  if (inReview === 0) return <p>No tasks in review to check.</p>;
  if (found.stopped === 0) return <p>{inReview === 1 ? "The task in review passes." : `All ${inReview} tasks in review pass.`}</p>;
  return (
    <>
      <p className="font-medium text-text">
        {found.stopped} of {inReview} {inReview === 1 ? "task" : "tasks"} in review would be stopped
      </p>
      <ul className="mt-1 space-y-0.5">
        {found.reasons.map(({ reason, count, tasks }) => (
          <li key={reason}>
            {STOPPED_BY[reason] ?? reason}: {tasks.join(", ")}
            {count > tasks.length && ` and ${count - tasks.length} more`}
          </li>
        ))}
      </ul>
    </>
  );
}

export function DoneColumnRules({ projectId, project, replaceProject }: Pick<SectionProps, "projectId" | "project" | "replaceProject">) {
  const api = useApi();
  const { toast } = useToast();
  const branchId = useId();
  const columns = effectiveColumns(project.columns);
  const doneColumns = columns.filter(({ role }) => role === "done");
  const categories = project.categories ?? [];
  const names = categories.map(({ name }) => name);
  const ordered = (rules: IColumnRule[]) => inOrder(rules, columns.map(({ id }) => id), names);

  const stored = ordered(project.columnRules ?? []);
  const storedBranch = baseBranchOf(project);
  // `before` is what the edit started from: a save over anything else is refused by the server
  const [edit, setEdit] = useState<{ before: IColumnRule[]; rules: IColumnRule[] } | null>(null);
  const [typedBranch, setTypedBranch] = useState<string | null>(null);
  const [inBranch, setInBranch] = useState(false);
  const [answer, setAnswer] = useState<{ asked: string; preview: ColumnRulesPreview | null } | null>(null);

  // Kept once it is no edit any more, it would stand against the next change made elsewhere
  if (edit && [edit.before, stored].some((rules) => sameRules(edit.rules, rules))) setEdit(null);
  if (typedBranch?.trim() === storedBranch) setTypedBranch(null);

  const rules = edit?.rules ?? stored;
  const branch = typedBranch ?? storedBranch;
  const rulesDirty = !!edit;
  const branchDirty = branch.trim() !== storedBranch;
  const branchValid = isGitRefName(branch.trim());
  const unnamed = rules.some((rule) => rule.categories.length === 0);
  const board = useMemo(
    () => ({ ...project, githubToken: project.githubTokenSet ? "set" : "", gitlabToken: project.gitlabTokenSet ? "set" : "" }),
    [project]
  );
  const obstacleTo = (rule: ColumnRuleKind) => ruleObstacle(board, rule, project.githubWebBase);

  const change = (next: IColumnRule[]) => setEdit({ before: edit?.before ?? project.columnRules ?? [], rules: ordered(next) });
  const discard = () => {
    setEdit(null);
    setTypedBranch(null);
  };

  const asking = (rulesDirty || branchDirty) && rules.length > 0 && !unnamed && branchValid;
  const question = asking ? JSON.stringify({ columnRules: rules, baseBranch: branch.trim() }) : null;
  useEffect(() => {
    if (!question) return;
    let gone = false;
    const timer = setTimeout(async () => {
      const preview = await api.post(`/api/projects/${projectId}/column-rules/preview`, JSON.parse(question)).catch(() => null);
      if (!gone) setAnswer({ asked: question, preview });
    }, PREVIEW_AFTER_MS);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [question, projectId]);

  useDirtyGroup(
    { id: "board-rules", section: "board", label: "Board · Done Column Rules", count: Number(rulesDirty) + Number(branchDirty) },
    {
      save: async () => {
        if (unnamed || !branchValid) {
          toast(unnamed ? "Choose a category for each rule." : "The base branch is not a branch name.", "error");
          return;
        }
        try {
          const saved: ApiProject = await api.put(`/api/projects/${projectId}`, {
            ...(rulesDirty ? { columnRules: rules, columnRulesBefore: edit.before } : {}),
            ...(branchDirty ? { worker: { policy: { baseBranch: branch.trim() } } } : {}),
          });
          replaceProject(saved);
          discard();
          toast(rulesDirty ? "Column rules saved" : "Base branch saved", "success");
        } catch (err) {
          toast(err instanceof Error ? err.message : "The rules were not saved. Try again.", "error");
        }
      },
      discard,
    }
  );

  if (doneColumns.length === 0) return null;

  return (
    <SettingsCard title="Done Column Rules">
      {doneColumns.map((column) => {
        const own = rules.filter((rule) => rule.column === column.id);
        const savedHere = stored.filter((rule) => rule.column === column.id).map(({ rule }) => rule);
        const sets = RULE_SETS.filter(([first]) => !obstacleTo(first)).map((kinds) => kinds.filter((rule) => !obstacleTo(rule)));
        const merged = own.find(({ rule }) => rule === "merged")?.categories ?? [];
        return (
          <div key={column.id} data-column={column.id} role="group" aria-label={`Rules of ${column.label}`} className="rounded-container border border-border bg-bg-input/30 px-3 pt-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <h4 className="min-w-0 break-words text-title-xs">{column.label}</h4>
              {own.length === 0 && <Pill tone="warning">No Rules</Pill>}
            </div>
            {own.length === 0 && names.length > 0 && (
              <div role="group" aria-label={`Ready sets for ${column.label}`} className="mt-3 flex flex-wrap items-center gap-2">
                <span className="w-full text-dense text-text-muted sm:w-auto">Start with</span>
                {sets.map((kinds) => (
                  <Button
                    key={setLabel(kinds)}
                    variant="secondary"
                    size="sm"
                    onClick={(e) => {
                      change(switchedOn(rules, column.id, kinds, usualCategories(names)));
                      // The sets go once a rule is on, and the focus with them
                      e.currentTarget.closest("[data-column]")?.querySelector<HTMLElement>('[role="switch"]:not([disabled])')?.focus();
                    }}
                  >
                    {setLabel(kinds)}
                  </Button>
                ))}
              </div>
            )}
            <div className="mt-1 divide-y divide-border">
              {COLUMN_RULE_KINDS.map((kind) => {
                const rule = own.find((one) => one.rule === kind);
                const obstacle = obstacleTo(kind);
                const name = COLUMN_RULE_LABELS[kind];
                const openPasses = (kind === "ci" || kind === "approved") && rule?.categories.some((name) => !merged.includes(name));
                return (
                  <div key={kind} className="flex flex-col gap-2 py-3 sm:min-h-16 sm:flex-row sm:items-center sm:gap-6">
                    <div className="sm:w-[40%] sm:shrink-0">
                      <Switch
                        checked={!!rule}
                        disabled={!rule && !savedHere.includes(kind) && (!!obstacle || names.length === 0)}
                        label={name}
                        accessibleName={`${name} for ${column.label}`}
                        hint={obstacle ? OBSTACLE_TEXT[obstacle] : openPasses ? "An open pull request passes too." : undefined}
                        onChange={(on) => change(on ? switchedOn(rules, column.id, [kind], usualCategories(names)) : rules.filter((one) => one !== rule))}
                      />
                    </div>
                    {rule && (
                      <div className="min-w-0 flex-1 sm:max-w-[420px]">
                        <MultiSelect
                          ariaLabel={`Categories for ${name} of ${column.label}`}
                          value={rule.categories}
                          options={categories.map(({ name: value, color }) => ({ value, label: value, color }))}
                          onChange={(named) => change(rules.map((one) => (one === rule ? { ...rule, categories: named } : one)))}
                          placeholder="Choose a category"
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <div aria-live="polite" className="text-body text-text-muted">
              {asking && answer && own.length > 0 && (
                <div className={`border-t border-border py-3 ${answer.asked === question ? "" : "opacity-60"}`}>
                  {answer.preview ? <Preview answer={answer.preview} column={column.id} /> : <p>The tasks in review could not be checked.</p>}
                </div>
              )}
            </div>
          </div>
        );
      })}

      {(rules.some(asksForPullRequest) || branchDirty || inBranch) && (
        <SettingRow label="Base Branch" htmlFor={holds(project, "worker.manage") ? branchId : undefined}>
          {holds(project, "worker.manage") ? (
            <Input
              id={branchId}
              value={branch}
              error={branchValid ? undefined : "Not a branch name."}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(e) => setTypedBranch(e.target.value)}
              onFocus={() => setInBranch(true)}
              onBlur={() => setInBranch(false)}
            />
          ) : (
            <p className="break-words text-body">{storedBranch}</p>
          )}
        </SettingRow>
      )}
      {rules.length > 0 && project.jiraHost && project.jiraProjectKey && project.jiraTokenSet && (
        <p className="text-body text-text-muted">Issues Jira brings in as done are not checked.</p>
      )}
    </SettingsCard>
  );
}
