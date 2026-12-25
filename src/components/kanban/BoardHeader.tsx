"use client";

import { useEffect, useRef, useState } from "react";
import { ApiSprint, DEFAULT_PROJECT_ICON } from "@/types";
import { Button } from "@/components/ui/Button";
import { IconButton } from "@/components/ui/IconButton";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import {
  ALL_TASKS,
  BACKLOG,
  sprintScopeLabel,
} from "@/lib/sprint-scope";
import { AlignLeft, Plus, RefreshCw } from "lucide-react";

interface BoardHeaderProps {
  projectName: string;
  projectIcon?: string;
  /** The only place the project's description is shown anywhere in the app */
  projectDescription?: string;
  sprints: ApiSprint[];
  scope: string;
  onScopeChange: (scope: string) => void;
  viewMode: "board" | "list";
  onViewModeChange: (mode: "board" | "list") => void;
  onRefresh: () => void;
  onNewTask?: () => void;
  onSummary?: () => void;
  summaryOnPhone?: boolean;
}

export function BoardHeader({
  projectName,
  projectIcon,
  projectDescription,
  sprints,
  scope,
  onScopeChange,
  viewMode,
  onViewModeChange,
  onRefresh,
  onNewTask,
  onSummary,
  summaryOnPhone = false,
}: BoardHeaderProps) {
  const [scopeOpen, setScopeOpen] = useState(false);
  const scopeRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!scopeOpen) return;
    function onClickOutside(e: MouseEvent) {
      if (scopeRef.current && !scopeRef.current.contains(e.target as Node)) {
        setScopeOpen(false);
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [scopeOpen]);

  const scopeLabel = sprintScopeLabel(scope, sprints);
  const activeSprint = sprints.find((s) => s.status === "active");
  const plannedSprints = sprints.filter((s) => s.status === "planned");

  function pick(next: string) {
    setScopeOpen(false);
    onScopeChange(next);
  }

  return (
    // z-30 keeps the scope menu over the board: @container makes the header a stacking context
    <header className="@container relative z-30 flex h-14 shrink-0 items-center gap-2 @2xl:gap-3 border-b border-border bg-bg px-2 md:px-6">
      <div className="min-w-0">
        {/* Own row: centred on the title+scope block the icon hangs below the title */}
        <div className="flex items-center gap-2">
          <span aria-hidden className="hidden shrink-0 text-2xl leading-none @2xl:inline">
            {projectIcon || DEFAULT_PROJECT_ICON}
          </span>
          {/* 24px fits five characters in the ~90px a narrow header leaves the title */}
          <h1 className="truncate text-title-sm leading-tight @md:text-title-lg">
            {projectName}
          </h1>
        </div>
        <div
          ref={scopeRef}
          className="relative flex items-center gap-1.5 text-caption leading-tight text-text-muted"
        >
          {/* The description gives way first: it is prose, and the scope is the control that decides
              which tasks the board is showing */}
          {projectDescription && (
            <span className="max-w-max grow basis-0 truncate" title={projectDescription}>
              {projectDescription}
            </span>
          )}
          {projectDescription && sprints.length > 0 && (
            <span aria-hidden className="shrink-0">
              ·
            </span>
          )}
          {sprints.length > 0 && (
            <Button
              type="button"
              variant="linkMuted"
              size="sm"
              onClick={() => setScopeOpen((v) => !v)}
              aria-expanded={scopeOpen}
              aria-label="Change sprint scope"
              className="min-w-0 max-w-[12rem] underline decoration-dotted"
            >
              <span className="truncate">{scopeLabel ?? "All Tasks"}</span>
            </Button>
          )}

          {scopeOpen && (
            <div
              role="menu"
              aria-label="Sprint scope"
              className="absolute left-0 top-full z-40 mt-1 w-56 overflow-hidden rounded-lg border border-border bg-bg-card py-1 shadow-lg"
            >
              <ScopeOption label="All Tasks" value={ALL_TASKS} scope={scope} onPick={pick} />
              <ScopeOption
                label="Backlog (No Sprint)"
                value={BACKLOG}
                scope={scope}
                onPick={pick}
              />
              {activeSprint && (
                <ScopeOption
                  label={`${activeSprint.name} (Active)`}
                  value={activeSprint._id}
                  scope={scope}
                  onPick={pick}
                />
              )}
              {plannedSprints.map((s) => (
                <ScopeOption
                  key={s._id}
                  label={s.name}
                  value={s._id}
                  scope={scope}
                  onPick={pick}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      <SegmentedControl
        label="Layout"
        value={viewMode}
        onChange={onViewModeChange}
        options={[
          { value: "board", label: "Board" },
          { value: "list", label: "List" },
        ]}
        compactFrom="md"
        // Small on a narrow header on purpose: this toggle and the project's name compete for
        // the same row, and the name is the one a reader needs. It grows back at @2xl.
        segmentClassName="px-1.5 text-caption @2xl:px-3 @2xl:text-dense"
        className="ml-auto"
      />

      {onSummary && (
        <span className={summaryOnPhone ? "contents" : "hidden @md:contents"}>
          <Button size="sm" variant="secondary" onClick={onSummary} aria-label="Summary" title="Summary" className="h-11 md:h-9 shrink-0 whitespace-nowrap">
            <AlignLeft aria-hidden className="h-4 w-4 @2xl:hidden" />
            <span className="hidden @2xl:inline">Summary</span>
          </Button>
        </span>
      )}

      <IconButton
        compactFrom="md"
        onClick={onRefresh}
        title="Refresh board (R)"
        aria-label="Refresh board"
        className="max-md:-mx-1.5"
      >
        <RefreshCw aria-hidden className="h-4 w-4" />
      </IconButton>

      {onNewTask && (
        <Button
          size="sm"
          onClick={onNewTask}
          title="New Task (N)"
          aria-label="New Task"
          // Button's own sm size is responsive (min-h-11 sm:min-h-[36px]); this row must not resize
          className="h-11 md:h-9 shrink-0 whitespace-nowrap"
        >
          <Plus aria-hidden className="h-4 w-4 @2xl:hidden" />
          <span className="hidden @2xl:inline">New Task</span>
          <kbd className="ml-1 hidden rounded bg-black/25 px-1 text-caption @2xl:inline">N</kbd>
        </Button>
      )}
    </header>
  );
}

function ScopeOption({
  label,
  value,
  scope,
  onPick,
}: {
  label: string;
  value: string;
  scope: string;
  onPick: (v: string) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onPick(value)}
      aria-current={scope === value ? "true" : undefined}
      className={`focus-ring-inset block min-h-11 w-full truncate px-3 py-1.5 text-left text-dense transition-colors hover:bg-bg-hover sm:min-h-0 ${
        scope === value ? "font-semibold text-text" : "text-text-muted"
      }`}
    >
      {label}
    </button>
  );
}
