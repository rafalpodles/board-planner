"use client";

import { useId, useCallback, useEffect, useRef, useState } from "react";
import { openLayerCount } from "@/lib/focus-trap";
import { useApi } from "@/hooks/use-api";
import { usePanelClamp } from "@/hooks/use-panel-clamp";
import { useToast } from "@/components/ui/Toast";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { ApiSavedView } from "@/types";
import { projectPath } from "@/lib/urls";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Input } from "@/components/ui/Input";
import { Pill } from "@/components/ui/Pill";
import { ChevronDown } from "lucide-react";

export interface ViewSnapshot {
  filters: Record<string, unknown>;
  search: string;
  sortField: string;
  sortDir: "asc" | "desc";
  viewMode: "board" | "list";
  groupBy: string;
  sprintScope: string;
  hiddenColumns: string[];
}

interface ViewsMenuProps {
  projectId: string;
  projectRef: string;
  canShare: boolean;
  /** False for a role that may apply the board's views but not save, change or delete one */
  canSave?: boolean;
  snapshot: () => ViewSnapshot;
  /** The view every board has */
  now: ApiSavedView;
  onApply: (view: ApiSavedView) => void;
}

const action = "min-h-11 underline sm:min-h-6";

interface OpenViewProps {
  view: ApiSavedView;
  onOpen: (view: ApiSavedView) => void;
  about?: string;
}

function OpenView({ view, onOpen, about }: OpenViewProps) {
  const id = useId();
  return (
    <button
      type="button"
      onClick={() => onOpen(view)}
      className="focus-ring min-h-11 min-w-0 flex-1 truncate rounded px-1 py-1 text-left text-dense font-medium text-text hover:bg-bg-input sm:min-h-0"
      title={view.name}
      aria-labelledby={`${id}-name`}
      aria-describedby={about && `${id}-about`}
    >
      <span id={`${id}-name`}>{view.name}</span>
      {about && (
        <span id={`${id}-about`} className="block truncate text-caption font-normal text-text-muted">
          {about}
        </span>
      )}
    </button>
  );
}

