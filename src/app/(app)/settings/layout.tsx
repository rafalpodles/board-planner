"use client";

import { useMemo, useState } from "react";
import { useOrganisation } from "@/hooks/use-organisation";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { mayLeave, useLeaveGuard } from "@/hooks/use-leave-guard";
import {
  scrollSettingsToTop,
  SettingsShell,
  type SettingsNavGroup,
} from "@/components/settings/SettingsShell";
import { SettingsProvider, useDirtyRegistry } from "@/components/settings/settings-context";
import { SaveBar } from "@/components/settings/SaveBar";
import {
  Bell,
  Bot,
  Building2,
  Download,
  History,
  KeyRound,
  Laptop,
  LogIn,
  Mail,
  Monitor,
  Shield,
  ShieldCheck,
  SlidersVertical,
  Sparkles,
  User,
  Users,
  type LucideIcon,
} from "lucide-react";

interface Section {
  id: string;
  label: string;
  keywords: string;
  icon: LucideIcon;
  /** Absent where the page still draws its own heading and keeps its own width */
  title?: string;
  description?: string;
}

interface SettingsGroup {
  title: string;
  adminOnly?: boolean;
  sections: Section[];
}

// Each admin page guards itself; hiding the group here only keeps the nav honest
const GROUPS: SettingsGroup[] = [
  {
    title: "Account",
    sections: [
      {
        id: "profile",
        label: "Profile",
        title: "Profile",
        description: "How you appear on tasks and comments, and the address mail reaches you at.",
        keywords: "name full name email address username confirm data delete account download",
        icon: User,
      },
      {
        id: "preferences",
        label: "Preferences",
        title: "Preferences",
        description: "How the board looks and behaves for you alone.",
        keywords: "collapse empty columns board layout display",
        icon: SlidersVertical,
      },
      {
        id: "notifications",
        label: "Notifications",
        title: "Notifications",
        description:
          "These apply in every project, unless a project's own Notifications page says otherwise.",
        keywords: "notifications email in-app bell slack discord webhook digest daily grid",
        icon: Bell,
      },
      {
        id: "security",
        label: "Security",
        title: "Security",
        description: "Your password and the providers you sign in with.",
        keywords: "password change sign-in providers google github sso link unlink",
        icon: Shield,
      },
      {
        id: "tokens",
        label: "API Tokens",
        title: "API Tokens",
        description:
          "Tokens for programmatic access (MCP server, CI, scripts), and the apps you connected. Tokens use Bearer authentication.",
        keywords: "api tokens bearer mcp oauth connected apps clients revoke",
        icon: KeyRound,
      },
      {
        id: "machines",
        label: "Machines",
        title: "Machines",
        description:
          "The machines you connected. A machine takes only tasks you assigned to yourself (or asked the PM agent to assign to you) that name an agent, in projects you can reach.",
        keywords: "machines worker mac menubar enrol connect token linux",
        icon: Monitor,
      },
    ],
  },
  {
    title: "Organisation",
    sections: [
      {
        id: "organisation",
        label: "Overview",
        title: "Overview",
        description: "The organisation you are in: its name, plan, people and storage.",
        keywords: "organisation name plan licence subscription storage files billing version",
        icon: Building2,
      },
    ],
  },
  {
    title: "Administration",
    adminOnly: true,
    sections: [
      {
        id: "users",
        label: "Users",
        title: "Users",
        description: "Everyone in this organisation, and the invitations still open. Choose a person to change their role, address or password.",
        keywords: "users people invite invitations groups roles deactivate",
        icon: Users,
      },
      {
        id: "roles",
        label: "Roles",
        title: "Roles",
        description: "The roles a board can grant, and what each one may do.",
        keywords: "roles permissions custom owner member",
        icon: ShieldCheck,
      },
      {
        id: "email",
        label: "Email",
        title: "Email",
        description: "Where this instance's mail is sent from, and whether it arrives.",
        keywords: "email mail smtp server test send",
        icon: Mail,
      },
      {
        id: "agents",
        label: "PM Agents",
        title: "PM Agents",
        description: "Every project in this organisation. Only an admin can change what is on this page.",
        keywords: "pm agent model autonomy lock project",
        icon: Bot,
      },
      {
        id: "ai-keys",
        label: "AI Key",
        title: "AI Key",
        keywords: "ai key openrouter model managed budget",
        icon: Sparkles,
      },
      {
        id: "sso",
        label: "Single Sign-On",
        title: "Single Sign-On",
        description: "How the people in this organisation sign in.",
        keywords: "sso single sign-on oidc provider google github domains sign-up",
        icon: LogIn,
      },
      {
        id: "workers",
        label: "Workers",
        title: "Workers",
        description: "Every worker in this organisation. Only an admin can change what is on this page.",
        keywords: "workers fleet machines runs pause stop",
        icon: Laptop,
      },
      {
        id: "audit",
        label: "Audit Log",
        title: "Audit Log",
        description:
          "What changed across the organisation and who changed it: machines, accounts and how they are signed into. Each project keeps its own log of its settings.",
        keywords: "audit log history changes who when",
        icon: History,
      },
      {
        id: "export",
        label: "Export",
        title: "Export",
        description:
          "Everything this organisation holds, in one file: boards, tasks, comments, people, settings and uploaded files. Passwords, sign-in tokens and links still in flight are left out.",
        keywords: "export download backup gzip json",
        icon: Download,
      },
    ],
  },
];

