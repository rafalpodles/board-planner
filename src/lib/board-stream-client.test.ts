// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subscribeBoardRefresh, emitBoardRefresh } from "./board-refresh";
import { SILENCE_MS, listenToBoard, reconnectWait } from "./board-stream-client";

const CHANGED = "event: changed\ndata: {}\n\n";

type Connection = { url: string; signal: AbortSignal; say: (text: string) => void; end: () => void };
const connections: Connection[] = [];
const open = () => connections.filter(({ signal }) => !signal.aborted);
let refusedWith: number | null = null;
let retryAfter: string | null = null;

const settle = () => vi.advanceTimersByTimeAsync(0);
const stops: (() => void)[] = [];
const onChanged = vi.fn();
const onLive = vi.fn();
function listen() {
  const stop = listenToBoard("BP", { onChanged, onLive });
  stops.push(stop);
  return stop;
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(Math, "random").mockReturnValue(1);
  connections.length = 0;
  refusedWith = null;
  retryAfter = null;
  setVisibility("visible");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, { signal }: { signal: AbortSignal }) => {
      if (refusedWith) return new Response("{}", { status: refusedWith, headers: retryAfter ? { "retry-after": retryAfter } : {} });
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
          connections.push({ url, signal, say: (text) => controller.enqueue(encoder.encode(text)), end: () => controller.close() });
        },
      });
      return new Response(body);
    })
  );
});

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await settle();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("listenToBoard (BP-1284)", () => {
  it("is live from the first event on, not from the answer, and passes each event on", async () => {
    listen();
    await settle();
    expect(connections.map(({ url }) => url)).toEqual(["/api/projects/BP/stream"]);
    connections[0].say(": open\n\n");
    await settle();
    expect(onLive).not.toHaveBeenCalled();

    connections[0].say(CHANGED);
    await settle();
    expect(onLive.mock.calls).toEqual([[true]]);
    expect(onChanged).toHaveBeenCalledTimes(1);

    connections[0].say(": ping\n\n");
    connections[0].say("event: chan");
    connections[0].say("ged\ndata: {}\n\nevent: changed\ndata: {}\n\n");
    await settle();
    expect(onChanged).toHaveBeenCalledTimes(3);
    expect(onLive).toHaveBeenCalledTimes(1);
  });

  it("holds no connection while hidden, and opens one at once when shown", async () => {
    listen();
    await settle();
    connections[0].say(CHANGED);
    await settle();

    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(open()).toHaveLength(0);
    expect(connections).toHaveLength(1);
    expect(onLive).toHaveBeenLastCalledWith(false);

    setVisibility("visible");
    await settle();
    expect(open()).toHaveLength(1);
  });

  it("opens none in a tab that starts hidden", async () => {
    setVisibility("hidden");
    listen();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("is not live once the connection ends, and comes back with growing waits", async () => {
    listen();
    await settle();
    connections[0].say(CHANGED);
    await settle();
    connections[0].end();
    await settle();
    expect(onLive.mock.calls).toEqual([[true], [false]]);

    const gaps: number[] = [];
    for (let i = 0; i < 6; i++) {
      const before = Date.now();
      while (connections.length < i + 2) await vi.advanceTimersByTimeAsync(1_000);
      gaps.push((Date.now() - before) / 1_000);
      connections.at(-1)!.end();
      await settle();
    }
    expect(gaps).toEqual([5, 10, 20, 40, 60, 60]);
  });

  it("waits briefly again after a connection that lived through a ping, and not after one that only opened", async () => {
    listen();
    await settle();
    connections[0].end();
    await vi.advanceTimersByTimeAsync(5_000);
    connections[1].say(CHANGED);
    await settle();
    connections[1].end();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(connections).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(connections).toHaveLength(3);

    connections[2].say(": ping\n\n");
    await settle();
    connections[2].end();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connections).toHaveLength(4);
  });

  it("spreads the boards one deploy cut off over seconds", () => {
    expect(reconnectWait(0, 0)).toBe(1_000);
    expect(reconnectWait(0, 1)).toBe(5_000);
    expect(reconnectWait(20, 0)).toBe(12_000);
    expect(reconnectWait(20, 1)).toBe(60_000);
  });

  it("takes a connection silent for two pings as dead", async () => {
    listen();
    await settle();
    connections[0].say(CHANGED);
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1);
    expect(onLive).toHaveBeenCalledTimes(1);
    connections[0].say(": ping\n\n");
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1);
    expect(open()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(connections[0].signal.aborted).toBe(true);
    expect(onLive).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(open()).toHaveLength(1);
  });

  it("has the board read once when a board it followed is refused, and does not ask in a tight loop", async () => {
    listen();
    await settle();
    connections[0].say(CHANGED);
    await settle();
    onChanged.mockClear();
    refusedWith = 403;
    connections[0].end();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onChanged).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetch).mock.calls.length).toBeLessThan(16);
  });

  it("has nothing read when it was refused from the start, since the board's own load says so", async () => {
    refusedWith = 429;
    listen();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onChanged).not.toHaveBeenCalled();
    expect(onLive).not.toHaveBeenCalled();
  });

  it("waits as long as the answer asks, and its own wait on top", async () => {
    refusedWith = 429;
    retryAfter = "40";
    listen();
    await vi.advanceTimersByTimeAsync(44_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("starts from a short wait again in a tab that was hidden and shown", async () => {
    refusedWith = 503;
    listen();
    await vi.advanceTimersByTimeAsync(60_000);
    setVisibility("hidden");
    setVisibility("visible");
    await settle();
    const asked = vi.mocked(fetch).mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetch).toHaveBeenCalledTimes(asked + 1);
  });

  it("keeps one connection when it is shown while the last one is still closing", async () => {
    listen();
    await settle();
    setVisibility("hidden");
    setVisibility("visible");
    for (let pings = 0; pings < 6; pings++) {
      connections.at(-1)!.say(": ping\n\n");
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(connections).toHaveLength(2);
    expect(open()).toHaveLength(1);
  });

  it("passes on nothing that was already on its way when the board closed", async () => {
    const stop = listen();
    onChanged.mockImplementationOnce(stop);
    await settle();
    connections[0].say(CHANGED + CHANGED);
    await settle();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("ends with its board, whatever it was doing", async () => {
    const stop = listen();
    await settle();
    stop();
    expect(open()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(connections).toHaveLength(1);
    setVisibility("hidden");
    setVisibility("visible");
    await settle();
    expect(connections).toHaveLength(1);
  });
});

describe("subscribeBoardRefresh with the server's signal (BP-1284)", () => {
  async function followedAfterAQuietTime() {
    const reload = vi.fn();
    stops.push(subscribeBoardRefresh("BP", reload, { onLive }));
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    connections[0].say(CHANGED);
    await settle();
    expect(reload).toHaveBeenCalledTimes(1);
    return reload;
  }

  it.each([
    [0, 3_000],
    [0.5, 4_000],
    [1, 5_000],
  ])("reads at once after a quiet time, then at most every 3 to 5 s while changes keep coming (%s)", async (random, gap) => {
    vi.mocked(Math.random).mockReturnValue(random);
    const reload = await followedAfterAQuietTime();
    for (let said = 0; said < 5; said++) {
      connections[0].say(CHANGED);
      await vi.advanceTimersByTimeAsync(500);
    }
    await vi.advanceTimersByTimeAsync(gap - 2_501);
    expect(reload).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reload).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("draws that gap once, not again with each change, or the shortest would always win", async () => {
    const reload = await followedAfterAQuietTime();
    connections[0].say(CHANGED);
    await settle();
    vi.mocked(Math.random).mockReturnValue(0);
    connections[0].say(CHANGED);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(reload).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("does not make the PM chat's own write wait for that gap", async () => {
    const reload = await followedAfterAQuietTime();
    connections[0].say(CHANGED);
    await settle();
    emitBoardRefresh("BP");
    emitBoardRefresh("BP");
    await vi.advanceTimersByTimeAsync(1_200);
    expect(reload).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("does not read again for a change the PM chat's read already brought", async () => {
    const reload = await followedAfterAQuietTime();
    connections[0].say(CHANGED);
    await vi.advanceTimersByTimeAsync(2_000);
    emitBoardRefresh("BP");
    expect(reload).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("opens no connection for a view that did not ask for it, such as an open task", async () => {
    stops.push(subscribeBoardRefresh("BP", vi.fn()));
    await settle();
    expect(fetch).not.toHaveBeenCalled();
  });
});
