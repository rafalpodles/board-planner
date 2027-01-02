"use client";

import { useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { Button } from "@/components/ui/Button";
import { DialogActions } from "@/components/ui/DialogActions";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { SettingsCard } from "@/components/settings/SettingsCard";
import { SettingRow } from "@/components/settings/SettingRow";

export function YourData({ asksPassword }: { asksPassword: boolean }) {
  const api = useApi();
  const { logout } = useAuth();
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState("");
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  async function download() {
    setDownloading(true);
    setDownloadError("");
    try {
      const response = await fetch("/api/users/me/export");
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        setDownloadError(body?.error ?? `Your data could not be downloaded (${response.status}).`);
        return;
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "my-data.json";
      link.click();
      URL.revokeObjectURL(url);
    } catch {
      setDownloadError("Your data could not be downloaded. Check your connection and try again.");
    } finally {
      setDownloading(false);
    }
  }

  function close() {
    setOpen(false);
    setPassword("");
    setDeleteError("");
  }

  async function deleteAccount() {
    setDeleting(true);
    setDeleteError("");
    try {
      await api.del("/api/users/me", asksPassword ? { currentPassword: password } : {});
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : "Your account could not be deleted.");
      setDeleting(false);
      return;
    }
    const signIn = await logout();
    window.location.assign(signIn ?? "/login");
  }

  return (
    <>
      <SettingsCard title="Your Data">
        <SettingRow
          label="A Copy of Your Data"
          hint="Your details, your comments, your answers to agents' questions, the tasks you created, the changes you made to tasks, your conversations with the PM agent, your personal agents, your sign-in sessions and the apps you connected."
        >
          <Button variant="secondary" onClick={() => void download()} disabled={downloading} aria-busy={downloading}>
            {downloading ? "Preparing…" : "Download My Data"}
          </Button>
          {downloadError && (
            <p role="alert" className="mt-2 text-sm text-danger">
              {downloadError}
            </p>
          )}
        </SettingRow>
      </SettingsCard>

      <SettingsCard title="Delete Account" danger>
        <SettingRow
          label="Delete This Account"
          hint="This cannot be undone. Comments and history you wrote stay on the boards they belong to, under “Deleted user”; your notifications, PM conversations, personal agents and sign-in credentials are removed."
        >
          <Button variant="dangerSecondary" onClick={() => setOpen(true)}>
            Delete My Account
          </Button>
        </SettingRow>
      </SettingsCard>

      <Modal open={open} onClose={close} closeDisabled={deleting} title="Delete Your Account?">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!deleting && (!asksPassword || password)) void deleteAccount();
          }}
        >
          <p className="text-sm text-text-muted mb-4">
            You will be signed out and nobody, you included, can get this account back.
            {asksPassword
              ? " Enter your password to confirm."
              : " You need to have signed in within the last 10 minutes."}
          </p>
          {asksPassword && (
            <Input
              label="Current Password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              autoFocus
            />
          )}
          {deleteError && (
            <p role="alert" className="mt-3 text-sm text-danger">
              {deleteError}
            </p>
          )}
          <DialogActions className="mt-6">
            <Button type="button" variant="secondary" size="sm" onClick={close} disabled={deleting}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" size="sm" disabled={deleting || (asksPassword && !password)}>
              {deleting ? "Deleting…" : "Delete My Account"}
            </Button>
          </DialogActions>
        </form>
      </Modal>
    </>
  );
}
