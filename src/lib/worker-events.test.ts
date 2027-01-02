import { describe, it, expect, vi } from "vitest";
import { registerWorkerStream, unregisterWorkerStream, publishRunStop, publishToWorker } from "./worker-events";

const fakeSend = () => vi.fn<(frame: string) => void>();

// Each test uses a worker id nobody else in this file touches — the module holds one shared,
// unreset Map for the whole process, so reusing an id across tests would let one test's leftover
// registration leak into the next.
describe("worker-events", () => {
  it("does nothing when publishing to a worker with no open stream", () => {
    expect(() => publishToWorker("w-absent", { command: "pause" })).not.toThrow();
  });

  it("delivers a command frame to the registered stream", () => {
    const send = fakeSend();
    registerWorkerStream("w-deliver", send);

    publishToWorker("w-deliver", { command: "pause" });

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe('event: command\ndata: {"command":"pause"}\n\n');
  });

  // A frame of its own name, so a worker that only knows commands passes over it (BP-1278)
  it("names the one run to stop in a frame that is not a command", () => {
    const send = fakeSend();
    registerWorkerStream("w-stop-run", send);
    const stop = { runId: "run-1", projectId: "p1", taskId: "t1", by: "Ann" };

    publishRunStop("w-stop-run", stop);

    expect(send.mock.calls[0][0]).toBe(`event: stop-run\ndata: ${JSON.stringify(stop)}\n\n`);
  });

  it("carries the issuance in the frame, so the worker can dedupe it against its heartbeat", () => {
    const send = fakeSend();
    registerWorkerStream("w-issued", send);

    publishToWorker("w-issued", { command: "stop", commandIssuedAt: "2026-08-01T12:00:00.000Z" });

    expect(send.mock.calls[0][0]).toBe(
      'event: command\ndata: {"command":"stop","commandIssuedAt":"2026-08-01T12:00:00.000Z"}\n\n'
    );
  });

  it("scopes delivery to the published worker id", () => {
    const a = fakeSend();
    const b = fakeSend();
    registerWorkerStream("w-scope-a", a);
    registerWorkerStream("w-scope-b", b);

    publishToWorker("w-scope-b", { command: "resume" });

    expect(b).toHaveBeenCalledTimes(1);
    expect(a).not.toHaveBeenCalled();
  });

  it("stops delivering once unregistered", () => {
    const send = fakeSend();
    registerWorkerStream("w-unregister", send);
    unregisterWorkerStream("w-unregister", send);

    publishToWorker("w-unregister", { command: "pause" });

    expect(send).not.toHaveBeenCalled();
  });

  it("does not let a stale unregister from a superseded connection evict the newer one", () => {
    const first = fakeSend();
    const second = fakeSend();
    registerWorkerStream("w-stale", first);
    registerWorkerStream("w-stale", second); // a reconnect replaces the registration

    unregisterWorkerStream("w-stale", first); // the old connection's cleanup, arriving late

    publishToWorker("w-stale", { command: "stop" });

    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });
});
