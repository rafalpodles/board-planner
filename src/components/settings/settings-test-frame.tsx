"use client";

import { SettingsProvider, useDirtyRegistry } from "./settings-context";
import { SaveBar } from "./SaveBar";

/** What `settings/layout.tsx` gives an account page, for a test that renders the page alone */
export function SettingsTestFrame({
  children,
  onGoToSection = () => {},
}: {
  children: React.ReactNode;
  onGoToSection?: (id: string) => void;
}) {
  const { register, unregister, pending, total } = useDirtyRegistry();
  return (
    <SettingsProvider register={register} unregister={unregister}>
      {children}
      <SaveBar pending={pending} total={total} onGoToSection={onGoToSection} />
    </SettingsProvider>
  );
}
