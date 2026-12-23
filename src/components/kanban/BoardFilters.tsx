"use client";

import { useState, useEffect, useCallback, useMemo, useRef, type CSSProperties } from "react";
import { avatarStyle } from "@/lib/avatar-color";
import {
  ApiTask, ApiCustomField, ApiSavedView,
  ApiProjectCategory,
  CATEGORIES,
  PRIORITIES,
  PRIORITY_LABELS,
  PRIORITY_ORDER,
  SORT_OPTIONS,
  BOARD_SORT_FIELDS,
  SortField, SortKey,
  SortDir,
  Category,
  Priority,
  defaultSortDir
} from "@/types";
import { categoryColor } from "@/lib/category-colors";
import { AnyColumn } from "@/lib/columns";
import { SortContext, sortTasks } from "@/lib/task-sort";
import { ListColumnId } from "@/lib/list-columns";
import { GroupBy, groupByOptions, laneGroupBy } from "@/lib/task-grouping";
import { ColumnPicker } from "./ColumnPicker";
import { OptionFilter } from "./OptionFilter";
import { ViewsMenu } from "./ViewsMenu";
import { usePanelClamp } from "@/hooks/use-panel-clamp";
import { openLayerCount } from "@/lib/focus-trap";
import {
  BoardFilterValues,
  PersistedBoardFilters,
  EMPTY_FILTERS,
  countActiveFilters,
  migratePersistedFilters,
  isFieldFilterSet,
  matchesStatusFilter,
  epicOptions,
  statusLabel,
  statusOptions,
  statusRoleMap,
  UNASSIGNED,
  ME,
  type FieldFilter,
  type BuiltInFilterKey,
} from "@/lib/board-filters-state";
import {
  activeFields,
  isOptionField,
  labelMatches,
  matchesAllFieldFilters,
  orderedOptions,
  pickedOptions,
  sortedFields,
  taskMatchesLabelSearch,
} from "@/lib/custom-fields";

interface Filters extends BoardFilterValues {
  search: string;
}

const DATE_PRESETS = [
  { value: "", label: "Any time" },
  { value: "today", label: "Today" },
  { value: "this_week", label: "This week" },
  { value: "last_7", label: "Last 7 days" },
  { value: "last_30", label: "Last 30 days" },
  { value: "stale_14", label: "Stale (>14d)" },
] as const;

function savePersistedState(
  projectId: string,
  state: PersistedBoardFilters
) {
  try {
    localStorage.setItem(`board-filters:${projectId}`, JSON.stringify(state));
  } catch {
    // localStorage full or unavailable
  }
}

interface BoardFiltersProps {
  tasks: ApiTask[];
  categories?: string[];
  projectKey?: string;
  projectId: string;
  currentUsername?: string;
  projectCategories?: ApiProjectCategory[];
  /** Selection mode for bulk actions; absent on a read-only board */
  selection?: { active: boolean; count: number; onToggle: () => void };
  /** Archived tasks are loaded by the owner of the task list, so the choice is handed up */
  showArchived?: boolean;
  onShowArchivedChange?: (show: boolean) => void;
  /** Sort is owned above this component so the list view's column headers and
      this dropdown drive the same value */
  sortField: SortKey;
  sortDir: SortDir;
  onSortChange: (field: SortKey, dir: SortDir) => void;
  /** Which fields the dropdown offers; the current value is always included */
  sortFields?: SortField[];
  sortContext?: SortContext;
  columns?: AnyColumn[];
  hiddenColumns?: ListColumnId[];
  customFields?: ApiCustomField[];
  onHiddenColumnsChange?: (hidden: ListColumnId[]) => void;
  groupBy?: GroupBy;
  onGroupByChange?: (groupBy: GroupBy) => void;
  showGroupBy?: boolean;
  /** Present on the board's own page: the saved-views menu, and how the parts of a view this bar
      does not own (layout, sprint scope) are applied */
  views?: {
    projectRef: string;
    canShare: boolean;
    canSave?: boolean;
    viewMode: "board" | "list";
    sprintScope: string;
    onApplied: (view: ApiSavedView) => void;
  };
  /** Who can be assigned here, so a view naming somebody who has left applies without them */
  knownAssignees?: string[];
  /** A view to apply once the stored filters have been read, e.g. from `?view=` */
  pendingView?: ApiSavedView | null;
  onPendingViewApplied?: () => void;
  /** The board lays out rows for assignee, priority and category only; the list takes every choice */
  groupByRows?: boolean;
  /** Separate from the handler above: the board has no columns to pick, but it still
      has to hydrate the stored set, or the next load writes an empty one back */
  showColumnPicker?: boolean;
  onFilter: (filtered: ApiTask[], meta: FilterMeta) => void;
}