const matchesQuery = (section: Section, q: string) =>
  `${section.label} ${section.keywords}`.toLowerCase().includes(q);

export default function SettingsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const { isAdmin } = useAuth();
  const { organisation } = useOrganisation();
  const [query, setQuery] = useState("");
  const { register, unregister, pending, total } = useDirtyRegistry();

  useLeaveGuard(total > 0, "Some settings are not saved. Leave without saving them?");

  const section = pathname?.split("/")[2] ?? "";
  // A machine's project picker lives under the fleet console's path, which only an admin's nav lists
  const active = section === "workers" && !isAdmin ? "machines" : section;
  // A sub-page such as a machine's project picker draws its own heading
  const onSectionRoot = pathname === `/settings/${active}`;

  const visible = useMemo(() => GROUPS.filter((g) => !g.adminOnly || isAdmin), [isAdmin]);
  const q = query.trim().toLowerCase();
  const dirtySections = new Set(pending.map((g) => g.section));

  const navItem = (s: Section) => ({
    id: s.id,
    label: s.label,
    href: `/settings/${s.id}`,
    icon: <s.icon aria-hidden className="h-4 w-4 shrink-0" />,
    dirty: dirtySections.has(s.id),
  });

  const groups: SettingsNavGroup[] = visible
    .map((g) => ({
      title: g.title,
      items: g.sections.filter((s) => !q || matchesQuery(s, q)).map(navItem),
    }))
    .filter((g) => g.items.length > 0);

  const meta = visible.flatMap((g) => g.sections).find((s) => s.id === active);
  const heading =
    meta?.title && onSectionRoot ? { title: meta.title, description: meta.description } : undefined;

  function openFirstMatch() {
    const first = visible.flatMap((g) => g.sections).find((s) => matchesQuery(s, q));
    if (first && first.id !== active && mayLeave()) router.push(`/settings/${first.id}`);
  }

  return (
    <SettingsShell
      subtitle={isAdmin && organisation?.named ? `Your account and ${organisation.name}` : "Your account"}
      heading={heading}
      groups={groups}
      pillItems={visible.flatMap((g) => g.sections.map(navItem))}
      active={active}
      search={{ query, onChange: setQuery, onSubmit: q ? openFirstMatch : undefined }}
      sidebarFooter={
        groups.length === 0 && (
          <p className="px-2.5 text-sm text-text-muted">Nothing matches &ldquo;{query}&rdquo;.</p>
        )
      }
      bottomBar={
        <SaveBar
          pending={pending}
          total={total}
          onGoToSection={(id) =>
            id === active ? scrollSettingsToTop() : router.push(`/settings/${id}`)
          }
        />
      }
    >
      <SettingsProvider register={register} unregister={unregister}>
        {children}
      </SettingsProvider>
    </SettingsShell>
  );
}
