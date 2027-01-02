import { NextResponse } from "next/server";
import { eventStream } from "@/lib/event-stream";
import { withWorker } from "@/lib/middleware";
import { registerWorkerStream, unregisterWorkerStream } from "@/lib/worker-events";

const PING_MS = 15_000;

export const GET = withWorker(async (_request, { worker }) => {
  if (!worker.enabled) {
    return NextResponse.json({ error: "this worker may not run" }, { status: 403 });
  }

  const workerId = String(worker._id);
  return eventStream(PING_MS, ({ send }) => {
    registerWorkerStream(workerId, send);
    return { close: () => unregisterWorkerStream(workerId, send) };
  });
});
