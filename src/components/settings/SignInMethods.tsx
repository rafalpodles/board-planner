"use client";

import { useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useToast } from "@/components/ui/Toast";
import { Button } from "@/components/ui/Button";
import { SettingsCard } from "./SettingsCard";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";

export interface LinkedIdentity {
  _id: string;
  provider: string;
  label: string;
  email: string;
  linkedAt: string;
  lastUsedAt: string | null;
}

export function SignInMethods({
  identities,
  onChanged,
}: {
  identities: LinkedIdentity[];
  onChanged: () => void;
}) {
  const api = useApi();
  const { toast } = useToast();
  const [unlinking, setUnlinking] = useState<LinkedIdentity | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function unlink() {
    if (!unlinking || busy) return;
    setBusy(true);
    setError("");
    try {
      await api.del(`/api/users/me/identities/${unlinking._id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "It could not be unlinked");
      setBusy(false);
      return;
    }
    setBusy(false);
    toast(`${unlinking.label} unlinked`, "success");
    setUnlinking(null);
    onChanged();
  }

  if (identities.length === 0) return null;

  return (
    <SettingsCard title="Sign-in providers">
      <div className="divide-y divide-border">
        {identities.map((identity) => (
          <div key={identity._id} className="flex flex-wrap items-center gap-3 py-3 first:pt-0 last:pb-0">
            <div className="min-w-0 flex-1">
              <p className="text-title-xs">{identity.label}</p>
              <p className="text-xs text-text-muted break-all">{identity.email}</p>
            </div>
            <Button
              size="sm"
              variant="dangerSecondary"
              aria-label={`Unlink ${identity.label}`}
              onClick={() => {
                setError("");
                setUnlinking(identity);
              }}
            >
              Unlink
            </Button>
          </div>
        ))}
      </div>
      <ConfirmDialog
        open={!!unlinking}
        onClose={() => setUnlinking(null)}
        onConfirm={unlink}
        title="Unlink sign-in provider"
        message={`You will no longer sign in here with ${unlinking?.label ?? ""}.`}
        confirmLabel="Unlink"
        loadingLabel="Unlinking…"
        loading={busy}
        error={error}
      />
    </SettingsCard>
  );
}
