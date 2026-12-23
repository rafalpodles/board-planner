"use client";

import { holds } from "@/lib/permissions";
import Link from "next/link";
import { useState } from "react";
import { ApiProject, DEFAULT_PROJECT_ICON } from "@/types";
import { projectPath } from "@/lib/urls";
import { isNavItemActive } from "@/lib/nav-active";
import { reorderedIds } from "@/lib/reorder";
import {
  DndContext,
  DragEndEvent,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Pill } from "@/components/ui/Pill";
import {
  Bot,
  ChartLine,
  ChevronRight,
  IterationCw,
  LayoutDashboard,
  Plus,
  Settings,
  SquareKanban,
  type LucideIcon,
} from "lucide-react";

export interface ProjectSection {
  href: string;
  icon: LucideIcon;
  label: string;
  active: boolean;
  dot?: boolean;
  pill?: number;
}

/** What a project offers under its name; the open tree and the collapsed rail both draw it */
export function projectSections(project: ApiProject, pathname: string): ProjectSection[] {
  const base = projectPath(project.key);
  return [
    {
      href: base,
      icon: SquareKanban,
      label: "Board",
      active: pathname === base || pathname === `${base}/`,
      pill: project.taskCount,
    },
    {
      href: `${base}/sprints`,
      icon: IterationCw,
      label: "Sprints",
      active: isNavItemActive(pathname, `${base}/sprints`),
      dot: project.hasActiveSprint,
    },
    {
      href: `${base}/dashboard`,
      icon: LayoutDashboard,
      label: "Dashboard",
      active: isNavItemActive(pathname, `${base}/dashboard`),
    },
    {
      href: `${base}/insights`,
      icon: ChartLine,
      label: "Insights",
      active: isNavItemActive(pathname, `${base}/insights`),
    },
    ...(project.pm?.lockedByInstance || !holds(project, "pm.chat")
      ? []
      : [
          {
            href: `${base}/pm`,
            icon: Bot,
            label: "PM agent",
            active: isNavItemActive(pathname, `${base}/pm`),
            dot: project.pm?.enabled,
          },
        ]),
    {
      href: `${base}/settings`,
      icon: Settings,
      label: "Settings",
      active: isNavItemActive(pathname, `${base}/settings`),
    },
  ];
}

export function SubIcon({ icon: Glyph }: { icon: LucideIcon }) {
  return <Glyph aria-hidden className="h-[15px] w-[15px] shrink-0" />;
}

interface SubItemProps {
  href: string;
  icon: LucideIcon;
  label: string;
  active?: boolean;
  dot?: boolean;
  pill?: number;
}

