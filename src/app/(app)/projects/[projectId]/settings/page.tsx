"use client";

import { holds, type Permission } from "@/lib/permissions";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { useToast } from "@/components/ui/Toast";
import { ApiProject } from "@/types";
import {
  SettingsProvider,
  useDirtyRegistry,
} from "@/components/settings/settings-context";
import { SaveBar } from "@/components/settings/SaveBar";
import { GeneralSection } from "./sections/GeneralSection";
import { BoardSection } from "./sections/BoardSection";
import { TaskFieldsSection } from "./sections/TaskFieldsSection";
import { IntegrationsSection } from "./sections/IntegrationsSection";
import { NotificationsSection } from "./sections/NotificationsSection";
import { PmAgentSection } from "./sections/PmAgentSection";
import { WorkersSection } from "./sections/WorkersSection";
import { TriageSection } from "./sections/TriageSection";
import { AuditSection } from "./sections/AuditSection";
import { ImportSection } from "./sections/ImportSection";
import {
  scrollSettingsToTop,
  SettingsShell,
  type SettingsNavGroup,
} from "@/components/settings/SettingsShell";
import { SettingsStats } from "./sections/types";
import { BoardLoadFailed } from "@/components/ui/LoadFailed";
import { useLeaveGuard } from "@/hooks/use-leave-guard";
import { Loading } from "@/components/ui/Spinner";
import {
  Bell,
  Bot,
  Columns3,
  History,
  Import,
  Laptop,
  Link2,
  SlidersHorizontal,
  Sparkles,
  Tag,
  type LucideIcon,
} from "lucide-react";

interface SectionMeta {
  id: string;
  label: string;
  title: string;
  blurb: string;
  keywords: string;
  access: Permission | readonly Permission[];
  icon: React.ReactNode;
}

function sectionIcon(Glyph: LucideIcon) {
  return <Glyph aria-hidden className="h-4 w-4 shrink-0" />;
}

// The sections that print a task or usage count
const COUNTS_NEEDED = new Set(["general", "board", "fields"]);

const SECTIONS: SectionMeta[] = [
  {
    id: "general",
    label: "General",
    title: "General",
    blurb:
      "What this project is called, who can change its settings, how to take a copy out and how to remove it.",
    keywords: "name key icon description owner admins access role roles delete rename export download backup copy",
    access: ["project.settings", "member.manage", "project.export", "project.delete"],
    icon: sectionIcon(SlidersHorizontal),
  },
  {
    id: "board",
    label: "Board",
    title: "Board",
    blurb:
      "Columns on the Kanban board. Automation (Claude Code, the PM agent, webhooks) follows the role you map a column to, not its name.",
    keywords:
      "columns status role backlog approved active review blocked done order",
    access: "column.manage",
    icon: sectionIcon(Columns3),
  },
  {
    id: "fields",
    label: "Task fields",
    title: "Task fields",
    blurb:
      "The vocabulary tasks are described with: what they are, what part of the product they touch, and any extra fields you need.",
    keywords:
      "categories custom fields templates tags dropdown required estimate velocity story points size sprint",
    access: ["field.edit", "category.edit", "template.edit"],
    icon: sectionIcon(Tag),
  },
  {
    id: "notifications",
    label: "Notifications",
    title: "My notifications",
    blurb:
      "What this project sends to you. Personal: each member has their own, and it overrides the global grid for this board only.",
    keywords: "notifications email in-app slack discord mute per project personal grid matrix",
    // Deliberately not projectAdmin: this is the reader's own preference, so every member has one
    access: "project.read",
    icon: sectionIcon(Bell),
  },
  {
    id: "integrations",
    label: "Integrations",
    title: "Integrations",
    blurb:
      "Connect the board to the places work actually happens: code hosting and the team's shared chat channel.",
    keywords:
      "github gitlab token webhook slack discord notifications pull request merge sync repo",
    access: "integration.manage",
    icon: sectionIcon(Link2),
  },
  {
    id: "workers",
    label: "Workers",
    title: "Workers",
    blurb:
      "Whether autonomous workers may run this project's approved tasks, and how they should behave.",
    keywords: "worker agent autonomous merge branch diff model gates checkout repository lock",
    access: "worker.manage",
    icon: sectionIcon(Laptop),
  },
  {
    id: "pm",
    label: "PM agent",
    title: "PM agent",
    blurb:
      "A chat-driven project manager that can review the board on its own and act on tasks.",
    keywords:
      "pm agent autonomy board review frequency interval schedule model context notes mcp openrouter usage timezone links",
    access: "pm.manage",
    icon: sectionIcon(Bot),
  },
  {
    id: "triage",
    label: "AI triage",
    title: "AI triage",
    blurb: "Suggestions for who should take a new task and how to file it, from the task's own text.",
    keywords: "ai triage assignee category suggest auto apply new task intake pro",
    access: "project.settings",
    icon: sectionIcon(Sparkles),
  },
  {
    id: "import",
    label: "Import",
    title: "Import",
    blurb:
      "Bring tasks in from another tracker. Check shows what would happen without writing anything; importing tells nobody and can be run again to update.",
    keywords: "import migrate jira bundle json move tasks bulk",
    access: "project.import",
    icon: sectionIcon(Import),
  },
  {
    id: "audit",
    label: "Audit log",
    title: "Audit log",
    blurb: "Every settings change on this project, newest first.",
    keywords: "audit log history changes who when activity",
    access: "audit.read",
    icon: sectionIcon(History),
  },
];

