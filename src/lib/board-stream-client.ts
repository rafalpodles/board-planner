const FIRST_WAIT_MS = 5_000;
const LONGEST_WAIT_MS = 60_000;
// Two pings and some room: a connection silent for longer is dead, and nobody has said so
export const SILENCE_MS = 45_000;

// Spread over most of its length, so the boards a deploy cut off do not come back together
export const reconnectWait = (attempt: number, random = Math.random()): number =>
  Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** attempt) * (0.2 + 0.8 * random);

/** Follows a board's changes while the tab is visible. Live from the first event until the connection ends. */
export function listenToBoard(
  projectId: string,
  { onChanged, onLive }: { onChanged: () => void; onLive: (live: boolean) => void }
): () => void {
  let connection: AbortController | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let live = false;
  let wasLive = false;

  function setLive(next: boolean) {
    if (live === next) return;
    live = next;
    onLive(next);
  }

  async function connect() {
    const own = new AbortController();
    connection = own;
    let silence: ReturnType<typeof setTimeout> | undefined;
    let askedToWait = 0;
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(() => own.abort(), SILENCE_MS);
    };
    heard();
    try {
      const res = await fetch(`/api/projects/${projectId}/stream`, { signal: own.signal, cache: "no-store" });
      if (res.ok && res.body) {
        await readMessages(res.body, (message) => {
          if (connection !== own) return;
          heard();
          if (message === ": ping") attempt = 0;
          if (!message.startsWith("event: changed")) return;
          wasLive = true;
          setLive(true);
          onChanged();
        });
      } else {
        void res.body?.cancel();
        askedToWait = (Number(res.headers.get("retry-after")) || 0) * 1000;
        // Refused what it was given before: reading the board says why, the way the app always does
        if (connection === own && wasLive) {
          wasLive = false;
          onChanged();
        }
      }
    } catch {
      // Cut off, or never answered: the board's own poll is what reports an outage
    }
    clearTimeout(silence);
    if (connection !== own) return;
    setLive(false);
    retry = setTimeout(connect, askedToWait + reconnectWait(attempt++));
  }

  function disconnect() {
    clearTimeout(retry);
    connection?.abort();
    connection = null;
    setLive(false);
  }

  function followVisibility() {
    disconnect();
    if (document.visibilityState !== "visible") return;
    attempt = 0;
    void connect();
  }

  followVisibility();
  document.addEventListener("visibilitychange", followVisibility);
  return () => {
    document.removeEventListener("visibilitychange", followVisibility);
    disconnect();
  };
}

async function readMessages(body: ReadableStream<Uint8Array>, onMessage: (message: string) => void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const messages = (pending + decoder.decode(value, { stream: true })).split("\n\n");
    pending = messages.pop() ?? "";
    messages.forEach(onMessage);
  }
}
