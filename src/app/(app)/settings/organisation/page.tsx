"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { useOrganisation } from "@/hooks/use-organisation";
import { ORGANISATION_NAME_MAX } from "@/lib/organisation-name";
import { Input } from "@/components/ui/Input";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { useToast } from "@/components/ui/Toast";
import { LicenceDetails, type LicenceSummary } from "@/components/settings/LicenceDetails";
import { Subscription } from "@/components/settings/Subscription";
import { StorageUsage } from "@/components/settings/StorageUsage";
import { StorageFiles } from "@/components/settings/StorageFiles";
import { BuildVersion } from "@/components/settings/BuildVersion";
import { Loading } from "@/components/ui/Spinner";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingRow } from "@/components/settings/SettingRow";
import { useDirtyGroup } from "@/components/settings/settings-context";

export default function OrganisationSettingsPage() {
  const api = useApi();
  const { isAdmin, isLoading: authLoading } = useAuth();
  const { organisation, failed, reload, rename } = useOrganisation();
  const { toast } = useToast();

  const [name, setName] = useState("");
  const [licence, setLicence] = useState<LicenceSummary | null>(null);
  const [licenceFailed, setLicenceFailed] = useState(false);
  const [filesDeleted, setFilesDeleted] = useState(0);

  // The name, not the summary: the summary is read again while a payment is followed, and an unsaved edit stays
  const organisationName = organisation?.name;
  useEffect(() => {
    if (organisationName !== undefined) setName(organisationName);
  }, [organisationName]);

  const loadLicence = useCallback(async () => {
    setLicenceFailed(false);
    try {
      setLicence(await api.get("/api/admin/licence"));
    } catch {
      setLicenceFailed(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Read again when the plan changes under the page, as it does when a payment is followed
  const planKey = `${organisation?.plan}|${organisation?.planEndsAt}|${organisation?.subscription ?? ""}`;
  useEffect(() => {
    if (!authLoading && isAdmin) void loadLicence();
  }, [authLoading, isAdmin, loadLicence, planKey]);

  const renamed = !!organisation && isAdmin && name.replace(/\s+/g, " ").trim() !== organisation.name;

  useDirtyGroup(
    { id: "organisation-name", section: "organisation", label: "Organisation · Name", count: Number(renamed) },
    {
      save: async () => {
        if (!name.trim()) {
          toast("The organisation needs a name", "error");
          return;
        }
        try {
          await rename(name.trim());
          toast("Organisation renamed", "success");
        } catch (err) {
          toast(err instanceof Error && err.message ? err.message : "Could not rename the organisation", "error");
        }
      },
      discard: () => setName(organisation?.name ?? ""),
    }
  );

  if (failed) {
    return (
      <LoadFailed
        testId="organisation-settings-error"
        message="Failed to read the organisation, so this page cannot show it."
        onRetry={reload}
      />
    );
  }
  if (authLoading || !organisation) {
    return <Loading label="Loading the organisation" />;
  }

  return (
    <div data-testid="organisation-page">
      <SettingsCard title="Organisation">
        {isAdmin ? (
          <SettingRow label="Name" htmlFor="organisationName">
            <Input
              id="organisationName"
              value={name}
              dirty={renamed}
              error={renamed && !name.trim() ? "A name is required." : undefined}
              maxLength={ORGANISATION_NAME_MAX}
              onChange={(e) => setName(e.target.value)}
              data-testid="organisation-name-input"
            />
          </SettingRow>
        ) : (
          <SettingRow label="Name">
            <p className="pt-0.5 text-sm break-words" data-testid="organisation-name">{organisation.name}</p>
          </SettingRow>
        )}
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 pt-1 text-sm">
          {organisation.address && (
            <>
              <dt className="text-text-muted">Address</dt>
              <dd className="min-w-0 break-all" data-testid="organisation-address">{organisation.address}</dd>
            </>
          )}
          <dt className="text-text-muted">Plan</dt>
          <dd data-testid="organisation-plan">{organisation.plan === "pro" ? "Pro" : "Free"}</dd>
          {organisation.members !== undefined && (
            <>
              <dt className="text-text-muted">People</dt>
              <dd className="tabular-nums" data-testid="organisation-members">{organisation.members}</dd>
              <dt className="text-text-muted">Boards</dt>
              <dd className="tabular-nums" data-testid="organisation-projects">{organisation.projects}</dd>
              <StorageUsage key={`${planKey}|${filesDeleted}`} />
            </>
          )}
          <BuildVersion />
        </dl>
        {organisation.members !== undefined && <StorageFiles onDeleted={() => setFilesDeleted((count) => count + 1)} />}
      </SettingsCard>

      {isAdmin && (
        <div data-testid="licence-page">
          <SettingsCard
            title="Licence"
            instanceScoped
            description={
              organisation.cloud
                ? undefined
                : "Read from LICENCE_KEY in the environment. To change it, set the variable and restart."
            }
          >
            {organisation.cloud && <Subscription />}
            {licenceFailed ? (
              <LoadFailed
                testId="licence-settings-error"
                message="Failed to read the licence, so this page cannot say which plan this organisation is on."
                onRetry={loadLicence}
              />
            ) : licence === null ? (
              <div className="h-8" />
            ) : (
              <LicenceDetails licence={licence} />
            )}
          </SettingsCard>
        </div>
      )}

      {isAdmin && (
        <SettingsCard title="Export" instanceScoped>
          <p className="text-sm text-text-muted">
            Everything this organisation holds, in one file:{" "}
            <Link href="/settings/export" className="text-primary underline">
              Settings → Export
            </Link>
            .
          </p>
        </SettingsCard>
      )}
    </div>
  );
}