export default function ProjectSettingsPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const api = useApi();
  const { isAdmin, user } = useAuth();
  const { toast } = useToast();

  const [project, setProject] = useState<ApiProject | null>(null);
  const [loadFailure, setLoadFailure] = useState<unknown>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [section, setSection] = useState("");
  const [query, setQuery] = useState("");
  const [stats, setStats] = useState<SettingsStats | null>(null);

  const { register, unregister, pending, total } = useDirtyRegistry();

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const oauthResult = params.get("mcp_oauth");
    if (oauthResult) {
      if (oauthResult === "ok")
        toast("MCP OAuth connection established", "success");
      else
        toast(
          `MCP OAuth failed: ${oauthResult.replace(/^error:/, "")}`,
          "error",
        );
      setSection("pm");
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}?section=pm`,
      );
    } else {
      const requested = params.get("section");
      if (requested) setSection(requested);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A link to another section of this page, such as the setup guide's, is a soft navigation on it
  const requestedSection = useSearchParams()?.get("section") ?? "";
  const lastRequested = useRef(requestedSection);
  useEffect(() => {
    if (requestedSection === lastRequested.current) return;
    lastRequested.current = requestedSection;
    if (requestedSection) {
      setSection(requestedSection);
      scrollSettingsToTop();
    }
  }, [requestedSection]);

  // Strict Mode's first mount read can answer after a save and put the old project back (BP-784)
  useEffect(() => {
    let current = true;
    api
      .get(`/api/projects/${projectId}`)
      .then((loaded) => {
        if (current) setProject(loaded);
      })
      .catch((error) => {
        if (current) setLoadFailure(error);
      });
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, loadAttempt]);

  const patchProject = useCallback(
    (
      patch: Partial<ApiProject> | ((prev: ApiProject) => Partial<ApiProject>),
    ) => {
      setProject((p) =>
        p ? { ...p, ...(typeof patch === "function" ? patch(p) : patch) } : p,
      );
    },
    [],
  );

  const replaceProject = useCallback(
    (next: ApiProject) => setProject(next),
    [],
  );

  const visible = useMemo(() => {
    if (!project) return [];
    return SECTIONS.filter((s) => {
      return (typeof s.access === "string" ? [s.access] : s.access).some((p) => holds(project, p));
    });
  }, [project, isAdmin]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return visible;
    return visible.filter((s) =>
      `${s.label} ${s.keywords}`.toLowerCase().includes(q),
    );
  }, [visible, query]);

  const active = useMemo(() => {
    if (visible.some((s) => s.id === section)) return section;
    return visible[0]?.id ?? "";
  }, [visible, section]);

  const goToSection = useCallback((id: string, scroll = true) => {
    // The address below is this page's own doing, not a link arriving
    lastRequested.current = id;
    setSection(id);
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}?section=${id}`,
    );
    if (scroll) scrollSettingsToTop();
  }, []);

  // /stats runs several aggregations, so it is only paid for once a section that
  // prints a count is opened — and then shared, rather than fetched three times
  useEffect(() => {
    if (stats || !COUNTS_NEEDED.has(active)) return;
    api
      .get(`/api/projects/${projectId}/stats`)
      .then(setStats)
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, stats, projectId]);

  useLeaveGuard(total > 0, "Some settings are not saved. Leave without saving them?");

  const dirtySections = useMemo(
    () => new Set(pending.map((g) => g.section)),
    [pending]
  );

  if (loadFailure) {
    return (
      <BoardLoadFailed
        reason={loadFailure}
        onRetry={() => {
          setLoadFailure(null);
          setLoadAttempt((n) => n + 1);
        }}
      />
    );
  }

  if (!project) {
    return <Loading label="Loading project settings" />;
  }

  const activeMeta = visible.find((s) => s.id === active);
  const sectionProps = {
    projectId,
    project,
    patchProject,
    replaceProject,
    isAdmin,
    currentUserId: user?._id,
    stats,
  };

  const navItem = (s: SectionMeta) => ({
    id: s.id,
    label: s.label,
    icon: s.icon,
    dirty: dirtySections.has(s.id),
  });

  const groups: SettingsNavGroup[] =
    matches.length > 0 ? [{ title: "Project", items: matches.map(navItem) }] : [];

  return (
    <SettingsShell
      groups={groups}
      pillItems={visible.map(navItem)}
      active={active}
      onSelect={goToSection}
      bottomBar={<SaveBar pending={pending} total={total} onGoToSection={goToSection} />}
      sidebarTop={
        <div className="relative mb-3">
          <input
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              const q = e.target.value.trim().toLowerCase();
              if (!q) return;
              const first = visible.find((s) =>
                `${s.label} ${s.keywords}`.toLowerCase().includes(q),
              );
              if (first) goToSection(first.id, false);
            }}
            placeholder="Search settings..."
            aria-label="Search settings"
            className="focus-ring w-full rounded-lg border border-border bg-bg-input px-3 py-2 text-sm placeholder:text-text-muted"
          />
        </div>
      }
      sidebarFooter={
        <>
          {matches.length === 0 && (
            <p className="px-2.5 text-sm text-text-muted">
              Nothing matches &ldquo;{query}&rdquo;.
            </p>
          )}

          {visible.length < SECTIONS.length && (
            <p className="mt-4 px-2.5 text-caption leading-snug text-text-muted">
              The rest of this project&apos;s settings need a role that can change them.
            </p>
          )}
        </>
      }
    >
      {activeMeta && (
        <header className="mb-3">
          <h2 className="text-title-lg tracking-tight">{activeMeta.title}</h2>
          <p className="max-w-[62ch] text-sm text-text-muted">{activeMeta.blurb}</p>
        </header>
      )}

      <SettingsProvider register={register} unregister={unregister}>
        {visible.map((s) => (
          <div key={s.id} className={s.id === active ? "" : "hidden"}>
            {s.id === "general" && <GeneralSection {...sectionProps} />}
            {s.id === "board" && <BoardSection {...sectionProps} />}
            {s.id === "fields" && <TaskFieldsSection {...sectionProps} />}
            {s.id === "notifications" && <NotificationsSection {...sectionProps} />}
            {s.id === "integrations" && <IntegrationsSection {...sectionProps} />}
            {s.id === "workers" && <WorkersSection {...sectionProps} />}
            {s.id === "pm" && <PmAgentSection {...sectionProps} />}
            {s.id === "triage" && <TriageSection {...sectionProps} />}
            {s.id === "import" && <ImportSection {...sectionProps} />}
            {s.id === "audit" && (
              <AuditSection projectId={projectId} active={active === "audit"} />
            )}
          </div>
        ))}
      </SettingsProvider>
    </SettingsShell>
  );
}
