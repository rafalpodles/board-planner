import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { openEventStreams } from "@/lib/event-stream";
import { publishToWorker, unregisterWorkerStream } from "@/lib/worker-events";

const verifyWorkerCredential = vi.fn();

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/worker-events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worker-events")>();
  return { ...actual, unregisterWorkerStream: vi.fn(actual.unregisterWorkerStream) };
});
vi.mock("@/lib/worker-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worker-service")>();
  return { ...actual, verifyWorkerCredential };
});

const { GET } = await import("./route");

const WORKER_ID = "69a52e3b399b27d3cbb2c5a5";
const OPEN = ": open\n\n";
const PING = ": ping\n\n";

function workerDoc(overrides: Record<string, unknown> = {}) {
  return { _id: WORKER_ID, enabled: true, credentialHash: "irrelevant-once-verified", ...overrides };
}

function request() {
  return new Request(`http://localhost/api/workers/${WORKER_ID}/stream`, {
    headers: { authorization: "Bearer cpw_secret", "x-worker-id": WORKER_ID },
  });
}

const ctx = () => ({ params: Promise.resolve({ workerId: WORKER_ID }) });

async function open() {
  const response = await GET(request(), ctx());
  const reader = response.body!.getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  return { response, read, leave: () => reader.cancel() };
}

const left = () => ({ streams: openEventStreams(), timers: vi.getTimerCount() });
const NOTHING = { streams: 0, timers: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  verifyWorkerCredential.mockResolvedValue(workerDoc());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("GET /api/workers/:workerId/stream", () => {
  it("403s a disabled worker without opening a stream", async () => {
    verifyWorkerCredential.mockResolvedValue(workerDoc({ enabled: false }));

    expect((await GET(request(), ctx())).status).toBe(403);
    expect(left()).toEqual(NOTHING);
  });

  it("401s without a worker credential — the ownership check never runs", async () => {
    const response = await GET(new Request(`http://localhost/api/workers/${WORKER_ID}/stream`), ctx());

    expect(response.status).toBe(401);
    expect(left()).toEqual(NOTHING);
  });

  it("delivers a command to the worker it is for, and pings every 15 s", async () => {
    const { response, read, leave } = await open();
    expect(response.headers.get("Content-Type")).toBe("text/event-stream");
    const first = read();
    await vi.advanceTimersByTimeAsync(0);

    publishToWorker("somebody-else", { command: "resume" });
    publishToWorker(WORKER_ID, { command: "pause" });
    expect(await first).toBe('event: command\ndata: {"command":"pause"}\n\n');

    await vi.advanceTimersByTimeAsync(15_000);
    expect(await read()).toBe(OPEN);
    expect(await read()).toBe(PING);
    await leave();
  });

  it("sends nothing for its first 5 s, so a server that dies at once does not end a worker's growing wait (BP-1322)", async () => {
    const { read, leave } = await open();
    const heard = vi.fn();
    void read().then(heard);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(heard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(heard).toHaveBeenCalledWith(OPEN);
    await leave();
  });

  it("closes the connection with the answer, so a stopping server does not wait for it to go idle (BP-1322)", async () => {
    const { response, leave } = await open();
    expect(response.headers.get("Connection")).toBe("close");
    await leave();
  });

  it("leaves no timer, stream or registration after hundreds of HEADs, early aborts and disconnects (BP-1322)", async () => {
    for (let i = 0; i < 300; i++) {
      await GET(request(), ctx());
      await (await GET(request(), ctx())).body!.cancel();
      const { read, leave } = await open();
      const waiting = read();
      await vi.advanceTimersByTimeAsync(0);
      await leave();
      await waiting;
    }
    expect(left()).toEqual(NOTHING);
    expect(unregisterWorkerStream).toHaveBeenCalledTimes(300);
  });

  it("keeps the newer stream when the one it replaced ends", async () => {
    const first = await open();
    void first.read();
    await vi.advanceTimersByTimeAsync(0);
    const second = await open();
    const waiting = second.read();
    await vi.advanceTimersByTimeAsync(0);
    await first.leave();

    publishToWorker(WORKER_ID, { command: "stop" });
    expect(await waiting).toContain('"command":"stop"');
    await second.leave();
  });
});
