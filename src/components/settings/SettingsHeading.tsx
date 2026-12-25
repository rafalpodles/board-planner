import Link from "next/link";
import { buttonClasses } from "@/components/ui/Button";

export interface SettingsSectionHeading {
  title: string;
  description?: React.ReactNode;
  /** The section a sub-page belongs to; a page the nav lists has none */
  back?: { href: string; label: string };
}

export function SettingsHeading({ title, description, back }: SettingsSectionHeading) {
  return (
    <header className="mb-4">
      <h2 className="text-title-lg [overflow-wrap:anywhere]">{title}</h2>
      {description && <p className="max-w-[66ch] text-sm text-text-muted">{description}</p>}
      {back && (
        <Link href={back.href} className={`${buttonClasses("linkMuted")} mt-1 underline`}>
          {back.label}
        </Link>
      )}
    </header>
  );
}
