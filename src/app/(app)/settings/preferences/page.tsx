"use client";

import { useState, useEffect } from "react";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { useDraft } from "@/hooks/use-draft";
import { useToast } from "@/components/ui/Toast";
import { Loading } from "@/components/ui/Spinner";
import { Switch } from "@/components/ui/Switch";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingRow } from "@/components/settings/SettingRow";
import { useDirtyGroup } from "@/components/settings/settings-context";

export default function PreferencesPage() {
  const api = useApi();
  const { user, refreshUser } = useAuth();
  const { toast } = useToast();

  const draft = useDraft({ collapseEmptyColumns: true });
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (!user) return;
    // Strict Mode runs a mount effect twice, so a second read is in flight while the first paints
    // the switch. A superseded answer landing after a save leaves the screen showing the opposite
    // of what was stored (BP-601, the shape BP-465 measured).
    let ignore = false;
    api
      .get("/api/auth/me")
      .then((data: { collapseEmptyColumns?: boolean }) => {
        if (ignore) return;
        draft.commit({ collapseEmptyColumns: data.collapseEmptyColumns ?? true });
        setLoaded(true);
      })
      .catch(() => {
        if (!ignore) setLoaded(true);
      });
    return () => {
      ignore = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useDirtyGroup(
    { id: "preferences-board", section: "preferences", label: "Preferences · Board", count: draft.count },
    {
      save: async () => {
        const next = draft.value;
        try {
          await api.put("/api/users/me", next);
          draft.commit(next);
          await refreshUser();
          toast("Preference saved", "success");
        } catch {
          toast("Failed to save preference", "error");
        }
      },
      discard: draft.discard,
    }
  );

  if (!loaded) {
    return <Loading label="Loading preferences" />;
  }

  return (
    <SettingsCard title="Board">
      <SettingRow
        label="Collapse empty columns"
        hint="A column with no tasks shrinks to a narrow rail so the columns that hold work get the width. Click a rail to open it for the rest of the session."
      >
        <Switch
          label="Collapse empty columns"
          labelHidden
          checked={draft.value.collapseEmptyColumns}
          dirty={draft.isDirty("collapseEmptyColumns")}
          onChange={(next) => draft.set("collapseEmptyColumns", next)}
        />
      </SettingRow>
    </SettingsCard>
  );
}