export interface FilterMeta {
  activeCount: number;
  searching: boolean;
  clearAll: () => void;
}

export function BoardFilters({
  tasks,
  categories = [],
  projectKey,
  projectId,
  currentUsername,
  projectCategories,
  selection,
  showArchived = false,
  onShowArchivedChange,
  sortField,
  sortDir,
  onSortChange,
  sortFields = BOARD_SORT_FIELDS,
  sortContext,
  columns,
  hiddenColumns,
  onHiddenColumnsChange,
  groupBy = "",
  onGroupByChange,
  showGroupBy,
  views,
  knownAssignees,
  pendingView,
  onPendingViewApplied,
  groupByRows,
  showColumnPicker,
  onFilter,
  customFields = [],
}: BoardFiltersProps) {
  const [initialized, setInitialized] = useState(false);
  const [filters, setFilters] = useState<Filters>({ search: "", ...EMPTY_FILTERS });
  const [showFilters, setShowFilters] = useState(false);
  // Where this panel opens depends on whether the wrapping toolbar put its button at the left or
  // the right edge, which no breakpoint can express — see the hook (BP-501)
  const filtersPanel = usePanelClamp(showFilters);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [showView, setShowView] = useState(false);
  const viewRef = useRef<HTMLDivElement>(null);
  const viewTriggerRef = useRef<HTMLButtonElement>(null);

  // Reading localStorage during render produces an SSR/client hydration mismatch
  useEffect(() => {
    let raw: unknown = null;
    try {
      const stored = localStorage.getItem(`board-filters:${projectId}`);
      raw = stored ? JSON.parse(stored) : null;
    } catch {
      raw = null;
    }
    // Empty means the project's categories have not loaded, not that it has none —
    // passing [] here would clear everyone's category filter on every first render
    const state = migratePersistedFilters(
      raw,
      currentUsername,
      customFields,
      categories.length > 0 ? categories : undefined
    );
    setFilters((f) => ({ ...f, ...state.filters }));
    onSortChange(state.sortField, state.sortDir);
    onHiddenColumnsChange?.(state.hiddenColumns);
    onGroupByChange?.(state.groupBy);
    setShowFilters(state.showFilters);
    setInitialized(true);
    // onSortChange is the owner's setter; re-running on its identity would
    // re-hydrate over whatever the user has since chosen
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, currentUsername]);

  const viewAssignee = useRef("");
  useEffect(() => {
    const who = viewAssignee.current;
    if (!who || !knownAssignees?.length) return;
    viewAssignee.current = "";
    const onATask = tasks.some((t) => t.assignee && typeof t.assignee === "object" && t.assignee.username === who);
    if (!knownAssignees.includes(who) && !onATask) {
      setFilters((f) => (f.assignee === who ? { ...f, assignee: "" } : f));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [knownAssignees]);

  const applyView = useCallback(
    (view: ApiSavedView) => {
      const state = migratePersistedFilters(
        {
          filters: view.filters,
          sortField: view.sortField,
          sortDir: view.sortDir,
          hiddenColumns: view.hiddenColumns,
          groupBy: view.groupBy,
        },
        currentUsername,
        customFields,
        categories.length > 0 ? categories : undefined
      );
      const who = state.filters.assignee;
      // Dropped only when nobody could be given a task by that name and no task carries it:
      // the roster leaves out machines, and a person who lost access may still hold tasks here
      const onATask = tasks.some((t) => t.assignee && typeof t.assignee === "object" && t.assignee.username === who);
      // The tasks to look through are this scope's, so a view that moves to another scope keeps the
      // person: a filter that finds nobody there can be cleared, one dropped wrongly cannot be told
      const staysHere = view.sprintScope === (views?.sprintScope ?? "all");
      if (staysHere && who && who !== ME && who !== UNASSIGNED && knownAssignees?.length && !knownAssignees.includes(who) && !onATask) {
        state.filters.assignee = "";
      }
      // The roster is a request of its own and may not have answered yet: the check is made again
      // when it does
      viewAssignee.current = staysHere && !knownAssignees?.length && who !== ME && who !== UNASSIGNED ? who : "";
      setFilters({ ...EMPTY_FILTERS, ...state.filters, search: view.search ?? "" });
      onSortChange(state.sortField, state.sortDir);
      onHiddenColumnsChange?.(state.hiddenColumns);
      onGroupByChange?.(state.groupBy);
      onShowArchivedChange?.(false);
      views?.onApplied(view);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [currentUsername, customFields, categories, knownAssignees, tasks, views?.onApplied, views?.sprintScope]
  );

  useEffect(() => {
    if (!pendingView || !initialized) return;
    applyView(pendingView);
    onPendingViewApplied?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingView, initialized]);

  const persistState = useCallback(() => {
    const { search: _search, ...rest } = filters;
    void _search;
    savePersistedState(projectId, {
      filters: rest,
      sortField,
      sortDir,
      showFilters,
      hiddenColumns: hiddenColumns ?? [],
      groupBy,
    });
  }, [projectId, filters, sortField, sortDir, showFilters, hiddenColumns, groupBy]);

  useEffect(() => {
    if (initialized) persistState();
  }, [initialized, persistState]);

  useEffect(() => {
    if (!showFilters) return;
    function onClickOutside(e: MouseEvent) {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setShowFilters(false);
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [showFilters]);

  useEffect(() => {
    if (!showView) return;
    function onClickOutside(e: MouseEvent) {
      if (viewRef.current && !viewRef.current.contains(e.target as Node)) setShowView(false);
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape" || openLayerCount() > 0) return;
      // The innermost popover closes first: Columns inside the panel takes this Escape itself
      if (document.querySelector('#board-view-options [aria-expanded="true"]')) return;
      e.stopPropagation();
      setShowView(false);
      viewTriggerRef.current?.focus();
    }
    const wide = window.matchMedia("(min-width: 768px)");
    function onWidthChange() {
      if (wide.matches) setShowView(false);
    }
    document.addEventListener("mousedown", onClickOutside);
    document.addEventListener("keydown", onKeyDown, true);
    wide.addEventListener("change", onWidthChange);
    return () => {
      document.removeEventListener("mousedown", onClickOutside);
      document.removeEventListener("keydown", onKeyDown, true);
      wide.removeEventListener("change", onWidthChange);
    };
  }, [showView]);

  const assignees = Array.from(
    new Map(
      tasks
        .filter((t) => t.assignee && typeof t.assignee === "object")
        .map((t) => {
          const a = t.assignee as { _id: string; username: string };
          return [a.username, a];
        })
    ).values()
  );

  const roleByColumn = useMemo(() => statusRoleMap(columns), [columns]);

  const statusChoices = statusOptions(columns, tasks);
  if (filters.status && !statusChoices.some((o) => o.value === filters.status)) {
    statusChoices.push({ value: filters.status, label: statusLabel(filters.status) });
  }

  const epicChoices = epicOptions(tasks, projectKey);
  if (filters.epic && !epicChoices.some((o) => o.value === filters.epic)) {
    epicChoices.push({ value: filters.epic, label: "Epic (not in this view)", taskNumber: 0 });
  }

  const activeCount = countActiveFilters(filters) + (showArchived ? 1 : 0);
  const hasActiveFilters = activeCount > 0;

  useEffect(() => {
    let result = showArchived ? tasks : tasks.filter((t) => !t.archivedAt);

    if (filters.search) {
      const q = filters.search.toLowerCase().trim();
      const labelHits = labelMatches(customFields, q);
      result = result.filter((t) => {
        if (t.title.toLowerCase().includes(q)) return true;
        if (taskMatchesLabelSearch(t.customFieldValues, labelHits)) return true;
        // Task-key search: "cp-128", "CP-128" and bare "128" all match CP-128
        const key = `${projectKey ?? ""}-${t.taskNumber}`.toLowerCase();
        return key.includes(q) || String(t.taskNumber).startsWith(q);
      });
    }
    if (filters.assignee === UNASSIGNED) {
      result = result.filter((t) => !t.assignee);
    } else if (filters.assignee) {
      const wanted = filters.assignee === ME ? currentUsername : filters.assignee;
      result = result.filter(
        (t) =>
          t.assignee &&
          typeof t.assignee === "object" &&
          t.assignee.username === wanted
      );
    }
    if (filters.category) {
      result = result.filter((t) => t.category === filters.category);
    }
    if (filters.priority) {
      result = result.filter((t) => t.priority === filters.priority);
    }
    if (filters.status) {
      result = result.filter((t) => matchesStatusFilter(t.status, filters.status, roleByColumn));
    }
    if (filters.epic) {
      result = result.filter((t) => t.parent?._id === filters.epic);
    }
    if (Object.keys(filters.fields || {}).length) {
      result = result.filter((t) =>
        matchesAllFieldFilters(t.customFieldValues, filters.fields, customFields)
      );
    }
    if (filters.dateRange) {
      const now = Date.now();
      const DAY = 86_400_000;
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);

      result = result.filter((t) => {
        const updated = new Date(t.updatedAt).getTime();
        const created = new Date(t.createdAt).getTime();
        switch (filters.dateRange) {
          case "today":
            return created >= startOfToday.getTime() || updated >= startOfToday.getTime();
          case "this_week": {
            const day = startOfToday.getDay();
            const weekStart = startOfToday.getTime() - (day === 0 ? 6 : day - 1) * DAY;
            return created >= weekStart || updated >= weekStart;
          }
          case "last_7":
            return created >= now - 7 * DAY || updated >= now - 7 * DAY;
          case "last_30":
            return created >= now - 30 * DAY || updated >= now - 30 * DAY;
          case "stale_14":
            return updated < now - 14 * DAY && t.status !== "done";
          default:
            return true;
        }
      });
    }

    result = sortTasks(result, sortField, sortDir, sortContext);

    onFilter(result, { activeCount, searching: !!filters.search, clearAll });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters, tasks, sortField, sortDir, sortContext, currentUsername, projectKey, roleByColumn, showArchived]);

  function clearFilters() {
    setFilters((f) => ({ ...EMPTY_FILTERS, search: f.search }));
    onShowArchivedChange?.(false);
  }

  const onShowArchivedChangeRef = useRef(onShowArchivedChange);
  onShowArchivedChangeRef.current = onShowArchivedChange;
  const clearAll = useCallback(() => {
    setFilters({ ...EMPTY_FILTERS, search: "" });
    onShowArchivedChangeRef.current?.(false);
  }, []);

  function unset(key: BuiltInFilterKey) {
    setFilters((f) => ({ ...f, [key]: "" }));
  }

  // An option field with no options renders a picker whose only entry is "All", so it
  // filters nothing. Every other type carries its own values — a checkbox is yes/no,
  // and text, number and date are typed in.
  const filterableFields = sortedFields(activeFields(customFields)).filter(
    (f) => f.filterable && (!isOptionField(f) || orderedOptions(f).length > 0)
  );

  function fieldFilter(fieldId: string): FieldFilter {
    return filters.fields?.[fieldId] ?? {};
  }

  function clearFieldFilter(fieldId: string) {
    setFilters((f) => {
      const fields = { ...(f.fields ?? {}) };
      delete fields[fieldId];
      return { ...f, fields };
    });
  }

  function setFieldFilter(fieldId: string, patch: FieldFilter) {
    setFilters((f) => {
      const next = { ...(f.fields?.[fieldId] ?? {}), ...patch };
      const fields = { ...(f.fields ?? {}) };
      if (isFieldFilterSet(next)) fields[fieldId] = next;
      else delete fields[fieldId];
      return { ...f, fields };
    });
  }

  const chips: {
    key: BuiltInFilterKey | string;
    label: string;
    colour?: string;
    initial?: string;
    initialKey?: string;
    fieldId?: string;
  }[] =
    [];
  if (filters.assignee) {
    chips.push({
      key: "assignee",
      label:
        filters.assignee === UNASSIGNED ? "Unassigned" : filters.assignee === ME ? "Me" : filters.assignee,
      initial:
        filters.assignee === UNASSIGNED
          ? "–"
          : filters.assignee === ME
            ? "M"
            : filters.assignee.charAt(0).toUpperCase(),
      initialKey:
        filters.assignee === UNASSIGNED
          ? undefined
          : filters.assignee === ME
            ? currentUsername
            : filters.assignee,
    });
  }
  if (filters.category) {
    chips.push({
      key: "category",
      label: filters.category,
      colour: categoryColor(projectCategories, filters.category) || undefined,
    });
  }
  if (filters.priority) {
    chips.push({ key: "priority", label: PRIORITY_LABELS[filters.priority as Priority] });
  }
  if (filters.status) {
    chips.push({
      key: "status",
      label: statusLabel(filters.status),
    });
  }
  if (filters.epic) {
    const epic = epicChoices.find((o) => o.value === filters.epic);
    chips.push({
      key: "epic",
      label: epic?.taskNumber ? `Epic ${projectKey ?? ""}-${epic.taskNumber}` : "Epic",
    });
  }
  if (filters.dateRange) {
    chips.push({
      key: "dateRange",
      label: DATE_PRESETS.find((p) => p.value === filters.dateRange)?.label ?? filters.dateRange,
    });
  }

  // Field chips carry the field's name, because "5" on its own says nothing
  for (const field of filterableFields) {
    const filter = filters.fields?.[field._id];
    if (!isFieldFilterSet(filter)) continue;
    const chosen = orderedOptions(field).filter((o) =>
      field.fieldType === "multiselect" ? pickedOptions(filter).includes(o.id) : o.id === filter?.value
    );
    const option = chosen[0];
    const range = [filter?.from, filter?.to];
    const label = option
      ? `${field.name}: ${chosen.map((o) => o.value).join(filter?.mode === "all" ? " and " : " or ")}`
      : filter?.value
        ? `${field.name}: ${filter.value}`
        : `${field.name}: ${range[0] || "…"}–${range[1] || "…"}`;
    chips.push({ key: `field:${field._id}`, label, colour: option?.color, fieldId: field._id });
  }

  if (showArchived) chips.push({ key: "archived", label: "Archived shown" });
  if (filters.search) chips.push({ key: "search", label: `Search: ${filters.search}` });

  const selectClass =
    "focus-ring h-8 w-full rounded-lg border border-border bg-bg-input px-2 text-meta text-text";

  return (
    <div className="flex flex-wrap items-center gap-1.5 px-3 py-1.5 md:gap-2 md:px-6 md:pt-4 md:pb-2">
      {/* Basis below the target width so the row fits before anything wraps;
          it grows back up to 200px whenever there is room.
          Hidden on a phone: the header's magnifier opens the same search, and this is the widest
          thing in the row — keeping both spends a third of the screen on one job twice. */}
      <div className="relative hidden min-w-0 max-w-[200px] flex-[1_1_120px] md:block">
        <svg
          className="pointer-events-none absolute left-2.5 top-1/2 h-[15px] w-[15px] -translate-y-1/2 text-text-muted"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
          />
        </svg>
        <input
          type="text"
          placeholder={`Search tasks, or ${projectKey ?? "CP"}-128…`}
          value={filters.search}
          onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
          className="focus-ring h-11 md:h-9 w-full rounded-lg border border-transparent bg-bg-input pl-8 pr-2.5 text-dense text-text placeholder:text-text-muted"
        />
      </div>

      

      <div className="relative shrink-0" ref={popoverRef}>
        <button
          onClick={() => setShowFilters((v) => !v)}
          aria-expanded={showFilters}
          className={`focus-ring flex h-11 md:h-9 items-center gap-1.5 rounded-lg border px-2.5 text-dense font-medium transition-colors ${
            hasActiveFilters
              ? "border-primary bg-primary/10 text-primary-on-tint"
              : "border-transparent bg-bg-input text-text-muted hover:text-text"
          }`}
        >
          Filters
          {activeCount > 0 && (
            <span className="flex h-4 min-w-4 items-center justify-center rounded bg-text px-1 font-mono text-caption font-medium text-bg">
              {activeCount}
            </span>
          )}
          <svg
            className={`h-3 w-3 transition-transform ${showFilters ? "rotate-180" : ""}`}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
          </svg>
        </button>

        {showFilters && (
          <div
            ref={filtersPanel.ref}
            style={filtersPanel.style}
            role="dialog"
            aria-label="Filters"
            // `right-0` below sm put a 340px panel 242px past the left edge of every phone — the
            // Filters button is the FIRST visible item in the row (the search box and its separator
            // are md:block), so it stands about 20px from the left and a right-anchored panel opens
            // off the screen. `max-w-[calc(100vw-1.5rem)]` never applied: 340 is already under that
            // at 375. The clamp is what actually keeps it on screen; the anchors below only decide
            // where it starts from.
            className="absolute right-0 top-full z-40 mt-1 w-[340px] max-w-[calc(100vw-1.5rem)] rounded-xl border border-border bg-bg-card p-3 shadow-lg sm:left-0 sm:right-auto"
          >
            {chips.length > 0 && (
              <>
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-medium text-text-muted">
                    Active
                  </span>
                  <button
                    onClick={clearFilters}
                    className="focus-ring rounded text-meta text-text-muted underline hover:text-text"
                  >
                    Clear all
                  </button>
                </div>
                <div className="mb-3 flex flex-wrap gap-1.5">
                  {chips.map((chip) => (
                    <FilterChip
                      key={chip.key}
                      label={chip.label}
                      colour={chip.colour}
                      initial={chip.initial}
                      initialKey={chip.initialKey}
                      isAssignee={chip.key === "assignee"}
                      onRemove={() =>
                        chip.fieldId
                          ? clearFieldFilter(chip.fieldId)
                          : chip.key === "archived"
                            ? onShowArchivedChange?.(false)
                            : chip.key === "search"
                              ? setFilters((f) => ({ ...f, search: "" }))
                              : unset(chip.key as BuiltInFilterKey)
                      }
                    />
                  ))}
                </div>
                <div className="mb-3 h-px bg-border" />
              </>
            )}

            <div className="grid grid-cols-2 gap-2">
              <Field label="Assignee">
                <select
                  value={filters.assignee}
                  onChange={(e) => setFilters((f) => ({ ...f, assignee: e.target.value }))}
                  className={selectClass}
                >
                  <option value="">All assignees</option>
                  <option value={ME}>Me</option>
                  <option value={UNASSIGNED}>Unassigned</option>
                  {assignees.map((a) => (
                    <option key={a.username} value={a.username}>
                      {a.username}
                    </option>
                  ))}
                </select>
              </Field>

              <Field label="Category">
                <select
                  value={filters.category}
                  onChange={(e) => setFilters((f) => ({ ...f, category: e.target.value }))}
                  className={selectClass}
                >
                  <option value="">All categories</option>
                  {(categories.length > 0 ? categories : CATEGORIES).map((c: Category) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </Field>

              <Field label="Priority">
                <select
                  value={filters.priority}
                  onChange={(e) => setFilters((f) => ({ ...f, priority: e.target.value }))}
                  className={selectClass}
                >
                  <option value="">All priorities</option>
                  {PRIORITIES.map((p: Priority) => (
                    <option key={p} value={p}>
                      {PRIORITY_LABELS[p]}
                    </option>
                  ))}
                </select>
              </Field>


              <Field label="Status">
                <select
                  value={filters.status}
                  onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))}
                  className={selectClass}
                >
                  <option value="">All statuses</option>
                  {statusChoices.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </Field>

              <Field label="Updated">
                <select
                  value={filters.dateRange}
                  onChange={(e) => setFilters((f) => ({ ...f, dateRange: e.target.value }))}
                  className={selectClass}
                >
                  {DATE_PRESETS.map((p) => (
                    <option key={p.value} value={p.value}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </Field>

              {epicChoices.length > 0 && (
                <Field label="Epic">
                  <select
                    value={filters.epic}
                    onChange={(e) => setFilters((f) => ({ ...f, epic: e.target.value }))}
                    className={selectClass}
                  >
                    <option value="">All epics</option>
                    {epicChoices.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </Field>
              )}
            </div>

            {onShowArchivedChange && (
              <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-2 text-meta text-text sm:min-h-[36px]">
                <input
                  type="checkbox"
                  checked={showArchived}
                  onChange={(e) => onShowArchivedChange(e.target.checked)}
                  className="focus-ring h-4 w-4"
                />
                Show archived
              </label>
            )}

            {filterableFields.length > 0 && (
              <>
                <div className="my-3 h-px bg-border" />
                <div className="grid grid-cols-2 gap-2">
                  {filterableFields.map((field) => field.fieldType === "multiselect" ? (
                    <div key={field._id} className="col-span-2">
                      <OptionFilter
                        field={field}
                        filter={fieldFilter(field._id)}
                        onChange={(patch) => setFieldFilter(field._id, patch)}
                      />
                    </div>
                  ) : (
                    <Field key={field._id} label={field.name}>
                      {field.fieldType === "number" || field.fieldType === "date" ? (
                        // From/to rather than one box: a range is what people want from
                        // a number, and one input cannot express it
                        <div className="flex items-center gap-1">
                          <input
                            type={field.fieldType === "date" ? "date" : "number"}
                            value={fieldFilter(field._id).from ?? ""}
                            onChange={(e) => setFieldFilter(field._id, { from: e.target.value })}
                            aria-label={`${field.name} from`}
                            placeholder="from"
                            className={`${selectClass} min-w-0`}
                          />
                          <input
                            type={field.fieldType === "date" ? "date" : "number"}
                            value={fieldFilter(field._id).to ?? ""}
                            onChange={(e) => setFieldFilter(field._id, { to: e.target.value })}
                            aria-label={`${field.name} to`}
                            placeholder="to"
                            className={`${selectClass} min-w-0`}
                          />
                        </div>
                      ) : field.fieldType === "text" ? (
                        <input
                          value={fieldFilter(field._id).value ?? ""}
                          onChange={(e) => setFieldFilter(field._id, { value: e.target.value })}
                          aria-label={field.name}
                          placeholder="contains…"
                          className={selectClass}
                        />
                      ) : (
                        <select
                          value={fieldFilter(field._id).value ?? ""}
                          onChange={(e) => setFieldFilter(field._id, { value: e.target.value })}
                          aria-label={field.name}
                          className={selectClass}
                        >
                          <option value="">All</option>
                          {field.fieldType === "checkbox" ? (
                            <>
                              <option value="true">Yes</option>
                              <option value="false">No</option>
                            </>
                          ) : (
                            orderedOptions(field).map((option) => (
                              <option key={option.id} value={option.id}>
                                {option.value}
                              </option>
                            ))
                          )}
                        </select>
                      )}
                    </Field>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {views && (
        <ViewsMenu
          projectId={projectId}
          projectRef={views.projectRef}
          canShare={views.canShare}
          canSave={views.canSave}
          onApply={applyView}
          snapshot={() => {
            const { search, ...rest } = filters;
            return {
              filters: rest as unknown as Record<string, unknown>,
              search,
              sortField,
              sortDir,
              viewMode: views.viewMode,
              groupBy,
              sprintScope: views.sprintScope,
              hiddenColumns: hiddenColumns ?? [],
            };
          }}
        />
      )}

      {hasActiveFilters && (
        <button
          onClick={clearFilters}
          // A phone clears from the Filters panel, so this row keeps to one line there
          className="focus-ring hidden shrink-0 rounded text-meta text-text-muted underline hover:text-text md:inline"
        >
          Clear
        </button>
      )}
      {/* Below md these fold into one View panel; from md the wrappers are display:contents */}
      {/* Pinned right so the panel opens on screen unclamped: a clamp's scroll box would clip Columns */}
      <div ref={viewRef} className="relative ml-auto shrink-0 md:contents">
        <button
          ref={viewTriggerRef}
          type="button"
          onClick={() => setShowView((v) => !v)}
          aria-expanded={showView}
          aria-controls="board-view-options"
          className={`focus-ring flex h-11 items-center gap-1.5 rounded-lg border px-2.5 text-dense font-medium transition-colors md:hidden ${
            selection?.active
              ? "border-primary bg-primary/10 text-primary-on-tint"
              : "border-transparent bg-bg-input text-text-muted hover:text-text"
          }`}
        >
          View
          {selection?.active && selection.count > 0 && (
            <span className="flex h-4 min-w-4 items-center justify-center rounded bg-text px-1 font-mono text-caption font-medium text-bg">
              {selection.count}
            </span>
          )}
          <svg
            aria-hidden
            className={`h-3 w-3 transition-transform ${showView ? "rotate-180" : ""}`}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
          </svg>
        </button>
        <div
          id="board-view-options"
          role="group"
          aria-label="View options"
          className={`${
            showView
              ? "absolute right-0 top-full z-40 mt-1 flex w-64 max-w-[calc(100vw-1.5rem)] flex-col gap-3 rounded-xl border border-border bg-bg-card p-3 shadow-lg"
              : "hidden"
          } md:contents`}
        >
          {showGroupBy && onGroupByChange && (
            <label className="flex flex-col gap-1 md:contents">
              <span className="text-caption text-text-muted md:hidden">Group</span>
              <span className="flex h-11 shrink-0 items-center overflow-hidden rounded-lg bg-bg-input md:ml-auto md:h-9">
                <select
                  value={groupByRows ? laneGroupBy(groupBy) : groupBy}
                  aria-label="Group tasks by"
                  onChange={(e) => onGroupByChange(e.target.value as GroupBy)}
                  className="focus-ring-inset h-full w-full truncate rounded-lg bg-transparent px-2.5 text-dense text-text-muted md:w-auto md:max-w-[min(16rem,60vw)]"
                >
                  {groupByOptions(customFields)
                    .filter((o) => !groupByRows || o.value === laneGroupBy(o.value))
                    .map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.value ? `Group: ${o.label}` : "No grouping"}
                    </option>
                  ))}
                </select>
              </span>
            </label>
          )}
          <div className="flex flex-col gap-1 md:contents">
            <span aria-hidden className="text-caption text-text-muted md:hidden">Sort</span>
            <div
              className={`flex h-11 shrink-0 items-center overflow-hidden rounded-lg bg-bg-input md:h-9 ${
                showGroupBy && onGroupByChange ? "" : "md:ml-auto"
              }`}
            >
              <select
                value={sortField}
                aria-label="Sort tasks by"
                onChange={(e) => {
                  const next = e.target.value as SortField;
                  onSortChange(next, defaultSortDir(next));
                }}
                className="focus-ring-inset h-full min-w-0 flex-1 rounded-l-lg bg-transparent px-2.5 text-dense text-text-muted md:flex-none"
              >
                {SORT_OPTIONS.filter(
                  (o) => sortFields.includes(o.value) || o.value === sortField
                ).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <div className="h-full w-px bg-border" />
              <button
                // Manual order is the order people dragged the rows into; reversing it
                // would also invert what a drag means, since the list reindexes on drop
                disabled={sortField === "manual"}
                onClick={() => onSortChange(sortField, sortDir === "asc" ? "desc" : "asc")}
                title={
                  sortField === "manual"
                    ? "Manual order has no direction"
                    : sortDir === "asc"
                      ? "Ascending"
                      : "Descending"
                }
                aria-label={sortDir === "asc" ? "Sort ascending" : "Sort descending"}
                className="focus-ring-inset h-full w-11 shrink-0 rounded-r-lg text-dense text-text-muted transition-colors hover:text-text disabled:pointer-events-none disabled:opacity-40 md:w-[30px]"
              >
                {sortDir === "asc" ? "↑" : "↓"}
              </button>
            </div>
          </div>
          {showColumnPicker && onHiddenColumnsChange && (
            <ColumnPicker
              hidden={hiddenColumns ?? []}
              onChange={onHiddenColumnsChange}
              customFields={customFields}
            />
          )}
          {selection && (
            <button
              type="button"
              onClick={() => {
                selection.onToggle();
                setShowView(false);
                viewTriggerRef.current?.focus();
              }}
              className={`focus-ring flex h-11 shrink-0 items-center rounded-lg border px-2.5 text-dense transition-colors md:h-9 ${
                selection.active
                  ? "border-primary bg-primary/10 text-primary-on-tint"
                  : "border-transparent bg-bg-input text-text-muted hover:text-text"
              }`}
              title="Select multiple tasks, then right-click one of them"
            >
              {selection.count > 0 ? `Select (${selection.count})` : "Select"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-caption text-text-muted">{label}</span>
      {children}
    </label>
  );
}

function FilterChip({
  label,
  colour,
  initial,
  initialKey,
  isAssignee,
  onRemove,
}: {
  label: string;
  colour?: string;
  initial?: string;
  initialKey?: string;
  isAssignee?: boolean;
  onRemove: () => void;
}) {
  const tinted = colour ? ({ "--chip": colour } as CSSProperties) : undefined;

  return (
    <span
      style={tinted}
      className={`flex h-[26px] items-center gap-1 rounded-full pl-2.5 pr-1.5 text-meta font-medium ${
        tinted
          ? "chip chip-custom"
          : isAssignee
            ? "bg-primary/15 text-primary-on-tint"
            : "bg-bg-input text-text-muted"
      }`}
    >
      {initial && (
        <span
          className={`flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-semibold ${
            initialKey ? "text-text" : "bg-primary/25"
          }`}
          style={avatarStyle(initialKey)}
        >
          {initial}
        </span>
      )}
      <span className="max-w-[9rem] truncate" title={label}>
        {label}
      </span>
      <button
        onClick={onRemove}
        aria-label={`Remove ${label} filter`}
        className="focus-ring flex h-[15px] w-[15px] items-center justify-center rounded-full bg-black/10 text-[10px] leading-none transition-opacity hover:opacity-70"
      >
        ×
      </button>
    </span>
  );
}
