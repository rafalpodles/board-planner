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

interface Section {
  id: string;
  label: string;
  keywords: string;
  icon: string;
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
        icon: "M20 21v-2a4 4 0 00-4-4H8a4 4 0 00-4 4v2M12 11a4 4 0 100-8 4 4 0 000 8z",
      },
      {
        id: "preferences",
        label: "Preferences",
        title: "Preferences",
        description: "How the board looks and behaves for you alone.",
        keywords: "collapse empty columns board layout display",
        icon: "M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6",
      },
      {
        id: "notifications",
        label: "Notifications",
        title: "Notifications",
        description:
          "These apply in every project, unless a project's own Notifications page says otherwise.",
        keywords: "notifications email in-app bell slack discord webhook digest daily grid",
        icon: "M15 17h5l-1.4-1.4A2 2 0 0118 14.2V11a6 6 0 00-4-5.7V5a2 2 0 10-4 0v.3C7.7 6.2 6 8.4 6 11v3.2c0 .5-.2 1-.6 1.4L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9",
      },
      {
        id: "security",
        label: "Security",
        title: "Security",
        description: "Your password and the providers you sign in with.",
        keywords: "password change sign-in providers google github sso link unlink",
        icon: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
      },
      {
        id: "tokens",
        label: "API tokens",
        title: "API tokens",
        description:
          "Tokens for programmatic access (MCP server, CI, scripts), and the apps you connected. Tokens use Bearer authentication.",
        keywords: "api tokens bearer mcp oauth connected apps clients revoke",
        icon: "M15 7a2 2 0 012 2m4 0a6 6 0 01-7.7 5.7L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.6a1 1 0 01.3-.7l6-6A6 6 0 1121 9z",
      },
      {
        id: "machines",
        label: "Machines",
        title: "Machines",
        description:
          "The machines you connected. A machine takes only tasks you assigned to yourself (or asked the PM agent to assign to you) that name an agent, in projects you can reach.",
        keywords: "machines worker mac menubar enrol connect token linux",
        icon: "M4 5h16v11H4zM8 20h8M12 16v4",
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
        icon: "M3 21h18M5 21V7l7-4 7 4v14M9 9h1M14 9h1M9 13h1M14 13h1M9 17h1M14 17h1",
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
        keywords: "users people invite invitations groups roles deactivate",
        icon: "M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2M9 11a4 4 0 100-8 4 4 0 000 8zM23 21v-2a4 4 0 00-3-3.9M16 3.1a4 4 0 010 7.8",
      },
      {
        id: "roles",
        label: "Roles",
        title: "Roles",
        description: "The roles a board can grant, and what each one may do.",
        keywords: "roles permissions custom owner member",
        icon: "M9 12l2 2 4-4M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
      },
      {
        id: "email",
        label: "Email",
        title: "Email",
        description: "Where this instance's mail is sent from, and whether it arrives.",
        keywords: "email mail smtp server test send",
        icon: "M4 4h16a2 2 0 012 2v12a2 2 0 01-2 2H4a2 2 0 01-2-2V6a2 2 0 012-2zM22 6l-10 7L2 6",
      },
      {
        id: "agents",
        label: "PM agents",
        title: "PM agents",
        description: "Every project in this organisation. Only an admin can change what is on this page.",
        keywords: "pm agent model autonomy lock project",
        icon: "M12 7V4M6 7h12a2 2 0 012 2v8a2 2 0 01-2 2H6a2 2 0 01-2-2V9a2 2 0 012-2zM9 13h.01M15 13h.01",
      },
      {
        id: "ai-keys",
        label: "AI key",
        title: "AI key",
        keywords: "ai key openrouter model managed budget",
        icon: "M12 3l1.9 4.6L18.5 9l-4.6 1.9L12 15.5l-1.9-4.6L5.5 9l4.6-1.4L12 3z",
      },
      {
        id: "sso",
        label: "Single sign-on",
        title: "Single sign-on",
        description: "How the people in this organisation sign in.",
        keywords: "sso single sign-on oidc provider google github domains sign-up",
        icon: "M15 3h4a2 2 0 012 2v14a2 2 0 01-2 2h-4M10 17l5-5-5-5M15 12H3",
      },
      {
        id: "workers",
        label: "Workers",
        keywords: "workers fleet machines runs pause stop",
        icon: "M4 7h16M4 12h16M4 17h7",
      },
      {
        id: "audit",
        label: "Audit log",
        keywords: "audit log history changes who when",
        icon: "M12 21a9 9 0 100-18 9 9 0 000 18zM12 7v5l3 2",
      },
      {
        id: "export",
        label: "Export",
        title: "Export",
        description:
          "Everything this organisation holds, in one file: boards, tasks, comments, people, settings and uploaded files. Passwords, sign-in tokens and links still in flight are left out.",
        keywords: "export download backup gzip json",
        icon: "M12 3v12m0 0l-4-4m4 4l4-4M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2",
      },
    ],
  },
];

function NavIcon({ d }: { d: string }) {
  return (
    <svg
      className="h-4 w-4 shrink-0"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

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
  const onSectionRoot = pathname === `/settings/${section}`;

  const visible = useMemo(() => GROUPS.filter((g) => !g.adminOnly || isAdmin), [isAdmin]);
  const q = query.trim().toLowerCase();
  const dirtySections = new Set(pending.map((g) => g.section));

  const navItem = (s: Section) => ({
    id: s.id,
    label: s.label,
    href: `/settings/${s.id}`,
    icon: <NavIcon d={s.icon} />,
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
      frame={meta && !meta.title ? "full" : "default"}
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
