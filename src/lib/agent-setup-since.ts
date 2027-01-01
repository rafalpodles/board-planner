const KEPT_MS = 24 * 60 * 60_000;

const keyFor = (project: string | undefined) => (project ? `agent-setup-since:${project}` : "agent-setup-since");

/** When this browser opened the "Set up with your coding agent" screen for a board, or for a new one */
export function readSetupSince(project: string | undefined): string | null {
  try {
    const since = localStorage.getItem(keyFor(project));
    return since && Date.now() - new Date(since).getTime() < KEPT_MS ? since : null;
  } catch {
    return null;
  }
}

export function keepSetupSince(project: string | undefined, since: string | null) {
  try {
    if (since) localStorage.setItem(keyFor(project), since);
    else localStorage.removeItem(keyFor(project));
  } catch {
    /* a private window keeps nothing; the screen still works for this visit */
  }
}
