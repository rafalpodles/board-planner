"use client";

import { useCallback, useEffect, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useShownBriefly } from "@/hooks/use-shown-briefly";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { useToast } from "@/components/ui/Toast";
import { formatMoment } from "@/lib/connection-health";
import type { ApiGithubWebhook, GithubDeliveryResult } from "@/types";

const RESULTS: Record<GithubDeliveryResult, string> = {
  reading: "Received. Board Planner is asking GitHub about it.",
  stored: "The pull request on the board is up to date.",
  ci_unread: "The pull request is up to date, but GitHub did not say what CI found.",
  no_task: "No task here has that pull request, so nothing changed.",
  ping: "GitHub reached this board. The webhook works.",
  ignored_event: "Board Planner does not use this event.",
  other_repository: "It was about a repository this board does not list.",
  no_token: "This board has no GitHub token, so nothing could be read.",
  token_rejected: "GitHub rejected this board's token, so nothing could be read.",
  paused: "GitHub's rate limit is reached.",
  capped: "This board had too many deliveries this hour.",
  failed: "GitHub could not be read.",
};

const MISSED = new Set<GithubDeliveryResult>(["paused", "capped", "failed"]);

function resultOf({ result, detail }: NonNullable<ApiGithubWebhook["lastDelivery"]>, syncs: boolean, maySync: boolean): string {
  const byHand = maySync ? "Press Sync Pull Requests Now to catch up." : "The board catches up when somebody syncs its pull requests.";
  const catchUp = syncs ? "The regular sync will catch up." : byHand;
  return [RESULTS[result], detail && `${detail}.`, MISSED.has(result) && catchUp].filter(Boolean).join(" ");
}

export function GithubWebhook({ projectId, hasToken, maySync }: { projectId: string; hasToken: boolean; maySync: boolean }) {
  const api = useApi();
  const { toast } = useToast();
  const url = `/api/projects/${projectId}/github/webhook-secret`;
  const [webhook, setWebhook] = useState<ApiGithubWebhook | null>(null);
  const [failed, setFailed] = useState(false);
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<"replace" | "remove" | null>(null);

  const load = useCallback(async () => {
    try {
      setWebhook((await api.get(url)) ?? null);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, [api, url]);

  useEffect(() => {
    void load();
    const again = () => void load();
    window.addEventListener("focus", again);
    return () => window.removeEventListener("focus", again);
  }, [load]);

  async function change(work: () => Promise<ApiGithubWebhook & { secret?: string }>, done: string) {
    setBusy(true);
    try {
      const { secret: made, ...next } = await work();
      setWebhook(next);
      setSecret(made ?? "");
      toast(done, "success");
    } catch (error) {
      toast(error instanceof Error ? error.message : "Could not change the webhook secret", "error");
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  }
  const create = (done: string) => change(() => api.post(url, {}), done);

  if (!webhook) return failed && hasToken ? <LoadFailed variant="row" message="Could not load the webhook." onRetry={load} /> : null;
  if (!hasToken && !webhook.configured) return null;
  const last = webhook.lastDelivery;

  return (
    <section aria-label="GitHub Webhook" className="space-y-3 border-t border-border pt-4">
      <div>
        <h4 className="text-sm font-medium">Webhook</h4>
        <p className="text-sm text-text-muted">
          Optional. GitHub tells this board about pull requests and CI within seconds.{" "}
          {webhook.syncs
            ? "Without it, or when a delivery is lost, the board still updates on its regular sync."
            : "The background sync is off on this instance, so without it the board updates only when somebody syncs."}
        </p>
      </div>

      {!webhook.address && (
        <p role="status" className="text-sm text-warning">
          This instance does not know its own address. Its operator sets PUBLIC_ORIGIN first.
        </p>
      )}

      {webhook.unreadable && (
        <p role="alert" className="text-sm text-danger">
          The stored secret can no longer be read, so every delivery is refused.
          {webhook.address && " Replace it and paste the new one into GitHub."}
        </p>
      )}

      {webhook.configured && webhook.address && (
        <>
          <Copyable label="Payload URL" value={webhook.address} />
          {secret && <Copyable label="Secret" value={secret} note="Shown once. Copy it to GitHub now." />}
          {secret && (
            <p className="text-sm text-text-muted">
              On GitHub, open the repository&apos;s Settings, then Webhooks, then Add webhook. Paste both values, choose
              application/json, then Let me select individual events: tick Pull requests, Check runs, Check suites and
              Statuses, and untick Pushes. Repeat it for every repository on this board.
            </p>
          )}
          <p role="status" className="text-sm">
            <span className="font-medium">Last delivery: </span>
            {last ? `${formatMoment(new Date(last.at))} (${last.event}). ${resultOf(last, webhook.syncs, maySync)}` : "never"}
          </p>
          <p className="text-xs text-text-muted">
            A delivery with the wrong secret is refused and not shown here. GitHub lists it under Recent Deliveries.
          </p>
        </>
      )}

      <div className="flex flex-wrap gap-3">
        {webhook.configured ? (
          <>
            {webhook.address && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirming("replace")}>
                Replace Secret
              </Button>
            )}
            <Button size="sm" variant="dangerSecondary" disabled={busy} onClick={() => setConfirming("remove")}>
              Remove Webhook
            </Button>
          </>
        ) : (
          webhook.address && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => create("Webhook secret created")}>
              {busy ? "Creating…" : "Set Up Webhook"}
            </Button>
          )
        )}
      </div>

      <ConfirmDialog
        open={confirming === "replace"}
        onClose={() => setConfirming(null)}
        onConfirm={() => create("New webhook secret: paste it into GitHub")}
        title="Replace Webhook Secret"
        message="Deliveries are refused until GitHub has the new secret."
        confirmLabel="Replace"
        loadingLabel="Replacing…"
        loading={busy}
      />
      <ConfirmDialog
        open={confirming === "remove"}
        onClose={() => setConfirming(null)}
        onConfirm={() => change(() => api.del(url), "Webhook removed")}
        title="Remove Webhook"
        message="This board stops taking deliveries from GitHub. Delete the webhook on GitHub too."
        confirmLabel="Remove"
        loadingLabel="Removing…"
        loading={busy}
      />
    </section>
  );
}

function Copyable({ label, value, note }: { label: string; value: string; note?: string }) {
  const { toast } = useToast();
  const { shown: copied, show: showCopied } = useShownBriefly();

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      showCopied();
    } catch {
      toast("Copy failed; select the text and copy it manually", "error");
    }
  }

  return (
    <div role="group" aria-label={label} className="space-y-1">
      <p className="text-sm font-medium">{label}</p>
      <div className="flex gap-2">
        <code className="min-w-0 flex-1 select-all break-all rounded border border-border bg-bg px-3 py-2 text-sm">
          {value}
        </code>
        <Button size="sm" variant="secondary" aria-label={`Copy ${label}`} onClick={copy}>
          {copied ? "Copied!" : "Copy"}
        </Button>
      </div>
      <span aria-live="polite" className="sr-only">
        {copied ? `${label} copied` : ""}
      </span>
      {note && <p className="text-xs text-text-muted">{note}</p>}
    </div>
  );
}
