"use client";

import { useCallback, useEffect, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useToast } from "@/components/ui/Toast";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { ModelPicker, type ModelCatalogue } from "@/components/settings/ModelPicker";
import { APP_NAME } from "@/lib/brand";
import { useDirtyGroup } from "@/components/settings/settings-context";

export function AiModel() {
  const api = useApi();
  const { toast } = useToast();
  const [catalogue, setCatalogue] = useState<ModelCatalogue | null>(null);
  const [saved, setSaved] = useState("");
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const answer: ModelCatalogue = await api.get("/api/settings/ai-models");
      setCatalogue(answer);
      setSaved(answer.model);
      setValue(answer.model);
    } catch {
      setFailed(true);
    }
  }, [api]);

  useEffect(() => {
    load();
  }, [load]);

  const changed = !!catalogue && value.trim() !== saved;

  useDirtyGroup(
    { id: "ai-model", section: "ai-keys", label: "AI key · Model", count: Number(changed) },
    {
      save: async () => {
        const next = value.trim();
        if (!next) {
          setError("Name a model, or pick one from the list.");
          return;
        }
        setError("");
        try {
          await api.put("/api/settings", { aiModel: next });
          setSaved(next);
          setValue(next);
          toast("Model saved", "success");
        } catch (err) {
          setError(err instanceof Error ? err.message : "Could not save the model.");
        }
      },
      discard: () => {
        setValue(saved);
        setError("");
      },
    }
  );

  if (failed) return <LoadFailed testId="ai-model-error" message="Failed to read the models this key runs." onRetry={load} />;
  if (!catalogue) return null;

  const providers = catalogue.providers && new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(catalogue.providers.map((p) => p.label));
  return (
    <SettingsCard
      title="Model"
      description="One model for the PM agent and for drafting a task with AI. A project can name its own PM model under Settings → PM Agents."
    >
      <div data-testid="ai-model-card" className="space-y-3 sm:max-w-[420px]">
        {catalogue.restricted ? (
          <p className="text-sm text-text-muted" data-testid="ai-model-note">
            {APP_NAME}&apos;s key runs only models from {providers}. To use any other model or provider, add your own OpenRouter key above.
          </p>
        ) : (
          <p className="text-sm text-text-muted" data-testid="ai-model-note">
            Any OpenRouter model runs on this key: pick one from the list or type a name, such as <code>anthropic/claude-haiku-5.5</code>.
          </p>
        )}
        <ModelPicker
          label="Model"
          value={value}
          onChange={(next) => {
            setValue(next);
            setError("");
          }}
          catalogue={catalogue}
        />
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
      </div>
    </SettingsCard>
  );
}