function SubItem({ href, icon, label, active, dot, pill }: SubItemProps) {
  const className = `focus-ring flex min-h-[44px] w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-dense transition-colors md:min-h-0 ${
    active
      ? "bg-bg-hover font-semibold text-text"
      : "text-text-muted hover:bg-bg-hover hover:text-text"
  }`;
  const body = (
    <>
      <span className={active ? "text-primary" : undefined}>
        <SubIcon icon={icon} />
      </span>
      <span className="flex-1 truncate">{label}</span>
      {dot && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-success" />}
      {pill !== undefined && (
        <Pill tone="count">{pill}</Pill>
      )}
    </>
  );

  return (
    <Link href={href} aria-current={active ? "page" : undefined} className={className}>
      {body}
    </Link>
  );
}

/**
 * Carries useSortable for one project. The whole row is the handle here, so the
 * listeners go on the row while the sortable element is the wrapper that also holds
 * the expanded sub-items — otherwise the sub-items would not travel with it.
 */
function SortableProject({
  id,
  disabled,
  children,
}: {
  id: string;
  disabled: boolean;
  children: (state: {
    setNodeRef: (el: HTMLElement | null) => void;
    handleProps: Record<string, unknown>;
    style: React.CSSProperties;
    isDragging: boolean;
  }) => React.ReactNode;
}) {
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({ id, disabled });

  return children({
    setNodeRef,
    handleProps: { ...listeners },
    style: {
      transform: CSS.Transform.toString(transform),
      transition,
      ...(isDragging ? { position: "relative", zIndex: 20 } : {}),
    },
    isDragging,
  });
}

interface ProjectTreeProps {
  projects: ApiProject[];
  pathname: string;
  isAdmin: boolean;
  /** Omitted for anyone who may not change the shared order */
  onReorder?: (orderedIds: string[]) => void;
  onDragActiveChange?: (active: boolean) => void;
}

export function ProjectTree({
  projects,
  pathname,
  isAdmin,
  onReorder,
  onDragActiveChange,
}: ProjectTreeProps) {
  const routeProject = projects.find((p) =>
    isNavItemActive(pathname, projectPath(p.key)) || isNavItemActive(pathname, projectPath(p._id))
  );
  const [manuallyExpanded, setManuallyExpanded] = useState<string | null>(null);
  const expandedId = manuallyExpanded ?? routeProject?._id ?? null;

  const canReorder = !!onReorder && projects.length > 1;
  const sensors = useSensors(
    // The whole row is the handle and it is full of links, so a drag only begins
    // once the pointer has actually travelled — a plain click still navigates
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
  );

  // An expanded project is several times taller than a collapsed one, and dnd-kit
  // shifts the others by the dragged element's height — so the tree lurches. Everything
  // is collapsed for the duration and put back afterwards.
  const [expandedBeforeDrag, setExpandedBeforeDrag] = useState<string | null>(null);

  function handleDragStart() {
    onDragActiveChange?.(true);
    // manuallyExpanded, not expandedId: the latter falls back to the route's project,
    // so storing it would pin an expansion the user never chose and kill
    // expand-on-navigate for the rest of the session
    setExpandedBeforeDrag(manuallyExpanded);
    setManuallyExpanded("");
  }

  function restoreExpanded() {
    onDragActiveChange?.(false);
    setManuallyExpanded(expandedBeforeDrag);
    setExpandedBeforeDrag(null);
  }

  function handleDragEnd({ active, over }: DragEndEvent) {
    restoreExpanded();
    if (!over) return;
    const next = reorderedIds(
      projects.map((p) => p._id),
      String(active.id),
      String(over.id),
    );
    if (next) onReorder?.(next);
  }

  return (
    <div>
      <div className="mb-1.5 ml-2.5 flex items-center gap-1">
        <Link
          href="/projects"
          className="focus-ring inline-flex min-h-[44px] items-center rounded text-label-caps uppercase text-text-muted transition-colors hover:text-text md:min-h-0"
        >
          Projects
        </Link>
        {isAdmin && (
          <Link
            href="/projects/new"
            title="New project"
            aria-label="New project"
            className="focus-ring ml-auto mr-2.5 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-text-muted transition-colors hover:bg-bg-hover hover:text-text md:min-h-0 md:min-w-0 md:p-0.5"
          >
            <SubIcon icon={Plus} />
          </Link>
        )}
      </div>

      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis, restrictToParentElement]}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={restoreExpanded}
      >
      <SortableContext
        items={projects.map((p) => p._id)}
        strategy={verticalListSortingStrategy}
      >
      {projects.map((project) => {
        const expanded = expandedId === project._id;
        const isRouteProject = routeProject?._id === project._id;
        const base = projectPath(project.key);

        return (
          <SortableProject key={project._id} id={project._id} disabled={!canReorder}>
            {({ setNodeRef, handleProps, style, isDragging }) => (
          <div ref={setNodeRef} style={style}>
            <div
              data-active-project={isRouteProject || undefined}
              data-reorderable={canReorder || undefined}
              {...(canReorder ? handleProps : {})}
              className={`relative flex w-full items-center gap-1.5 rounded-lg pr-2.5 transition-colors hover:bg-bg-hover ${
                isRouteProject && !isDragging ? "bg-bg-hover" : ""
              } ${canReorder ? "cursor-grab touch-pan-y active:cursor-grabbing" : ""} ${
                isDragging ? "bg-bg-card shadow-lg ring-1 ring-border" : ""
              }`}
            >
              <button
                type="button"
                onClick={() => setManuallyExpanded(expanded ? "" : project._id)}
                aria-expanded={expanded}
                aria-label={expanded ? `Collapse ${project.name}` : `Expand ${project.name}`}
                className="focus-ring flex min-h-[44px] min-w-[44px] items-center justify-center rounded text-text-muted opacity-60 md:min-h-0 md:min-w-0 md:p-1.5"
              >
                <ChevronRight
                  aria-hidden
                  className={`h-3 w-3 transition-transform ${expanded ? "rotate-90" : ""}`}
                />
              </button>
              <Link
                href={base}
                className="focus-ring-inset flex min-h-[44px] min-w-0 flex-1 items-center gap-2 rounded py-2 text-sm text-text-muted transition-colors hover:text-text md:min-h-0"
              >
                <span aria-hidden className="text-[15px] leading-none">
                  {project.icon || DEFAULT_PROJECT_ICON}
                </span>
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                <span className="shrink-0 font-mono text-caption text-text-muted">
                  {project.key}
                </span>
              </Link>
            </div>

            {expanded && (
              <div className="mt-1 ml-5 flex flex-col gap-0.5 border-l border-border pl-3">
                {projectSections(project, pathname).map((section) => (
                  <SubItem key={section.label} {...section} />
                ))}
              </div>
            )}
          </div>
            )}
          </SortableProject>
        );
      })}
      </SortableContext>
      </DndContext>
    </div>
  );
}
