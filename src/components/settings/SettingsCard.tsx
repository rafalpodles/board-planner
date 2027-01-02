"use client";

import { Pill } from "@/components/ui/Pill";

interface SettingsCardProps {
  title: string;
  description?: React.ReactNode;
  instanceScoped?: boolean;
  status?: { label: string; on: boolean };
  danger?: boolean;
  children: React.ReactNode;
}

export function SettingsCard({
  title,
  description,
  instanceScoped,
  status,
  danger,
  children,
}: SettingsCardProps) {
  return (
    <section
      className={`mb-4 rounded-xl border bg-bg-card ${
        danger ? "border-danger/45" : "border-border"
      }`}
    >
      <header
        className={`flex flex-wrap items-center gap-2.5 border-b px-4 py-3 ${
          danger ? "border-danger/30" : "border-border"
        }`}
      >
        <h3 className={`text-title-sm ${danger ? "text-danger" : ""}`}>{title}</h3>
        {instanceScoped && (
          <Pill>Admin</Pill>
        )}
        {status && <Pill tone={status.on ? "on" : "neutral"}>{status.label}</Pill>}
        <span className="flex-1" />
      </header>
      <div className="space-y-4 p-4">
        {description && <p className="max-w-[66ch] text-sm text-text-muted">{description}</p>}
        {children}
      </div>
    </section>
  );
}

export function EmptyState({
  children,
  page = false,
  action,
}: {
  children: React.ReactNode;
  page?: boolean;
  action?: React.ReactNode;
}) {
  return (
    <div
      className={`rounded-lg border border-dashed border-border text-center text-sm text-text-muted ${page ? "px-4 py-12" : "p-4"}`}
    >
      <p>{children}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ListRow({
  children,
  align = "center",
}: {
  children: React.ReactNode;
  align?: "center" | "start";
}) {
  return (
    <div
      className={`flex flex-wrap gap-2.5 rounded-lg border border-border bg-bg-input/30 px-3 py-2.5 ${
        align === "start" ? "items-start" : "items-center"
      }`}
    >
      {children}
    </div>
  );
}
