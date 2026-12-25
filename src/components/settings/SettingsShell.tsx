"use client";

import Link from "next/link";
import { Search } from "lucide-react";
import { PageHeader } from "@/components/shell/PageHeader";
import { Input } from "@/components/ui/Input";
import {
  SectionPillsNav,
  pillClass,
  useScrollActivePillIntoView,
} from "./SectionPills";
import { SettingsHeading, type SettingsSectionHeading } from "./SettingsHeading";

export interface SettingsNavItem {
  id: string;
  label: string;
  /** Set when the section is its own route; without it the shell asks `onSelect` to switch */
  href?: string;
  icon?: React.ReactNode;
  dirty?: boolean;
}

export interface SettingsNavGroup {
  title?: string;
  items: SettingsNavItem[];
}

interface SettingsShellProps {
  title?: string;
  subtitle?: React.ReactNode;
  /** The open section's title and one-line description, above its cards */
  heading?: SettingsSectionHeading;
  /** Drives the sidebar; a surface that filters it passes `pillItems` for the unfiltered row */
  groups: SettingsNavGroup[];
  active: string;
  onSelect?: (id: string) => void;
  pillItems?: SettingsNavItem[];
  /** Narrows the nav; the shell draws the field, the caller decides what matches */
  search?: { query: string; onChange: (query: string) => void; onSubmit?: () => void };
  sidebarTop?: React.ReactNode;
  sidebarFooter?: React.ReactNode;
  /**
   * A bar stuck to the foot of the content column. The column fills the page and nothing is padded
   * under the bar, so however short the section it rests where it sticks, and the PM launcher's
   * raise holds (BP-783).
   */
  bottomBar?: React.ReactNode;
  /** For a section that is one table with more columns than the default frame holds */
  wide?: boolean;
  children: React.ReactNode;
}

/**
 * The app's scroll container is `main`, not the window, so the `window.scrollTo` this replaces had
 * never moved anything (BP-405). It lives here because the shell already encodes the same geometry
 * in the sticky offset its pill row uses, and both settings surfaces wear the shell.
 *
 * Deliberately a function the caller invokes rather than an effect on `active`: the project page's
 * section search changes `active` on every keystroke and must NOT scroll, so a shell that scrolled
 * whenever `active` moved would break searching without failing anything.
 */
export function scrollSettingsToTop() {
  document.getElementById("main-content")?.scrollTo({ top: 0, behavior: "smooth" });
}

function DirtyDot({ className = "" }: { className?: string }) {
  return (
    <span
      // The dot lives inside the section's nav button, so without this its `title` folds into that
      // button's accessible name and "Board" is announced as "Board Unsaved changes". The five
      // markers BP-450 dealt with were spelled `title="Unsaved"`; this one was worded differently
      // and a grep for that string missed it. The dirty state is already conveyed by the section's
      // own contents, so there is nothing to replace it with here.
      aria-hidden="true"
      title="Unsaved changes"
      className={`h-1.5 w-1.5 shrink-0 rounded-full bg-warning ${className}`}
    />
  );
}

export function SettingsSearch({
  query,
  onChange,
  onSubmit,
}: NonNullable<SettingsShellProps["search"]>) {
  return (
    <div className="relative mb-3">
      <Search
        aria-hidden
        className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted"
      />
      <Input
        type="search"
        size="sm"
        value={query}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && onSubmit) {
            e.preventDefault();
            onSubmit();
          }
        }}
        placeholder="Search settings"
        aria-label="Search settings"
        className="pl-8"
      />
    </div>
  );
}

/**
 * The layout both settings surfaces wear: page header, sticky sidebar from lg, sticky pill
 * row below it: beside the app's own sidebar, a second one at 768px left a row 160px. It owns the shape and nothing else — which sections exist, who may see them
 * and how switching one works stay with the caller, because the account pages are real routes
 * and the project page keeps every section mounted for its save bar.
 *
 * It exists because BP-365 pinned the pill row on one surface and left the other scrolling
 * away with the page: two hand-rolled copies of one layout only ever agree by accident.
 */
