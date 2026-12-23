"use client";

import { mayLeave } from "@/hooks/use-leave-guard";
import Link from "next/link";
import Image from "next/image";
import { usePathname, useRouter } from "next/navigation";
import { useState, useRef, useEffect, useLayoutEffect, useCallback } from "react";
import { useAuth } from "@/hooks/use-auth";
import { useApi } from "@/hooks/use-api";
import { useTheme } from "@/components/ThemeProvider";
import { usePollWhileVisible } from "@/hooks/use-poll-while-visible";
import { useFocusTrap } from "@/hooks/use-focus-trap";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useMoreBelow } from "@/hooks/use-more-below";
import { bottomFade } from "@/lib/scroll-fade";
import { isNavItemActive } from "@/lib/nav-active";
import { useProjects } from "@/hooks/use-projects";
import { useSetupGuide } from "@/hooks/use-setup-guide";
import { SetupGuideCard, SetupGuidePanel } from "./SetupGuide";
import { projectRefFromPathname } from "@/lib/urls";
import { useOrganisation } from "@/hooks/use-organisation";
import { PlanBadge } from "./PlanBadge";
import { ProjectTree } from "./ProjectTree";
import { ProjectRail } from "./ProjectRail";
import { FleetPanel } from "./FleetPanel";
import { APP_NAME } from "@/lib/brand";
import { avatarStyle } from "@/lib/avatar-color";

const ICONS = {
  myTasks:
    "M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2",
  bell: "M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9",
  search: "M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z",
  settings:
    "M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z",
  settingsInner: "M15 12a3 3 0 11-6 0 3 3 0 016 0z",
  logout: "M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1",
  collapse: "M9 4v16M4 6a2 2 0 012-2h12a2 2 0 012 2v12a2 2 0 01-2 2H6a2 2 0 01-2-2V6z",
  chevronUp: "M5 15l7-7 7 7",
  close: "M6 18L18 6M6 6l12 12",
  sun: "M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z",
  moon: "M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z",
  monitor:
    "M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z",
  check: "M5 13l4 4L19 7",
  agents: "M9 3v2m6-2v2M9 19v2m6-2v2M3 9h2m-2 6h2m14-6h2m-2 6h2M8 8h8v8H8z",
} as const;

const THEME_OPTIONS = [
  { value: "light", label: "Light", icon: ICONS.sun },
  { value: "dark", label: "Dark", icon: ICONS.moon },
  { value: "system", label: "System", icon: ICONS.monitor },
] as const;

const MODE_KEY = "sidebar-mode";
const LEGACY_COLLAPSED_KEY = "sidebar-collapsed";
const HOVER_INTENT_MS = 120;

export type SidebarMode = "expanded" | "hover" | "collapsed";

const MODE_OPTIONS: { value: SidebarMode; label: string }[] = [
  { value: "expanded", label: "Expanded" },
  { value: "hover", label: "Expand on hover" },
  { value: "collapsed", label: "Collapsed" },
];

function readMode(): SidebarMode {
  const stored = localStorage.getItem(MODE_KEY);
  if (stored === "expanded" || stored === "hover" || stored === "collapsed") return stored;
  return localStorage.getItem(LEGACY_COLLAPSED_KEY) === "1" ? "collapsed" : "expanded";
}

function Icon({ d, className = "" }: { d: string; className?: string }) {
  return (
    <svg
      className={`shrink-0 ${className}`}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      viewBox="0 0 24 24"
    >
      <path strokeLinecap="round" strokeLinejoin="round" d={d} />
    </svg>
  );
}

interface NavItemProps {
  icon: string;
  label: string;
  collapsed: boolean;
  active?: boolean;
  badge?: React.ReactNode;
  /** A row is a link, unless it acts on this page — then it is a button */
  href?: string;
  onClick?: () => void;
  keyshortcuts?: string;
}

function NavItem({
  href,
  onClick,
  icon,
  label,
  active = false,
  collapsed,
  badge,
  keyshortcuts,
}: NavItemProps) {
  const className = `focus-ring flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm transition-colors md:min-h-0 ${
    collapsed ? "justify-center" : ""
  } ${
    active ? "bg-primary/15 font-semibold text-text" : "text-text-muted hover:bg-bg-hover hover:text-text"
  }`;

  const body = (
    <>
      <Icon d={icon} className={`h-[17px] w-[17px] ${active ? "text-primary" : ""}`} />
      {!collapsed && <span className="flex-1 truncate">{label}</span>}
      {!collapsed && badge}
    </>
  );

  if (!href) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={collapsed ? label : undefined}
        aria-label={label}
        aria-keyshortcuts={keyshortcuts}
        className={className}
      >
        {body}
      </button>
    );
  }

  return (
    <Link
      href={href}
      title={collapsed ? label : undefined}
      aria-current={active ? "page" : undefined}
      className={className}
    >
      {body}
    </Link>
  );
}

