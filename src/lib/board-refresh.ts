import { listenToBoard } from "./board-stream-client";

const EVENT = "boardplanner:board-refresh";
const CHANNEL = "boardplanner:board";

// A window CustomEvent only reaches listeners in the tab that dispatched it, so a board
// sitting beside the PM page in another tab would still wait for the 10s poll.
// BroadcastChannel carries the same signal across tabs; it never echoes to the sender,
// so the two paths cannot double-fire.
let sharedChannel: BroadcastChannel | null | undefined;

function getChannel(): BroadcastChannel | null {
  if (sharedChannel === undefined) {
    sharedChannel =
      typeof window !== "undefined" && typeof BroadcastChannel !== "undefined"
        ? new BroadcastChannel(CHANNEL)
        : null;
  }
  return sharedChannel;
}

// Lets the PM chat tell any mounted board/list view to reload
// immediately after a write action, instead of waiting for the 10s poll
export function emitBoardRefresh(projectId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { projectId } }));
  getChannel()?.postMessage({ projectId });
}

// A PM turn emits once per write action, seconds apart, and each reload refetches the whole
// board (~210 KB on a 140-task project). Coalescing here rather than in each subscriber:
// the first event still reloads at once, the rest of the burst collapses into one trailing run.
const MIN_RELOAD_INTERVAL_MS = 1200;
// Every viewer of a busy board hears each signal at the same moment, and all their reads come out of
// one organisation's minute. Random, so they also drift apart
const signalGap = () => 3_000 + 2_000 * Math.random();

/** With `onLive`, the server's own signal counts too, and `onLive` is told whether it is coming through. */
export function subscribeBoardRefresh(
  projectId: string,
  callback: () => void,
  { onLive }: { onLive?: (live: boolean) => void } = {}
): () => void {
  const matches = (id?: string) => !id || id === projectId;

  let lastRun = 0;
  let trailing: ReturnType<typeof setTimeout> | null = null;

  const run = () => {
    if (trailing) clearTimeout(trailing);
    trailing = null;
    lastRun = Date.now();
    callback();
  };

  const runAt = (due: number) => {
    if (due <= Date.now()) return run();
    if (trailing) clearTimeout(trailing);
    trailing = setTimeout(run, due - Date.now());
  };
  const schedule = () => runAt(lastRun + MIN_RELOAD_INTERVAL_MS);
  const signalled = () => {
    if (!trailing) runAt(lastRun + signalGap());
  };

  const handler = (e: Event) => {
    const detail = (e as CustomEvent<{ projectId?: string }>).detail;
    if (matches(detail?.projectId)) schedule();
  };
  window.addEventListener(EVENT, handler);

  const channel = getChannel();
  const onMessage = (e: MessageEvent<{ projectId?: string }>) => {
    if (matches(e.data?.projectId)) schedule();
  };
  channel?.addEventListener("message", onMessage);

  const stopListening = onLive && listenToBoard(projectId, { onChanged: signalled, onLive });

  return () => {
    stopListening?.();
    if (trailing) clearTimeout(trailing);
    window.removeEventListener(EVENT, handler);
    channel?.removeEventListener("message", onMessage);
  };
}
