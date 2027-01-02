"use client";

import { useCallback, useEffect, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useShownBriefly } from "@/hooks/use-shown-briefly";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { useToast } from "@/components/ui/Toast";
import { formatMoment } from "@/lib/connection-health";
import { GITHUB_WEBHOOK_DOCS_URL } from "@/lib/docs-urls";
import type { ApiGithubWebhook, GithubDeliveryResult } from "@/types";

const RESULTS: Record<GithubDeliveryResult, string> = {
  reading: "Reading from GitHub…",
  stored: "The pull request on the board is up to date.",
  ci_unread: "The pull request is up to date, CI is unknown.",
  no_task: "No task here has that pull request.",
  ping: "The webhook works.",
  ignored_event: "Board Planner does not use this event.",
  other_repository: "It was about a repository this board does not list.",
  no_token: "This board has no GitHub token.",
  token_rejected: "GitHub rejected this board's token.",
  paused: "GitHub's rate limit is reached.",
  capped: "This board had too many deliveries this hour.",
  failed: "GitHub could not be read.",
};

const MISSED = new Set<GithubDeliveryResult>(["paused", "capped", "failed"]);

function resultOf({ result, detail }: NonNullable<ApiGithubWebhook["lastDelivery"]>, syncs: boolean, maySync: boolean): string {
  const catchUp = maySync ? "Press Sync Pull Requests Now." : "Ask an owner to sync pull requests.";
  return [RESULTS[result], detail && `${detail}.`, MISSED.has(result) && !syncs && catchUp].filter(Boolean).join(" ");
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
        <h4 className="text-body-strong">Webhook</h4>
        <p className="text-body text-text-muted">
          Updates pull requests and CI within seconds.{" "}
          <a href={GITHUB_WEBHOOK_DOCS_URL} target="_blank" rel="noreferrer" className="text-primary underline">
            How to Set It Up
          </a>
        </p>
      </div>

      {!webhook.address && (
        <p role="status" className="text-body text-warning">
          The operator must set this instance&apos;s address first.
        </p>
      )}

      {webhook.unreadable && (
        <p role="alert" className="text-body text-danger">
          Every delivery is refused: the stored secret cannot be read.
          {webhook.address && " Replace it."}
        </p>
      )}

      {webhook.configured && webhook.address && (
        <>
          <Copyable label="Payload URL" value={webhook.address} />
          {secret && <Copyable label="Secret" value={secret} note="Shown once. Copy it to GitHub now." />}
          <p role="status" className="text-body">
            <span className="font-medium">Last delivery: </span>
            {last ? `${formatMoment(new Date(last.at))} (${last.event}). ${resultOf(last, webhook.syncs, maySync)}` : "never"}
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
        message="GitHub's deliveries will be refused. Delete the webhook there too."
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
      <p className="text-body-strong">{label}</p>
      <div className="flex gap-2">
        <code className="min-w-0 flex-1 select-all break-all rounded-tag border border-border bg-bg px-3 py-2 text-body">
          {value}
        </code>
        <Button size="sm" variant="secondary" aria-label={`Copy ${label}`} onClick={copy}>
          {copied ? "Copied!" : "Copy"}
        </Button>
      </div>
      <span aria-live="polite" className="sr-only">
        {copied ? `${label} copied` : ""}
      </span>
      {note && <p className="text-meta text-text-muted">{note}</p>}
    </div>
  );
}
