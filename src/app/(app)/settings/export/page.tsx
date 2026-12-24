"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/Button";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingRow } from "@/components/settings/SettingRow";

export default function ExportSettingsPage() {
  const router = useRouter();
  const { isAdmin, isLoading: authLoading } = useAuth();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");

  useEffect(() => {
    if (!authLoading && !isAdmin) router.replace("/projects");
  }, [isAdmin, authLoading, router]);

  async function download() {
    setBusy(true);
    setFailure("");
    try {
      const response = await fetch("/api/admin/export?check=1");
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        setFailure(body?.error ?? `The export was refused (${response.status}).`);
        return;
      }
      window.location.assign("/api/admin/export");
    } catch {
      setFailure("The export could not be started. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  if (authLoading || !isAdmin) return null;

  return (
    <SettingsCard title="Download" instanceScoped>
      <SettingRow
        label="Everything, in One File"
        hint="A gzip-compressed file of JSON lines, one per record. A large organisation takes a while. The download is written to the audit log."
      >
        <Button onClick={download} disabled={busy} aria-busy={busy}>
          Download the Export
        </Button>
      </SettingRow>
      {failure && <LoadFailed testId="export-error" message={failure} onRetry={download} />}
    </SettingsCard>
  );
}
