import { NextResponse } from "next/server";
import type { IUser } from "@/types";
import { watchBoard } from "./board-watch";
import type { ScopedDb } from "./db-scope";
import { eventStream } from "./event-stream";
import { inOrganisation } from "./organisation-log";

export const BOARD_PING_MS = 20_000;
// Over HTTP/1.1 a browser opens six connections to a host, and the app needs some of them
export const STREAMS_PER_BROWSER = 4;
export const STREAMS_PER_PERSON = 20;

type Place = [key: string, limit: number];

// Shared across Next's copies of this module, so the limits see every board followed in the process
const HELD = Symbol.for("board-planner.board-stream");
const shared = globalThis as typeof globalThis & { [HELD]?: Map<string, number> };
const held = (shared[HELD] ??= new Map());

function placesOf(viewer: Pick<IUser, "_id" | "sessionId">): Place[] {
  const person: Place = [`person:${viewer._id}`, STREAMS_PER_PERSON];
  return viewer.sessionId ? [person, [`session:${viewer.sessionId}`, STREAMS_PER_BROWSER]] : [person];
}

const isFull = (places: Place[]) => places.some(([key, limit]) => (held.get(key) ?? 0) >= limit);

function take(places: Place[]): () => void {
  for (const [key] of places) held.set(key, (held.get(key) ?? 0) + 1);
  return () => {
    for (const [key] of places) {
      const left = (held.get(key) ?? 0) - 1;
      if (left > 0) held.set(key, left);
      else held.delete(key);
    }
  };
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
  const places = placesOf(viewer);
  if (isFull(places)) {
    return NextResponse.json(
      { error: `One browser can follow ${STREAMS_PER_BROWSER} open boards at once, and one person ${STREAMS_PER_PERSON}.` },
      { status: 429 }
    );
  }

  return eventStream(BOARD_PING_MS, ({ send, end }) => {
    if (isFull(places)) return null;

    let asking = false;
    const ping = async () => {
      if (asking) return end();
      asking = true;
      const allowed = await stillAllowed().catch((err) => {
        console.error(`An open board of project ${projectId} could not be checked again:`, err);
        return false;
      });
      asking = false;
      if (allowed) send(": ping\n\n");
      else end();
    };

    const unwatch = watchBoard(db, projectId, () => send("event: changed\ndata: {}\n\n"));
    const giveBack = take(places);
    return {
      ping: () => void inOrganisation(db.organisation, ping),
      close: () => {
        unwatch();
        giveBack();
      },
    };
  });
}
