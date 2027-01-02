import type { WorkerRunStop } from "@/types";

// Keyed by worker id, one sender per open stream, living in this process's memory only. On
// more than one Railway replica, a command published while the worker's stream is open on a
// different replica never reaches this map — the heartbeat (which already carries `command`) is
// therefore the contract, and this map is only an accelerator for a worker connected to the
// replica handling the command request.
type Send = (frame: string) => void;

const streams = new Map<string, Send>();

export function registerWorkerStream(workerId: string, send: Send): void {
  streams.set(workerId, send);
}

export function unregisterWorkerStream(workerId: string, send: Send): void {
  // A stale close from a superseded connection must not evict the newer one
  if (streams.get(workerId) === send) streams.delete(workerId);
}

export function publishToWorker(
  workerId: string,
  event: { command: string; commandIssuedAt?: string }
): void {
  publish(workerId, "command", event);
}

export function publishRunStop(workerId: string, stop: WorkerRunStop): void {
  publish(workerId, "stop-run", stop);
}

function publish(workerId: string, event: string, data: unknown): void {
  streams.get(workerId)?.(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
