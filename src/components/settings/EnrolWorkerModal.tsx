"use client";

import { useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useShownBriefly } from "@/hooks/use-shown-briefly";
import { useToast } from "@/components/ui/Toast";
import { Button } from "@/components/ui/Button";
import { DialogActions } from "@/components/ui/DialogActions";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { enrolmentExpiry, enrolmentMintBody, ENROLMENT_LABEL_MAX } from "@/lib/enrolment-view";
import { GETTING_THE_SOFTWARE_URL } from "@/lib/docs-urls";
import { UpgradeLink } from "@/components/settings/UpgradeLink";
import { RECONNECT_ONLY } from "@/lib/machine-limit-copy";

interface MintedEnrolment {
  token: string;
  expiresAt: string;
  reconnectOnly?: boolean;
}

interface EnrolWorkerModalProps {
  open: boolean;
  onClose: () => void;
  title?: string;
}

function GettingTheSoftware() {
  return (
    <a href={GETTING_THE_SOFTWARE_URL} target="_blank" rel="noreferrer" className="text-primary underline">
      Getting the Software
    </a>
  );
}

export function EnrolWorkerModal({ open, onClose, title = "Enrol a Worker" }: EnrolWorkerModalProps) {
  const api = useApi();
  const { toast } = useToast();

  const [label, setLabel] = useState("");
  const [minting, setMinting] = useState(false);
  const [minted, setMinted] = useState<MintedEnrolment | null>(null);
  const { shown: copied, show: showCopied, hide: hideCopied } = useShownBriefly();
  const [limit, setLimit] = useState("");

  async function mint() {
    setMinting(true);
    setLimit("");
    try {
      const res: MintedEnrolment = await api.post(
        "/api/workers/enrolment",
        enrolmentMintBody(label)
      );
      setMinted(res);
    } catch (err) {
      const body = (err as { body?: { feature?: string } }).body;
      if ((err as { status?: number }).status === 402 && body?.feature === "workers.multiple") {
        setLimit((err as Error).message);
        return;
      }
      toast(err instanceof Error ? err.message : "Could not mint an enrolment token", "error");
    } finally {
      setMinting(false);
    }
  }

  async function copy() {
    if (!minted) return;
    try {
      await navigator.clipboard.writeText(minted.token);
      showCopied();
    } catch {
      toast("Copy failed; select the token and copy it manually", "error");
    }
  }

  function close() {
    setMinted(null);
    setLabel("");
    hideCopied();
    setLimit("");
    onClose();
  }

  const expiry = minted ? enrolmentExpiry(minted.expiresAt) : null;

  return (
    <Modal open={open} onClose={close} closeDisabled={minting} title={title} size="lg">
      {!minted ? (
        <div className="space-y-4">
          <p className="text-sm text-text-muted">
            A machine registers itself with a single-use enrolment token, never with your password or
            an API token. The token is good for one hour and for one registration.
          </p>
          <p className="text-sm text-text-muted">
            Nothing installed on that machine yet? Download it: <GettingTheSoftware />.
          </p>
          <Input
            label="Label (Optional)"
            value={label}
            maxLength={ENROLMENT_LABEL_MAX}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Which machine is this for? e.g. build-box-2"
            onKeyDown={(e) => {
              if (e.key === "Enter" && !minting) {
                e.preventDefault();
                mint();
              }
            }}
          />
          {limit && (
            <p role="alert" data-testid="machine-limit" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-text">
              {limit} <UpgradeLink />
            </p>
          )}
          <DialogActions>
            <Button variant="secondary" onClick={close} disabled={minting}>
              Cancel
            </Button>
            <Button onClick={mint} disabled={minting}>
              {minting ? "Minting…" : "Mint Token"}
            </Button>
          </DialogActions>
        </div>
      ) : (
        <div className="space-y-4">
          {minted.reconnectOnly && (
            <p role="status" data-testid="reconnect-only" className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm text-text">
              {RECONNECT_ONLY} <UpgradeLink />
            </p>
          )}
          <div className="bg-warning/10 border border-warning/30 rounded-lg p-4">
            <p className="text-sm font-medium text-warning mb-2">
              Copy this token now. It is shown once and cannot be retrieved again. Only its hash is
              stored, and the first worker that registers with it spends it.
            </p>
            <div className="flex gap-2">
              <code className="flex-1 bg-bg text-sm px-3 py-2 rounded border border-border break-all select-all">
                {minted.token}
              </code>
              <Button size="sm" variant="secondary" onClick={copy}>
                {copied ? "Copied!" : "Copy"}
              </Button>
            </div>
            <p className={`text-xs mt-2 ${expiry?.expired ? "text-danger" : "text-text-muted"}`}>
              Single use · {expiry?.text} (
              {new Date(minted.expiresAt).toLocaleTimeString()})
            </p>
          </div>

          <div className="border border-border rounded-lg p-4 space-y-3 text-sm">
            <p className="font-medium">On the Worker Machine</p>
            <ol className="list-decimal pl-5 space-y-2 text-text-muted">
              <li>
                Install the worker from the latest release: see <GettingTheSoftware />.
              </li>
              <li>
                Write the token to a file, make it readable only by you with{" "}
                <code className="text-text">chmod 600</code>, and point{" "}
                <code className="text-text">CP_ENROLMENT_TOKEN_FILE</code> at it; the worker refuses
                a file anyone else can read. It deletes that file once it has registered, and never
                needs it again.
              </li>
            </ol>
          </div>

          <DialogActions>
            <Button variant="secondary" onClick={close}>
              Done
            </Button>
          </DialogActions>
        </div>
      )}
    </Modal>
  );
}