export function ViewsMenu({ projectId, projectRef, canShare, canSave = true, snapshot, now, onApply }: ViewsMenuProps) {
  const api = useApi();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [views, setViews] = useState<ApiSavedView[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [name, setName] = useState("");
  const [withSearch, setWithSearch] = useState(false);
  const [share, setShare] = useState(false);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [removing, setRemoving] = useState<ApiSavedView | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelEl = useRef<HTMLDivElement | null>(null);
  const loadSeq = useRef(0);
  const panel = usePanelClamp(open);
  const base = `/api/projects/${projectId}/views`;

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const loaded = (await api.get(base)) as ApiSavedView[];
      if (seq !== loadSeq.current) return;
      setViews(loaded);
      setFailed(false);
    } catch {
      if (seq === loadSeq.current) setFailed(true);
    }
  }, [api, base]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  useEffect(() => {
    if (open) panelEl.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function outside(e: MouseEvent) {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    }
    // Capture phase and stopped, so the board's own Escape (which clears the selection) does not
    // also fire; a dialog opened from here keeps the key for itself
    function escape(e: KeyboardEvent) {
      if (e.key !== "Escape" || openLayerCount() > 0) return;
      e.stopPropagation();
      // A rename in progress is what Escape cancels first
      if (renaming) {
        setRenaming(null);
        return;
      }
      setOpen(false);
      trigger.current?.focus();
    }
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open, renaming]);

  async function write(run: () => Promise<unknown>, done?: string) {
    setBusy(true);
    setProblem("");
    try {
      await run();
      await load();
      if (done) toast(done, "success");
      return true;
    } catch (err) {
      setProblem(err instanceof Error ? err.message : "That did not save");
      void load();
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    const current = snapshot();
    const saved = await write(
      () =>
        api.post(base, {
          name,
          shared: canShare && share,
          ...current,
          search: withSearch ? current.search : "",
        }),
      "View saved"
    );
    if (saved) {
      setName("");
      setShare(false);
      setWithSearch(false);
    }
  }

  async function copyLink(view: ApiSavedView) {
    const link = `${window.location.origin}${projectPath(projectRef)}?view=${view._id}`;
    try {
      await navigator.clipboard.writeText(link);
      toast("Link copied", "success");
    } catch {
      toast("Copy failed: the link is " + link, "error");
    }
  }

  const list = views ?? [];

  function apply(view: ApiSavedView) {
    onApply(view);
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <div
      className="relative shrink-0"
      ref={root}
      onBlur={(e) => {
        if (open && e.relatedTarget && !root.current?.contains(e.relatedTarget as Node)) setOpen(false);
      }}
    >
      <Button
        type="button"
        size="sm"
        variant="secondary"
        ref={trigger}
        onClick={() => {
          setOpen((v) => !v);
          setProblem("");
        }}
        aria-expanded={open}
        aria-haspopup="dialog"
        className="h-11 gap-1.5 md:h-9"
      >
        Views
        <ChevronDown
          aria-hidden
          className={`h-3 w-3 transition-transform ${open ? "rotate-180" : ""}`}
        />
      </Button>

      {open && (
        <div
          ref={(el) => {
            panel.ref.current = el;
            panelEl.current = el;
          }}
          tabIndex={-1}
          style={panel.style}
          role="dialog"
          aria-label="Views"
          className="absolute right-0 top-full z-40 mt-1 w-[340px] max-w-[calc(100vw-1.5rem)] rounded-xl border border-border bg-bg-card p-3 shadow-lg sm:left-0 sm:right-auto"
        >
          <div data-testid="now-view" className="mb-2 flex rounded-lg border border-border p-1.5">
            <OpenView view={now} onOpen={apply} about="Being worked on, waiting for a person, gone quiet" />
          </div>

          {failed && (
            <p role="alert" className="mb-2 text-meta text-danger">
              Views could not be loaded.{" "}
              <Button type="button" variant="link" size="sm" onClick={() => void load()} className="underline">
                Try Again
              </Button>
            </p>
          )}

          {views && list.length === 0 && (
            <p className="mb-2 text-meta text-text-muted">
              {canSave
                ? "No saved views yet. Save the filters, sort and layout you have now to come back to them."
                : "Nobody has shared a view on this board yet."}
            </p>
          )}

          <ul className="mb-3 flex max-h-64 flex-col gap-1 overflow-y-auto">
            {list.map((view) => (
              <li key={view._id} data-testid="saved-view" className="rounded-lg border border-border p-1.5">
                {renaming?.id === view._id ? (
                  <form
                    className="flex items-center gap-3 px-1"
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (await write(() => api.put(base, { viewId: view._id, name: renaming.name }), "View renamed")) setRenaming(null);
                    }}
                  >
                    <Input
                      size="sm"
                      autoFocus
                      aria-label={`New name for ${view.name}`}
                      maxLength={100}
                      value={renaming.name}
                      onChange={(e) => setRenaming({ id: view._id, name: e.target.value })}
                    />
                    <Button type="submit" variant="link" size="sm" disabled={busy} className={action}>
                      Save
                    </Button>
                    <Button type="button" variant="linkMuted" size="sm" onClick={() => setRenaming(null)} className={action}>
                      Cancel
                    </Button>
                  </form>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <OpenView view={view} onOpen={apply} />
                    {view.shared && (
                      <Pill tone="pro">Shared</Pill>
                    )}
                  </div>
                )}
                <div className="mt-0.5 flex flex-wrap gap-x-3 px-1">
                  {view.shared && (
                    <Button type="button" variant="linkMuted" size="sm" onClick={() => void copyLink(view)} className={action}>
                      Copy Link
                    </Button>
                  )}
                  {canSave && view.canEdit && (
                    <>
                      <Button
                        type="button"
                        variant="linkMuted"
                        size="sm"
                        onClick={() => setRenaming({ id: view._id, name: view.name })}
                        className={action}
                      >
                        Rename
                      </Button>
                      <Button
                        type="button"
                        variant="linkMuted"
                        size="sm"
                        disabled={busy}
                        onClick={() =>
                          void write(
                            // The search text is a view's own only if it kept one when it was saved
                            () => api.put(base, { viewId: view._id, ...snapshot(), search: view.search ? snapshot().search : "" }),
                            `Updated ${view.name}`
                          )
                        }
                        className={action}
                        title="Replace this view with what is on screen now"
                      >
                        Update to Current
                      </Button>
                      {canShare && view.mine && (
                        <Button
                          type="button"
                          variant="linkMuted"
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            void write(
                              () => api.put(base, { viewId: view._id, shared: !view.shared }),
                              view.shared ? `Stopped sharing ${view.name}` : `Shared ${view.name}`
                            )
                          }
                          className={action}
                        >
                          {view.shared ? "Stop Sharing" : "Share"}
                        </Button>
                      )}
                      <Button type="button" variant="linkDanger" size="sm" onClick={() => setRemoving(view)} className={action}>
                        Delete
                      </Button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>

          {canSave && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
            className="space-y-2 border-t border-border pt-3"
          >
            <p className="text-caption font-semibold text-text-muted">Save what is on screen as a view</p>
            <label className="flex flex-col gap-1">
              <span className="text-caption text-text-muted">View Name</span>
              <Input
                size="sm"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setProblem("");
                }}
                maxLength={100}
              />
            </label>
            <Checkbox
              label="Include the Search Text"
              checked={withSearch}
              onChange={(e) => setWithSearch(e.target.checked)}
              className="py-3 sm:py-1.5"
            />
            {canShare && (
              <Checkbox
                label="Share with Everyone on This Board"
                checked={share}
                onChange={(e) => setShare(e.target.checked)}
                className="py-3 sm:py-1.5"
              />
            )}
            {problem && (
              <p role="alert" className="text-meta text-danger">
                {problem}
              </p>
            )}
            <Button type="submit" size="sm" disabled={busy || !name.trim()}>
              Save View
            </Button>
          </form>
          )}
        </div>
      )}

      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        onConfirm={async () => {
          if (removing) await write(() => api.del(base, { viewId: removing._id }), "View deleted");
          setRemoving(null);
        }}
        title="Delete View"
        message={removing ? `Delete "${removing.name}"?${removing.shared ? " Everyone on this board loses it." : ""}` : ""}
        confirmLabel="Delete"
        loading={busy}
      />
    </div>
  );
}