export function SettingsShell({
  title = "Settings",
  subtitle,
  heading,
  search,
  groups,
  active,
  onSelect,
  pillItems,
  sidebarTop,
  sidebarFooter,
  bottomBar,
  wide = false,
  children,
}: SettingsShellProps) {
  const activePill = useScrollActivePillIntoView(active);
  const pills = pillItems ?? groups.flatMap((g) => g.items);

  function sidebarItem(item: SettingsNavItem) {
    const isActive = item.id === active;
    const className = `focus-ring flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors ${
      isActive
        ? "bg-primary/15 font-semibold text-text"
        : "text-text-muted hover:bg-bg-hover hover:text-text"
    }`;
    const inner = (
      <>
        {item.icon && (
          <span className={isActive ? "text-primary" : ""}>{item.icon}</span>
        )}
        <span className="flex-1 truncate">{item.label}</span>
        {item.dirty && <DirtyDot />}
      </>
    );

    return item.href ? (
      <Link
        key={item.id}
        href={item.href}
        onClick={scrollSettingsToTop}
        aria-current={isActive ? "page" : undefined}
        className={className}
      >
        {inner}
      </Link>
    ) : (
      <button
        key={item.id}
        type="button"
        onClick={() => onSelect?.(item.id)}
        aria-current={isActive ? "page" : undefined}
        className={className}
      >
        {inner}
      </button>
    );
  }

  function pill(item: SettingsNavItem) {
    const isActive = item.id === active;
    const inner = (
      <>
        {item.label}
        {item.dirty && <DirtyDot className="ml-1.5 inline-block align-middle" />}
      </>
    );

    return item.href ? (
      <Link
        key={item.id}
        ref={isActive ? activePill : undefined}
        href={item.href}
        onClick={scrollSettingsToTop}
        aria-current={isActive ? "page" : undefined}
        className={pillClass(isActive)}
      >
        {inner}
      </Link>
    ) : (
      <button
        key={item.id}
        type="button"
        ref={isActive ? activePill : undefined}
        onClick={() => onSelect?.(item.id)}
        aria-current={isActive ? "page" : undefined}
        className={pillClass(isActive)}
      >
        {inner}
      </button>
    );
  }

  const headingBlock = heading && <SettingsHeading {...heading} />;

  return (
    <div className={bottomBar ? "-mt-2 flex flex-1 flex-col md:mt-0" : "-mt-2 pb-8 md:mt-0"}>
      <PageHeader title={title} subtitle={subtitle} />

      <div
        data-settings-frame
        className={`${bottomBar ? "flex flex-1 flex-col " : ""}${wide ? "max-w-content-wide" : "max-w-content-default"} box-content px-2 md:px-6 lg:grid lg:grid-cols-[236px_minmax(0,1fr)] lg:gap-7`}
      >
        <nav
          data-settings-nav="sidebar"
          className="hidden lg:sticky lg:top-4 lg:block lg:self-start"
          aria-label="Settings sections"
        >
          {search && <SettingsSearch {...search} />}
          {sidebarTop}
          {groups.map((group, i) => (
            <div key={group.title ?? i} className="mb-4">
              {group.title && (
                <h2 className="mb-1.5 ml-2.5 text-label-caps uppercase text-text-muted">
                  {group.title}
                </h2>
              )}
              <div className="space-y-0.5">{group.items.map(sidebarItem)}</div>
            </div>
          ))}
          {sidebarFooter}
        </nav>

        {/* A sticky offset is measured from the scrollport's content box, so these numbers have to
            equal the padding on the app's `main` — `p-2`, and `px-4 py-6` from `md` — and the
            frame's own gutter. Get them wrong and the row parks off the top edge;
            `e2e/settings-mobile-nav.spec.ts` is what catches it. */}
        <SectionPillsNav className="sticky -top-2 z-30 -mx-4 -mt-2 mb-3 border-b border-border bg-bg px-4 py-3 md:-top-6 md:-mx-10 md:px-10 lg:hidden">
          {pills.map(pill)}
        </SectionPillsNav>

        {bottomBar ? (
          <div className="flex min-w-0 flex-1 flex-col">
            <div>
              {headingBlock}
              {children}
            </div>
            <div aria-hidden="true" data-testid="bottom-bar-spacer" className="min-h-8 flex-1" />
            {bottomBar}
          </div>
        ) : (
          <div className="min-w-0">
            {headingBlock}
            {children}
          </div>
        )}
      </div>
    </div>
  );
}