interface SidebarProps {
  mobileOpen: boolean;
  onNavigate: () => void;
  onCloseMobile: () => void;
  /** Focus goes back to whatever opened the drawer */
  menuButtonRef?: React.RefObject<HTMLElement | null>;
  onOpenSearch: () => void;
}

export function Sidebar({
  mobileOpen,
  onNavigate,
  onCloseMobile,
  menuButtonRef,
  onOpenSearch,
}: SidebarProps) {
  const { user, isAdmin, logout } = useAuth();
  const { projects, reorder } = useProjects();
  const { organisation } = useOrganisation();
  const { preference, setPreference } = useTheme();
  const pathname = usePathname() ?? "";
  const router = useRouter();
  const api = useApi();

  const [mode, setMode] = useState<SidebarMode>("expanded");
  const [narrowMode, setNarrowMode] = useState<Exclude<SidebarMode, "expanded">>("collapsed");
  const [hovered, setHovered] = useState(false);
  const [focusedWithin, setFocusedWithin] = useState(false);
  const arrivedByTab = useRef(false);
  const [dragging, setDragging] = useState(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const returnFocusToCard = useRef(false);
  const focusPanelOnMount = useRef(false);
  useEffect(() => {
    returnFocusToCard.current = false;
    focusPanelOnMount.current = false;
  });
  const [unreadCount, setUnreadCount] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const [navScroller, setNavScroller] = useState<HTMLElement | null>(null);
  const navMoreBelow = useMoreBelow(navScroller);

  useLayoutEffect(() => {
    const stored = readMode();
    setMode(stored);
    if (stored !== "expanded") setNarrowMode(stored);
  }, []);

  useEffect(() => {
    const note = (e: KeyboardEvent) => {
      arrivedByTab.current = e.key === "Tab";
    };
    const forget = () => {
      arrivedByTab.current = false;
    };
    document.addEventListener("keydown", note, true);
    document.addEventListener("pointerdown", forget, true);
    return () => {
      document.removeEventListener("keydown", note, true);
      document.removeEventListener("pointerdown", forget, true);
    };
  }, []);

  useEffect(
    () => () => {
      if (hoverTimer.current) clearTimeout(hoverTimer.current);
    },
    [],
  );

  const chooseMode = useCallback((next: SidebarMode) => {
    localStorage.setItem(MODE_KEY, next);
    setMode(next);
    if (next !== "expanded") setNarrowMode(next);
  }, []);

  const toggleCollapsed = useCallback(() => {
    setGuideOpen(false);
    chooseMode(mode === "expanded" ? narrowMode : "expanded");
  }, [chooseMode, mode, narrowMode]);

  function startHover(e: React.PointerEvent) {
    if (e.pointerType !== "mouse" || mode !== "hover" || hoverTimer.current) return;
    hoverTimer.current = setTimeout(() => {
      hoverTimer.current = null;
      setHovered(true);
    }, HOVER_INTENT_MS);
  }

  function endHover() {
    if (hoverTimer.current) {
      clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
    setHovered(false);
  }

  useEffect(() => {
    if (!menuOpen) return;
    function onClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", onClickOutside);
    return () => document.removeEventListener("mousedown", onClickOutside);
  }, [menuOpen]);

  const fetchUnreadCount = useCallback(async () => {
    try {
      const { count } = await api.get("/api/notifications/unread-count");
      setUnreadCount(count);
    } catch {
      // silent
    }
  }, [api]);

  usePollWhileVisible(fetchUnreadCount, 30_000, !!user);

  // Below md the sidebar is an overlay over the page, so it owes the page a
  // modal's contract. Above md it is part of the layout and owes it nothing.
  const asideRef = useRef<HTMLElement>(null);
  const isMobile = useMediaQuery("(max-width: 767px)");
  const isDrawer = isMobile && mobileOpen;

  useFocusTrap({
    active: isDrawer,
    containerRef: asideRef,
    onEscape: onCloseMobile,
    returnFocusTo: menuButtonRef,
  });

  const projectRef = projectRefFromPathname(pathname);
  const { guide, hide: hideGuide } = useSetupGuide(projectRef, pathname, !!user);

  useEffect(() => setGuideOpen(false), [projectRef]);

  if (!user) return null;

  // The drawer is always full width, so the icon-only rail is a desktop-only state
  const peeking = mode === "hover" && (hovered || focusedWithin || menuOpen || dragging);
  // The guide is read in the full sidebar, which opens for it without changing what the person chose
  const guideOpenNow = guideOpen && !!guide && !!projectRef;
  const compact = (mode === "collapsed" || (mode === "hover" && !peeking)) && !mobileOpen && !guideOpenNow;
  const floats = mode === "hover";

  const isActive = (href: string) => isNavItemActive(pathname, href);

  // With the guide open on a rail the person chose, the button gives the guide up and nothing else
  const guideOnRail = guideOpenNow && mode !== "expanded" && !isDrawer;
  const collapseButton = () => {
    if (guideOnRail) setGuideOpen(false);
    else toggleCollapsed();
  };

  const drawerAwareCollapseLabel = guideOnRail
    ? "Close setup guide"
    : isDrawer
    ? "Close navigation"
    : mode === "hover"
      ? "Pin sidebar open"
      : mode === "collapsed"
        ? "Expand sidebar"
        : "Collapse sidebar";

  return (
    <>
      {floats && <div aria-hidden className="hidden w-14 shrink-0 md:block" />}
    <aside
      ref={asideRef}
      onPointerEnter={startHover}
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse") endHover();
      }}
      onFocus={() => {
        if (mode === "hover" && arrivedByTab.current) setFocusedWithin(true);
      }}
      onBlur={(e) => {
        if (!asideRef.current?.contains(e.relatedTarget as Node | null)) setFocusedWithin(false);
      }}
      tabIndex={isDrawer ? -1 : undefined}
      role={isDrawer ? "dialog" : undefined}
      aria-modal={isDrawer ? true : undefined}
      aria-label={isDrawer ? "Navigation" : undefined}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("a")) onNavigate();
      }}
      className={`fixed inset-y-0 left-0 z-50 flex w-[260px] shrink-0 flex-col border-r border-border bg-bg transition-transform md:h-dvh md:translate-x-0 md:transition-[width] ${
        floats ? "md:fixed md:top-0 md:z-[45]" : "md:sticky md:top-0 md:z-30"
      } ${mobileOpen ? "translate-x-0" : "-translate-x-full"} ${
        compact ? "md:w-14" : "md:w-[260px]"
      } ${floats && (peeking || guideOpenNow) ? "md:shadow-xl" : ""}`}
    >
      <div
        className={`flex items-center gap-2 px-3.5 pb-2.5 pt-3.5 ${
          compact ? "flex-col justify-center px-0" : ""
        }`}
      >
        <Link
          href="/projects"
          aria-label={compact ? APP_NAME : undefined}
          title={compact ? APP_NAME : undefined}
          className="focus-ring flex min-h-[44px] min-w-0 items-center gap-2 rounded md:min-h-0"
        >
          <Image src="/logo.svg" alt="" width={24} height={24} />
          {!compact && <span className="truncate text-title-sm">{APP_NAME}</span>}
        </Link>
        <button
          onClick={isDrawer ? onCloseMobile : collapseButton}
          title={drawerAwareCollapseLabel}
          aria-label={drawerAwareCollapseLabel}
          className={`focus-ring flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-text-muted transition-colors hover:bg-bg-hover hover:text-text md:min-h-0 md:min-w-0 md:p-1 ${
            compact ? "" : "ml-auto"
          }`}
        >
          <Icon d={isDrawer ? ICONS.close : ICONS.collapse} className="h-4 w-4" />
        </button>
      </div>
      {organisation?.named && !compact && (
        <Link
          href="/settings/organisation"
          title={organisation.name}
          data-testid="sidebar-organisation"
          className="focus-ring mx-2.5 mb-2 truncate rounded px-1 text-xs font-medium text-text-muted hover:text-text"
        >
          {organisation.name}
        </Link>
      )}

      {guide && projectRef && guideOpenNow ? (
        <SetupGuidePanel
          guide={guide}
          projectRef={projectRef}
          focusOnMount={focusPanelOnMount.current}
          onClose={() => {
            returnFocusToCard.current = true;
            setGuideOpen(false);
          }}
          onHide={() => {
            setGuideOpen(false);
            void hideGuide();
          }}
        />
      ) : (
      <nav
        ref={setNavScroller}
        style={bottomFade(navMoreBelow)}
        className="flex flex-1 flex-col gap-4 overflow-y-auto scroll-pb-7 px-2.5 pb-2.5"
      >
        <div>
          {/* In the drawer this is a page like the two rows under it, because the phone's
              magnifier goes to the same page and one screen must not offer two searches.
              With a keyboard the palette is the better tool, so it stays. */}
          {isDrawer ? (
            <NavItem
              href="/search"
              icon={ICONS.search}
              label="Search"
              active={isActive("/search")}
              collapsed={compact}
            />
          ) : (
            <NavItem
              icon={ICONS.search}
              label="Search"
              collapsed={compact}
              onClick={onOpenSearch}
              keyshortcuts="Meta+K Control+K"
            />
          )}
          <NavItem
            href="/my-tasks"
            icon={ICONS.myTasks}
            label="My Tasks"
            active={isActive("/my-tasks")}
            collapsed={compact}
          />
          <NavItem
            href="/notifications"
            icon={ICONS.bell}
            label="Notifications"
            active={isActive("/notifications")}
            collapsed={compact}
            badge={
              unreadCount > 0 ? (
                <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-danger-solid px-1 text-caption font-semibold text-white">
                  {unreadCount > 99 ? "99+" : unreadCount}
                </span>
              ) : undefined
            }
          />
        </div>

        {compact ? (
          <ProjectRail projects={projects} pathname={pathname} />
        ) : (
          <ProjectTree
            projects={projects}
            pathname={pathname}
            isAdmin={isAdmin}
            onReorder={isAdmin ? reorder : undefined}
            onDragActiveChange={setDragging}
          />
        )}

        <div hidden={compact}>
          <FleetPanel />
        </div>
      </nav>
      )}

      {guide && !guideOpenNow && (
        <SetupGuideCard
          guide={guide}
          compact={compact}
          focusOnMount={returnFocusToCard.current}
          onOpen={() => {
            focusPanelOnMount.current = true;
            setGuideOpen(true);
          }}
        />
      )}

      <PlanBadge compact={compact} />

      <div className="px-2.5 pb-2.5">
        <NavItem
          href="/agents"
          icon={ICONS.agents}
          label="Agents"
          active={isActive("/agents")}
          collapsed={compact}
        />
      </div>

      <div className="border-t border-border p-2.5" ref={menuRef}>
        <div className="relative">
          <button
            onClick={() => setMenuOpen((v) => !v)}
            aria-label={`Account menu: ${user.fullName}`}
            aria-expanded={menuOpen}
            title={compact ? user.fullName : undefined}
            className={`focus-ring flex min-h-[44px] w-full items-center gap-2 rounded-lg p-1 text-left transition-colors hover:bg-bg-hover md:min-h-0 ${
              compact ? "justify-center" : ""
            }`}
          >
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-caption font-semibold uppercase text-text"
              style={avatarStyle(user.username || user.fullName)}
            >
              {user.fullName.charAt(0)}
            </span>
            {!compact && (
              <>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-dense font-medium">{user.fullName}</span>
                  <span className="block truncate text-caption text-text-muted">{user.role}</span>
                </span>
                <Icon
                  d={ICONS.chevronUp}
                  className={`h-4 w-4 text-text-muted transition-transform ${
                    menuOpen ? "" : "rotate-180"
                  }`}
                />
              </>
            )}
          </button>

          {menuOpen && (
            <div className="absolute bottom-full left-0 z-50 mb-1 w-full min-w-40 overflow-hidden rounded-lg border border-border bg-bg-card py-1 shadow-lg">
              <Link
                href="/settings"
                onClick={() => setMenuOpen(false)}
                className="focus-ring-inset flex min-h-[44px] items-center gap-2 px-3 py-2 text-sm text-text-muted hover:bg-bg-hover hover:text-text md:min-h-0"
              >
                <Icon d={ICONS.settings} className="h-4 w-4" />
                Settings
              </Link>
              <div role="group" aria-label="Sidebar" className="border-t border-border py-1">
                {MODE_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    onClick={() => chooseMode(option.value)}
                    aria-pressed={mode === option.value}
                    className="focus-ring-inset flex min-h-[44px] w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-text-muted hover:bg-bg-hover hover:text-text md:min-h-0"
                  >
                    <span className="flex-1">{option.label}</span>
                    {mode === option.value && <Icon d={ICONS.check} className="h-4 w-4" />}
                  </button>
                ))}
              </div>
              <div role="group" aria-label="Theme" className="border-y border-border py-1">
                {THEME_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    onClick={() => setPreference(option.value)}
                    aria-pressed={preference === option.value}
                    className="focus-ring-inset flex min-h-[44px] w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-text-muted hover:bg-bg-hover hover:text-text md:min-h-0"
                  >
                    <Icon d={option.icon} className="h-4 w-4" />
                    <span className="flex-1">{option.label}</span>
                    {preference === option.value && <Icon d={ICONS.check} className="h-4 w-4" />}
                  </button>
                ))}
              </div>
              <button
                onClick={async () => {
                  setMenuOpen(false);
                  if (!mayLeave()) return;
                  const signIn = await logout();
                  if (signIn) window.location.assign(`${signIn}/?switch`);
                  else router.replace("/login");
                }}
                className="focus-ring-inset flex min-h-[44px] w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-text-muted hover:bg-bg-hover hover:text-text md:min-h-0"
              >
                <Icon d={ICONS.logout} className="h-4 w-4" />
                Logout
              </button>
            </div>
          )}
        </div>
      </div>
    </aside>
    </>
  );
}
