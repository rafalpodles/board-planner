"use client";

import { use, useCallback, useEffect, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { useToast } from "@/components/ui/Toast";
import { AuthGuard } from "@/components/AuthGuard";
import { Button } from "@/components/ui/Button";
import { Loading } from "@/components/ui/Spinner";
import { AuthCard } from "@/components/auth/AuthCard";
import { UpgradeLink } from "@/components/settings/UpgradeLink";

interface EnrolProject {
  _id: string;
  name: string;
  key: string;
  repositoryUrl: string;
  workersEnabled: boolean;
  canEnable: boolean;
  locked?: boolean;
}

interface EnrolmentView {
  userCode: string;
  machineName: string;
  machineHost: string;
  status: string;
  expiresAt: string;
  projects: EnrolProject[];
  existingWorker: { mine: boolean } | null;
  /** Why connecting would pass the Free plan's machine limit; null when there is room */
  machineLimit?: string | null;
}

// A machine sent you here, so the page carries no sidebar, no search and no chat: nothing inviting
// you elsewhere mid-decision, and nothing that makes granting a credential look like an ordinary
// page of the app.
function Outcome({ title, detail }: { title: string; detail: string }) {
  return <AuthCard title={title} lead={detail} />;
}

export default function EnrolPage({ params }: { params: Promise<{ userCode: string }> }) {
  return (
    <AuthGuard>
      <Enrol params={params} />
    </AuthGuard>
  );
}

function Enrol({ params }: { params: Promise<{ userCode: string }> }) {
  const { userCode } = use(params);
  const api = useApi();
  const { user } = useAuth();
  const { toast } = useToast();

  const [enrolment, setEnrolment] = useState<EnrolmentView | null>(null);
  const [error, setError] = useState("");
  const [projectId, setProjectId] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<"approved" | "denied" | null>(null);

  const load = useCallback(async () => {
    try {
      setEnrolment(await api.get(`/api/workers/enrolment/device/${userCode}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : "This code is not valid any more");
    }
  }, [api, userCode]);

  useEffect(() => {
    load();
  }, [load]);

  async function decide(deny: boolean) {
    setBusy(true);
    try {
      await api.post(`/api/workers/enrolment/device/${userCode}/approve`,
        deny ? { deny: true } : { projectId });
      setDone(deny ? "denied" : "approved");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not complete this", "error");
    } finally {
      setBusy(false);
    }
  }

  if (error) {
    return (
      <Outcome
        title="That Code Is No Longer Valid"
        detail="Enrolment codes last fifteen minutes. Start again from the app on the machine."
      />
    );
  }

  if (done === "approved") {
    return (
      <Outcome
        title="Connected"
        detail="The machine has its credential and sets up that repository next. More projects are added any time under Settings → Machines. You can close this tab."
      />
    );
  }

  if (done === "denied") {
    return <Outcome title="Refused" detail="Nothing was given to that machine. You can close this tab." />;
  }

  if (!enrolment) {
    return (
      <AuthCard>
        <Loading label="Loading the machine's request" size="lg" className="py-4" />
      </AuthCard>
    );
  }

  const usable = enrolment.projects.filter((p) => p.repositoryUrl);
  const chosen = usable.find((p) => p._id === projectId);
  // A project with machines switched off takes the enrolment and then runs nothing, and nothing on
  // the machine can say why. Said here, before the click, and only where this person cannot fix it.
  const willStaySwitchedOff = !!chosen && !chosen.workersEnabled && !chosen.canEnable;

  return (
    <AuthCard
      title="Connect This Machine?"
      lead={
        <>
          <p>
            A worker on <strong className="text-text">{enrolment.machineName}</strong>
            {enrolment.machineHost && ` (${enrolment.machineHost})`} is asking to run tasks for you.
          </p>
          <p className="mt-1">
            Check it shows the same code:{" "}
            <code className="font-mono text-code text-text">{enrolment.userCode}</code>
          </p>
        </>
      }
      // The machine belongs to whoever connects it, so say whose name it will carry
      footer={user && <>Connecting as {user.fullName || user.username}. The machine acts under this account.</>}
    >
      {enrolment.existingWorker?.mine && (
        <div
          data-testid="already-registered"
          className="mb-6 rounded-control border border-warning/40 bg-warning/10 p-4 text-body text-text"
        >
          This machine already has a worker registered. Connecting replaces its credential, which
          stops the one running there now; it will need restarting from the app.
        </div>
      )}

      {enrolment.existingWorker && !enrolment.existingWorker.mine && (
        <div
          data-testid="belongs-to-somebody-else"
          className="mb-6 rounded-control border border-danger/40 bg-danger/10 p-4 text-body text-text"
        >
          A machine with this name is already enrolled to somebody else, so connecting will be
          refused. If it is yours, ask an admin to release it under Settings → Workers.
        </div>
      )}

      <section>
        <h2 className="text-title-xs text-text">Which repository should it set up first?</h2>
        {/* Where a scope list would be, so it is read as one: this pick is a first checkout, and
            the machine's reach is this account's, whatever is ticked here. */}
        <p className="mt-1 text-body text-text-muted">
          Not a limit on what it may work on: the machine acts under your account and reaches
          every project you can run work on.
        </p>
        <div className="mt-3 space-y-2">
          {usable.length === 0 && (
            <p className="text-body text-text-muted">
              No project names a repository yet. Set one under a project&apos;s Integrations
              settings first; a machine is told which repository to fetch.
            </p>
          )}
          {usable.map((p) => (
            <label
              key={p._id}
              className="flex cursor-pointer items-start gap-3 rounded-control border border-border p-3 hover:border-primary"
            >
              <input
                type="radio"
                name="project"
                className="mt-1"
                checked={projectId === p._id}
                onChange={() => setProjectId(p._id)}
              />
              <span className="min-w-0">
                <span className="block font-medium text-text">
                  {p.name} <span className="text-text-muted">· {p.key}</span>
                </span>
                <span className="block truncate font-mono text-meta text-text-muted">
                  {p.repositoryUrl}
                </span>
              </span>
            </label>
          ))}
        </div>
      </section>

      {willStaySwitchedOff && (
        <div
          data-testid="workers-off-warning"
          className="mt-6 rounded-control border border-warning/40 bg-warning/10 p-4 text-body text-text"
        >
          {chosen?.locked ? (
            <>
              An admin has locked machines off for that project. The machine will connect
              and sit idle until an admin lifts the lock.
            </>
          ) : (
            <>
              That project does not run machines yet, and you cannot turn that on. The machine
              will connect and sit idle until the project&apos;s owner enables it under the
              project&apos;s Workers settings.
            </>
          )}
        </div>
      )}

      {enrolment.machineLimit && (
        <div
          id="machine-limit"
          data-testid="machine-limit"
          className="mt-8 rounded-control border border-warning/40 bg-warning/10 p-4 text-body text-text"
        >
          {enrolment.machineLimit} <UpgradeLink />
        </div>
      )}

      <div className={`${enrolment.machineLimit ? "mt-4" : "mt-8"} space-y-3`}>
        <Button
          size="lg"
          className="w-full"
          disabled={busy || !projectId || !!enrolment.machineLimit}
          aria-describedby={enrolment.machineLimit ? "machine-limit" : undefined}
          onClick={() => decide(false)}
        >
          {busy ? "Connecting…" : "Connect It"}
        </Button>
        <Button variant="secondary" size="lg" className="w-full" disabled={busy} onClick={() => decide(true)}>
          Refuse
        </Button>
      </div>
    </AuthCard>
  );
}
