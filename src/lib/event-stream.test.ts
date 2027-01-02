import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const STATE = Symbol.for("board-planner.event-streams");
const PING_MS = 15_000;
const signals = new Map<string, () => void>();
let streams: typeof import("./event-stream");

const left = () => ({ streams: streams.openEventStreams(), timers: vi.getTimerCount() });
const NOTHING = { streams: 0, timers: 0 };
const text = ({ value }: { value?: Uint8Array }) => new TextDecoder().decode(value);

beforeEach(async () => {
  vi.useFakeTimers();
  signals.clear();
  vi.spyOn(process, "once").mockImplementation((name, listener) => {
    signals.set(String(name), listener as () => void);
    return process;
  });
  vi.resetModules();
  delete (globalThis as Record<symbol, unknown>)[STATE];
  streams = await import("./event-stream");
  streams.endStreamsWithTheServer();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("eventStream (BP-1322)", () => {
  it("says it is open, then pings", async () => {
    const reader = streams.eventStream(PING_MS, () => ({ close: () => {} })).body!.getReader();
    expect(text(await reader.read())).toBe(": open\n\n");
    await vi.advanceTimersByTimeAsync(PING_MS);
    expect(text(await reader.read())).toBe(": ping\n\n");
    await reader.cancel();
  });

  it("holds its first bytes back when asked to, but not an event", async () => {
    let stream: import("./event-stream").EventStream;
    const begin = (opened: import("./event-stream").EventStream) => ((stream = opened), { openAfterMs: 5_000, close: () => {} });
    const reader = streams.eventStream(PING_MS, begin).body!.getReader();
    const said: string[] = [];
    const listening = (async () => {
      for (let read = await reader.read(); !read.done; read = await reader.read()) said.push(text(read));
    })();
    await vi.advanceTimersByTimeAsync(1_000);
    stream!.send("event: command\n\n");
    await vi.advanceTimersByTimeAsync(3_999);
    expect(said).toEqual(["event: command\n\n"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(said).toEqual(["event: command\n\n", ": open\n\n"]);
    stream!.end();
    await listening;
    expect(left()).toEqual(NOTHING);
  });

  it("begins once, however often it is read", async () => {
    const begin = vi.fn(() => ({ close: () => {} }));
    const reader = streams.eventStream(PING_MS, begin).body!.getReader();
    await reader.read();
    const waiting = reader.read();
    await vi.advanceTimersByTimeAsync(PING_MS);
    expect(text(await waiting)).toBe(": ping\n\n");
    expect(begin).toHaveBeenCalledTimes(1);
    await reader.cancel();
  });

  it("leaves nothing after hundreds of answers never read, left before the first read, and left after it", async () => {
    const begin = vi.fn();
    const close = vi.fn();
    const open = () => streams.eventStream(PING_MS, () => (begin(), { close }));
    for (let i = 0; i < 300; i++) {
      open();
      await open().body!.cancel();
      const reader = open().body!.getReader();
      await reader.read();
      await reader.cancel();
    }
    expect(left()).toEqual(NOTHING);
    expect(begin).toHaveBeenCalledTimes(300);
    expect(close).toHaveBeenCalledTimes(300);
  });

  it("says nothing to a reader that has gone, and closes once", async () => {
    const close = vi.fn();
    let stream: import("./event-stream").EventStream;
    const reader = streams.eventStream(PING_MS, (opened) => ((stream = opened), { close })).body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(() => stream.send("late")).not.toThrow();
    expect(() => stream.end()).not.toThrow();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each(["SIGTERM", "SIGINT"])("ends every open answer on %s and begins no new one", async (signal) => {
    const close = vi.fn();
    const open = () => streams.eventStream(PING_MS, () => ({ close }));
    const readers = [open(), open()].map((response) => response.body!.getReader());
    for (const reader of readers) await reader.read();
    const unread = open();

    signals.get(signal)!();

    for (const reader of readers) expect((await reader.read()).done).toBe(true);
    expect((await unread.body!.getReader().read()).done).toBe(true);
    expect(close).toHaveBeenCalledTimes(2);
    expect(left()).toEqual(NOTHING);
    expect(open().status).toBe(503);
  });

  it("refuses a stream asked for after a signal that came before any, and closes its connection", async () => {
    signals.get("SIGTERM")!();
    const begin = vi.fn();
    const refused = streams.eventStream(PING_MS, begin);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("Retry-After")).toBe("5");
    expect(refused.headers.get("Connection")).toBe("close");
    expect(begin).not.toHaveBeenCalled();
  });
});
