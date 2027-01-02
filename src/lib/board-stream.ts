import { NextResponse } from "next/server";
import type { IUser } from "@/types";
import { watchBoard } from "./board-watch";
import type { ScopedDb } from "./db-scope";
import { inOrganisation } from "./organisation-log";

export const BOARD_PING_MS = 20_000;
// Over HTTP/1.1 a browser opens six connections to a host, and the app needs some of them
export const STREAMS_PER_BROWSER = 4;
export const STREAMS_PER_PERSON = 20;
const UNREAD_LIMIT = 100;

type Place = [key: string, limit: number];
type State = { held: Map<string, number>; open: Set<() => void>; stopping: boolean; listening: boolean };

// Shared across Next's copies of this module, so the limits and the shutdown see every stream of the process
const STATE = Symbol.for("board-planner.board-stream");
const shared = globalThis as typeof globalThis & { [STATE]?: State };
const state = (shared[STATE] ??= { held: new Map(), open: new Set(), stopping: false, listening: false });

export const openBoardStreams = (): number => state.open.size;

function placesOf(viewer: Pick<IUser, "_id" | "sessionId">): Place[] {
  const person: Place = [`person:${viewer._id}`, STREAMS_PER_PERSON];
  return viewer.sessionId ? [person, [`session:${viewer.sessionId}`, STREAMS_PER_BROWSER]] : [person];
}

const isFull = (places: Place[]) => places.some(([key, limit]) => (state.held.get(key) ?? 0) >= limit);

function take(places: Place[]): () => void {
  for (const [key] of places) state.held.set(key, (state.held.get(key) ?? 0) + 1);
  return () => {
    for (const [key] of places) {
      const left = (state.held.get(key) ?? 0) - 1;
      if (left > 0) state.held.set(key, left);
      else state.held.delete(key);
    }
  };
}

// A server told to stop waits for the answers it has begun, and these never end by themselves
function endWithTheServer(): void {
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
 * Says "changed" each time the board changes, and nothing about what changed. Every ping asks
 * `stillAllowed` again; the stream ends when the answer is no, or has not come by the next ping.
 */
export function boardStream(
  db: ScopedDb,
  projectId: string,
  viewer: Pick<IUser, "_id" | "sessionId">,
  stillAllowed: () => Promise<boolean>
): Response {
  if (state.stopping) {
    return NextResponse.json({ error: "This server is shutting down." }, { status: 503, headers: { "Retry-After": "5" } });
  }
  const places = placesOf(viewer);
  if (isFull(places)) {
    return NextResponse.json(
      { error: `One browser can follow ${STREAMS_PER_BROWSER} open boards at once, and one person ${STREAMS_PER_PERSON}.` },
      { status: 429 }
    );
  }

  const encoder = new TextEncoder();
  let begun = false;
  let release: (() => void) | null = null;

  function begin(controller: ReadableStreamDefaultController<Uint8Array>): void {
    if (state.stopping || isFull(places)) return controller.close();
    const send = (text: string) => {
      if ((controller.desiredSize ?? 0) < -UNREAD_LIMIT) return end();
      controller.enqueue(encoder.encode(text));
    };
    const end = () => {
      if (!release) return;
      release();
      controller.close();
    };

    let asking = false;
    const ping = async () => {
      if (asking) return end();
      asking = true;
      const allowed = await stillAllowed().catch((err) => {
        console.error(`An open board of project ${projectId} could not be checked again:`, err);
        return false;
      });
      asking = false;
      if (!release) return;
      if (allowed) send(": ping\n\n");
      else end();
    };

    const unwatch = watchBoard(db, projectId, () => send("event: changed\ndata: {}\n\n"));
    const giveBack = take(places);
    const timer = setInterval(() => void inOrganisation(db.organisation, ping), BOARD_PING_MS);
    timer.unref();
    state.open.add(end);
    release = () => {
      release = null;
      clearInterval(timer);
      unwatch();
      giveBack();
      state.open.delete(end);
    };
    endWithTheServer();
    send(": open\n\n");
  }

  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (begun) return;
        begun = true;
        begin(controller);
      },
      cancel: () => release?.(),
    },
    // Begun by the first read, so a caller gone before it, or a HEAD, leaves nothing behind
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
