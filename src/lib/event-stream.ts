import { NextResponse } from "next/server";

const UNREAD_LIMIT = 100;

type State = { open: Set<() => void>; stopping: boolean; listening: boolean };

// Shared across Next's copies of this module, so the shutdown sees every stream of the process
const STATE = Symbol.for("board-planner.event-streams");
const shared = globalThis as typeof globalThis & { [STATE]?: State };
const state = (shared[STATE] ??= { open: new Set(), stopping: false, listening: false });

export const openEventStreams = (): number => state.open.size;

export interface EventStream {
  send: (frame: string) => void;
  end: () => void;
}

interface Begun {
  /** How long to wait with the first bytes, and with them the answer's headers; nothing when left out */
  openAfterMs?: number;
  /** Sends a bare ping when left out */
  ping?: () => void;
  close: () => void;
}

/** Called at boot: a server told to stop waits for the answers it has begun, and these never end by themselves */
export function endStreamsWithTheServer(): void {
  if (state.listening) return;
  state.listening = true;
  const stop = () => {
    state.stopping = true;
    for (const end of [...state.open]) end();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

/**
 * An answer that stays open until its reader leaves, it is ended, or the server is told to stop.
 * `begin` runs at the first read, so a caller gone before it, or a HEAD, leaves nothing behind;
 * it returns null to end the answer there.
 */
export function eventStream(pingMs: number, begin: (stream: EventStream) => Begun | null): Response {
  if (state.stopping) {
    return NextResponse.json(
      { error: "This server is shutting down." },
      { status: 503, headers: { "Retry-After": "5", Connection: "close" } }
    );
  }

  const encoder = new TextEncoder();
  let asked = false;
  let release: (() => void) | null = null;

  function start(controller: ReadableStreamDefaultController<Uint8Array>): void {
    const end = () => {
      if (!release) return;
      release();
      controller.close();
    };
    const send = (frame: string) => {
      if (!release) return;
      if ((controller.desiredSize ?? 0) < -UNREAD_LIMIT) return end();
      controller.enqueue(encoder.encode(frame));
    };

    const begun = state.stopping ? null : begin({ send, end });
    if (!begun) return controller.close();

    const timer = setInterval(begun.ping ?? (() => send(": ping\n\n")), pingMs);
    timer.unref();
    const open = () => send(": open\n\n");
    const opening = begun.openAfterMs ? setTimeout(open, begun.openAfterMs) : undefined;
    opening?.unref();
    state.open.add(end);
    release = () => {
      release = null;
      clearInterval(timer);
      clearTimeout(opening);
      state.open.delete(end);
      begun.close();
    };
    if (!opening) open();
  }

  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (asked) return;
        asked = true;
        start(controller);
      },
      cancel: () => release?.(),
    },
    { highWaterMark: 0 }
  );

  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream",
      // Kept for another request, each would hold up a stopping server for its idle time
      Connection: "close",
      "X-Accel-Buffering": "no",
    },
  });
}
