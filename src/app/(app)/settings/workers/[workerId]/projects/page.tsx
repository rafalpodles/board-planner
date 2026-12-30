"use client";

import { LIST_REFRESH_FAILED } from "@/lib/list-refresh";
import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import { useApi } from "@/hooks/use-api";
import { useAuth } from "@/hooks/use-auth";
import { Checkbox } from "@/components/ui/Checkbox";
import { SettingsHeading } from "@/components/settings/SettingsHeading";
import { EmptyState, SettingsCard } from "@/components/settings/SettingsCard";
import { useDirtyGroup } from "@/components/settings/settings-context";

// Where somebody says which projects a machine works on. A browser screen and not a pane in the
// menubar app, for a reason that is not a preference: ticking a project may mean switching workers
// on for it, and that is the project's owner in an interactive session — which the app, holding only
// the machine's own credential, can never be.

interface CatalogueRow {
  project: string;
  key: string;
  name: string;
  repositoryUrl: string;
  available: boolean;
  workersEnabled: boolean;
  servedHere: boolean;
  wanted: boolean;
  canEnable: boolean;
  locked?: boolean;
}

interface View {
  worker: { _id: string; name: string; host: string };
  catalogue: CatalogueRow[];
}

function leftDisabledMessage(left: string[], rows: CatalogueRow[]): string {
  if (left.length === 0) return "Saved. The app picks this up the next time it connects to the worker.";
  const lockedKeys = new Set(rows.filter((row) => row.locked).map((row) => row.key));
  const locked = left.filter((key) => lockedKeys.has(key));
  const off = left.filter((key) => !lockedKeys.has(key));
  const them = left.length === 1 ? "it" : "them";
  const parts: string[] = [];
  if (off.length) {
    parts.push(
      `${off.join(", ")} ${off.length === 1 ? "does not run machines" : "do not run machines"} yet, and you cannot turn that on`
    );
  }
  if (locked.length) {
    parts.push(
      `${locked.join(", ")} ${locked.length === 1 ? "is" : "are"} locked off by an admin`
    );
  }
  return `Saved. ${parts.join("; ")}; the machine will leave ${them} alone until somebody does.`;
}

