import { NextResponse } from "next/server";
import { eventStream } from "@/lib/event-stream";
import { withWorker } from "@/lib/middleware";
import { registerWorkerStream, unregisterWorkerStream } from "@/lib/worker-events";

const PING_MS = 15_000;
// The first bytes end a worker's growing wait between attempts, so a server that dies at once must not send any
const OPEN_AFTER_MS = 5_000;

export const GET = withWorker(async (_request, { worker }) => {
  if (!worker.enabled) {
    return NextResponse.json({ error: "this worker may not run" }, { status: 403 });
  }

  const workerId = String(worker._id);
  return eventStream(PING_MS, ({ send }) => {
    registerWorkerStream(workerId, send);
    return { openAfterMs: OPEN_AFTER_MS, close: () => unregisterWorkerStream(workerId, send) };
  });
});
