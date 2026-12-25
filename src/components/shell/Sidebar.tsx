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
import { IconButton } from "@/components/ui/IconButton";
import { Pill } from "@/components/ui/Pill";
import {
  Bell,
  Check,
  ChevronUp,
  Cpu,
  ListTodo,
  LogOut,
  Monitor,
  Moon,
  PanelLeftClose,
  Search,
  Settings,
  Sun,
  X,
  type LucideIcon,
} from "lucide-react";


const THEME_OPTIONS = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
] as const;

const MODE_KEY = "sidebar-mode";
const LEGACY_COLLAPSED_KEY = "sidebar-collapsed";
const HOVER_INTENT_MS = 120;

export type SidebarMode = "expanded" | "hover" | "collapsed";

const MODE_OPTIONS: { value: SidebarMode; label: string }[] = [
  { value: "expanded", label: "Expanded" },
  { value: "hover", label: "Expand on Hover" },
  { value: "collapsed", label: "Collapsed" },
];

function readMode(): SidebarMode {
  const stored = localStorage.getItem(MODE_KEY);
  if (stored === "expanded" || stored === "hover" || stored === "collapsed") return stored;
  return localStorage.getItem(LEGACY_COLLAPSED_KEY) === "1" ? "collapsed" : "expanded";
}

interface NavItemProps {
  icon: LucideIcon;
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
  icon: NavIcon,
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
      <NavIcon aria-hidden className={`h-[17px] w-[17px] shrink-0 ${active ? "text-primary" : ""}`} />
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
        <IconButton
          size="xs"
          compactFrom="md"
          onClick={isDrawer ? onCloseMobile : collapseButton}
          title={drawerAwareCollapseLabel}
          aria-label={drawerAwareCollapseLabel}
          className={compact ? "" : "ml-auto"}
        >
          {isDrawer ? (
            <X aria-hidden className="h-4 w-4" />
          ) : (
            <PanelLeftClose aria-hidden className="h-4 w-4" />
          )}
        </IconButton>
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
              icon={Search}
              label="Search"
              active={isActive("/search")}
              collapsed={compact}
            />
          ) : (
            <NavItem
              icon={Search}
              label="Search"
              collapsed={compact}
              onClick={onOpenSearch}
              keyshortcuts="Meta+K Control+K"
            />
          )}
          <NavItem
            href="/my-tasks"
            icon={ListTodo}
            label="My Tasks"
            active={isActive("/my-tasks")}
            collapsed={compact}
          />
          <NavItem
            href="/notifications"
            icon={Bell}
            label="Notifications"
            active={isActive("/notifications")}
            collapsed={compact}
            badge={
              unreadCount > 0 ? (
                <Pill tone="alert">{unreadCount > 99 ? "99+" : unreadCount}</Pill>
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
          icon={Cpu}
          label="Agents"
          active={isActive("/agents")}
          collapsed={compact}
        />
      </div>

      <div className="border-t border-border p-2.5" ref={menuRef}>
        <div className="relative">
          <button
            type="button"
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
                <ChevronUp
                  aria-hidden
                  className={`h-4 w-4 shrink-0 text-text-muted transition-transform ${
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
                <Settings aria-hidden className="h-4 w-4 shrink-0" />
                Settings
              </Link>
              <div role="group" aria-label="Sidebar" className="border-t border-border py-1">
                {MODE_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => chooseMode(option.value)}
                    aria-pressed={mode === option.value}
                    className="focus-ring-inset flex min-h-[44px] w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-text-muted hover:bg-bg-hover hover:text-text md:min-h-0"
                  >
                    <span className="flex-1">{option.label}</span>
                    {mode === option.value && <Check aria-hidden className="h-4 w-4 shrink-0" />}
                  </button>
                ))}
              </div>
              <div role="group" aria-label="Theme" className="border-y border-border py-1">
                {THEME_OPTIONS.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => setPreference(option.value)}
                    aria-pressed={preference === option.value}
                    className="focus-ring-inset flex min-h-[44px] w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-text-muted hover:bg-bg-hover hover:text-text md:min-h-0"
                  >
                    <option.icon aria-hidden className="h-4 w-4 shrink-0" />
                    <span className="flex-1">{option.label}</span>
                    {preference === option.value && <Check aria-hidden className="h-4 w-4 shrink-0" />}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={async () => {
                  setMenuOpen(false);
                  if (!mayLeave()) return;
                  const signIn = await logout();
                  if (signIn) window.location.assign(`${signIn}/?switch`);
                  else router.replace("/login");
                }}
                className="focus-ring-inset flex min-h-[44px] w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-text-muted hover:bg-bg-hover hover:text-text md:min-h-0"
              >
                <LogOut aria-hidden className="h-4 w-4 shrink-0" />
                Sign Out
              </button>
            </div>
          )}
        </div>
      </div>
    </aside>
    </>
  );
}