export default function MachineProjectsPage() {
  const params = useParams();
  const workerId = String(params.workerId ?? "");
  const api = useApi();
  const { isAdmin } = useAuth();

  const [view, setView] = useState<View | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [savedPicks, setSavedPicks] = useState<Set<string>>(new Set());
  /** Ticked by hand since the last save. A tick turns workers on, even over one already saved */
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  /** Kept apart from `error`: one says the save did not happen, the other that the list is old */
  const [stale, setStale] = useState("");

  useEffect(() => {
    // `picked` is the reader's, and this seeds it. Without the flag a second run of the effect —
    // which Strict Mode does on every mount in development — answers after the reader has ticked
    // a row and puts the server's set back, discarding the tick. The save that follows then sends
    // the old set, and the screen shows no sign of it (BP-553).
    let ignore = false;
    api
      .get(`/api/workers/${workerId}/projects`)
      .then((data: View) => {
        if (ignore) return;
        setView(data);
        const wanted = new Set(data.catalogue.filter((row) => row.wanted).map((row) => row.project));
        setPicked(wanted);
        setSavedPicks(wanted);
      })
      // A failed load has to say so. Left to a `finally` alone this renders as a spinner nobody
      // can get out of, which is the same screen as a server that is simply slow.
      .catch((e: Error) => {
        if (!ignore) setError(e.message || "Could not load this machine's projects");
      });
    return () => {
      ignore = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workerId]);

  function clearOutcome() {
    setSaved("");
    setError("");
    setStale("");
  }

  function toggle(row: CatalogueRow) {
    clearOutcome();
    const flip = (prev: Set<string>) => {
      const next = new Set(prev);
      if (picked.has(row.project)) next.delete(row.project);
      else next.add(row.project);
      return next;
    };
    setPicked(flip);
    setTicked(flip);
  }

  async function save() {
    setError("");
    setStale("");
    let left: string[];
    try {
      const result = await api.put(`/api/workers/${workerId}/projects`, {
        projects: [...picked],
      });
      left = (result?.leftDisabled ?? []) as string[];
      setSaved(leftDisabledMessage(left, view?.catalogue ?? []));
      setSavedPicks(picked);
      setTicked((prev) => new Set([...prev].filter((id) => !picked.has(id))));
    } catch (e) {
      setSaved("");
      setError((e as Error).message || "Could not save");
      // The save bar hears of a failure only from a throw
      throw e;
    }
    // The rows carry what the write did, so a failed re-read does not leave them describing the
    // board as it was — the pending-delete warning outliving the removal it warned about.
    //
    // Downward only. `servedHere` is what the *machine* reported having, and the write records a
    // wish rather than a clone: setting it upward would paint a checkout that does not exist yet
    // and swallow the line saying one is coming. `workersEnabled` is different — the write really
    // does throw that switch, for everything the response did not list as left off.
    setView((prev) =>
      prev
        ? {
            ...prev,
            catalogue: prev.catalogue.map((row) => ({
              ...row,
              servedHere: row.servedHere && picked.has(row.project),
              workersEnabled:
                row.workersEnabled || (picked.has(row.project) && !left.includes(row.key)),
            })),
          }
        : prev
    );
    // A second fact, and a different one: the save landed, so saying "Could not save" here would
    // deny something that happened. All that is wrong is what somebody else may have changed
    try {
      setView(await api.get(`/api/workers/${workerId}/projects`));
    } catch {
      setStale(LIST_REFRESH_FAILED);
    }
  }

  const savedButOff = (row: CatalogueRow) =>
    savedPicks.has(row.project) && picked.has(row.project) && !row.workersEnabled && row.canEnable && !row.locked;
  const changed =
    [...picked].filter((id) => !savedPicks.has(id)).length +
    [...savedPicks].filter((id) => !picked.has(id)).length +
    (view?.catalogue ?? []).filter((row) => savedButOff(row) && ticked.has(row.project)).length;

  useDirtyGroup(
    {
      id: "machine-projects",
      section: isAdmin ? "workers" : "machines",
      label: `Projects for ${view?.worker.name ?? "this machine"}`,
      count: changed,
    },
    {
      save,
      discard: () => {
        clearOutcome();
        setPicked(savedPicks);
        setTicked(new Set());
      },
    }
  );

  if (error && !view) return <p className="text-sm text-danger">{error}</p>;
  if (!view) return <p className="text-sm text-text-muted">Loading…</p>;

  const removing = view.catalogue.filter(
    (row) => row.servedHere && savedPicks.has(row.project) && !picked.has(row.project)
  );
  const adding = view.catalogue.filter((row) => !row.servedHere && picked.has(row.project));

  return (
    <>
      <SettingsHeading
        title={`Projects for ${view.worker.name}`}
        description={view.worker.host || undefined}
        back={
          isAdmin
            ? { href: "/settings/workers", label: "Back to Workers" }
            : { href: "/settings/machines", label: "Back to Machines" }
        }
      />

      <SettingsCard
        title="Projects"
        description="Tick a project and the menubar app on this machine sets up a checkout for it. Untick one and the app offers to remove the checkout, asking on the machine first."
      >
        <p data-testid="without-the-app" className="max-w-[66ch] text-sm text-text-muted">
          A machine run without the app (a Linux box, a container, a worker started by hand) gets no
          checkout from ticking a project here: clone the repository there yourself and list it in
          repos.json.
        </p>

        {view.catalogue.length === 0 ? (
          <EmptyState>You cannot reach any project yet, so there is nothing to give this machine.</EmptyState>
        ) : (
          <div className="space-y-2">
            {view.catalogue.map((row) => (
              <Checkbox
                key={row.project}
                className={`rounded-control border border-border p-3 ${row.available ? "hover:border-primary" : ""}`}
                checked={picked.has(row.project)}
                disabled={!row.available}
                onChange={() => toggle(row)}
                label={
                  <>
                    <span className="block font-medium">
                      {row.name} <span className="text-text-muted">· {row.key}</span>
                      {row.servedHere && <span className="ml-2 text-xs text-text-muted">connected</span>}
                    </span>
                    <span className="block truncate font-mono text-xs text-text-muted">
                      {row.repositoryUrl || "no repository set; add one under the project's Integrations settings"}
                    </span>
                    {row.available && !row.workersEnabled && (
                      <span className="block text-xs text-warning">
                        {row.locked
                          ? "an admin has locked machines off for this project"
                          : !row.canEnable
                            ? "does not run machines yet, and you cannot turn that on"
                            : savedButOff(row) && !ticked.has(row.project)
                              ? "does not run machines yet; untick it and tick it again to turn that on"
                              : "does not run machines yet; ticking it turns that on"}
                      </span>
                    )}
                    {row.servedHere && !picked.has(row.project) && (
                      <span className="block text-xs text-warning">not ticked; the app offers to remove its checkout</span>
                    )}
                  </>
                }
              />
            ))}
          </div>
        )}

        {/* Named by project here and by path on the machine. This screen never learns a path — the
            socket carries none — and the one the server could infer from a heartbeat is matched by a
            looser rule than the one the app deletes by, so naming it here could name the wrong
            directory. Worse than naming none. */}
        {removing.length > 0 && (
          <div className="rounded-lg border border-danger/40 bg-danger/10 p-4 text-sm text-text">
            <p className="font-medium">Saving removes {removing.length === 1 ? "a checkout" : "checkouts"} from this machine:</p>
            <ul className="mt-2 list-disc pl-5">
              {removing.map((row) => (
                <li key={row.project}>
                  {row.name} · {row.key}
                </li>
              ))}
            </ul>
            <p className="mt-2 text-text-muted">
              Saving does not delete anything. The app asks on the machine first, naming every
              directory it is about to remove, and refuses any checkout with uncommitted changes,
              unpushed commits, or a task running in it.
            </p>
          </div>
        )}

        {adding.length > 0 && (
          <p className="text-sm text-text-muted">
            {adding.length === 1 ? "One project" : `${adding.length} projects`} will be cloned by the
            app the next time it connects to the worker.
          </p>
        )}

        {/* The outcome of the click first, then the caveat. And a warning rather than a danger:
            on this page red is what "your action did not happen" looks like */}
        {saved && <p className="text-sm text-text-muted">{saved}</p>}
        {stale && <p className="text-sm text-warning">{stale}</p>}
        {error && <p className="text-sm text-danger">{error}</p>}
      </SettingsCard>
    </>
  );
}
