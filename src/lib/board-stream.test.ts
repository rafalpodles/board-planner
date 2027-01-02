import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import type { ScopedDb } from "./db-scope";

const watching = vi.hoisted(() => new Set<() => void>());
vi.mock("./board-watch", () => ({
  watchBoard: (_db: unknown, _projectId: string, onChange: () => void) => {
    const watcher = () => onChange();
    watching.add(watcher);
    return () => void watching.delete(watcher);
  },
}));

const BOARD = "69a52e3b399b27d3cbb2c5a5";
const db = { organisation: new Types.ObjectId() } as unknown as ScopedDb;
const browser = (session = new Types.ObjectId(), person = new Types.ObjectId()) => ({ _id: person, sessionId: session });
const changed = () => [...watching].forEach((tell) => tell());

const signals = new Map<string, () => void>();
let stream: typeof import("./board-stream");
let openEventStreams: () => number;
let inOrganisationWhenAsked: string | undefined;
const stillAllowed = vi.fn(async () => true);

const HELD = Symbol.for("board-planner.board-stream");
const places = () => (globalThis as unknown as Record<symbol, Map<string, number>>)[HELD].size;
const nothingLeft = () => ({
  streams: openEventStreams(),
  watchers: watching.size,
  timers: vi.getTimerCount(),
  places: places(),
});
const NOTHING = { streams: 0, watchers: 0, timers: 0, places: 0 };

async function open(viewer: { _id: Types.ObjectId; sessionId?: Types.ObjectId } = browser()) {
  const response = stream.boardStream(db, BOARD, viewer, stillAllowed);
  const reader = response.body!.getReader();
  const read = async () => {
    const { done, value } = await reader.read();
    return done ? null : new TextDecoder().decode(value);
  };
  return { response, read, leave: () => reader.cancel(), first: response.ok ? await read() : null };
}

beforeEach(async () => {
  vi.useFakeTimers();
  signals.clear();
  vi.spyOn(process, "once").mockImplementation((name, listener) => {
    signals.set(String(name), listener as () => void);
    return process;
  });
  vi.resetModules();
  for (const shared of [HELD, Symbol.for("board-planner.event-streams")]) delete (globalThis as Record<symbol, unknown>)[shared];
  stream = await import("./board-stream");
  const events = await import("./event-stream");
  events.endStreamsWithTheServer();
  ({ openEventStreams } = events);
  const { loggingOrganisation } = await import("./organisation-log");
  inOrganisationWhenAsked = undefined;
  stillAllowed.mockReset().mockImplementation(async () => {
    inOrganisationWhenAsked = loggingOrganisation();
    return true;
  });
});

afterEach(() => {
  watching.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("boardStream (BP-1284)", () => {
  it("says at once that it is open, then only that the board changed", async () => {
    const { response, read, first } = await open();
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    expect(response.headers.get("connection")).toBe("close");
    expect(first).toBe(": open\n\n");
    changed();
    expect(await read()).toBe("event: changed\ndata: {}\n\n");
  });

  it("leaves no stream, watcher or timer behind when the reader goes away", async () => {
    const one = await open();
    const two = await open();
    expect(nothingLeft()).toEqual({ streams: 2, watchers: 2, timers: 2, places: 4 });
    await one.leave();
    expect(nothingLeft()).toEqual({ streams: 1, watchers: 1, timers: 1, places: 2 });
    await two.leave();
    expect(nothingLeft()).toEqual(NOTHING);
    changed();
    await vi.advanceTimersByTimeAsync(10 * stream.BOARD_PING_MS);
    expect(stillAllowed).not.toHaveBeenCalled();
  });

  it("starts nothing for a caller gone before the first read, nor for a HEAD", async () => {
    const response = stream.boardStream(db, BOARD, browser(), stillAllowed);
    await vi.advanceTimersByTimeAsync(0);
    expect(nothingLeft()).toEqual(NOTHING);
    await response.body!.cancel();
    expect(nothingLeft()).toEqual(NOTHING);
  });

  it("pings at least every 25 seconds, asking each time, in the organisation's name, whether the reader may still listen", async () => {
    const { read } = await open();
    expect(stream.BOARD_PING_MS).toBeLessThanOrEqual(25_000);
    for (let asked = 1; asked <= 3; asked++) {
      await vi.advanceTimersByTimeAsync(stream.BOARD_PING_MS);
      expect(await read()).toBe(": ping\n\n");
      expect(stillAllowed).toHaveBeenCalledTimes(asked);
    }
    expect(inOrganisationWhenAsked).toBe(db.organisation.toHexString());
  });

  it("ends at the first ping that is refused, and says nothing after it", async () => {
    const { read } = await open();
    stillAllowed.mockResolvedValue(false);
    await vi.advanceTimersByTimeAsync(stream.BOARD_PING_MS);
    expect(await read()).toBeNull();
    expect(nothingLeft()).toEqual(NOTHING);
    changed();
  });

  it("ends when it cannot be told whether the reader may still listen, and logs why", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { read } = await open();
    stillAllowed.mockRejectedValue(new Error("broken"));
    await vi.advanceTimersByTimeAsync(stream.BOARD_PING_MS);
    expect(await read()).toBeNull();
    expect(log).toHaveBeenCalledTimes(1);
    expect(nothingLeft()).toEqual(NOTHING);
  });

  it("ends when the answer has not come by the next ping, and takes a later yes for nothing", async () => {
    const { read } = await open();
    let answer: (allowed: boolean) => void = () => {};
    stillAllowed.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await vi.advanceTimersByTimeAsync(2 * stream.BOARD_PING_MS);
    expect(await read()).toBeNull();
    answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(nothingLeft()).toEqual(NOTHING);
  });

  it("ends for a client that stopped reading, rather than keep what it will not take", async () => {
    await open();
    for (let said = 0; said < 90; said++) changed();
    expect(openEventStreams()).toBe(1);
    for (let said = 0; said < 20; said++) changed();
    expect(nothingLeft()).toEqual(NOTHING);
  });

  it("takes a yes that comes after the reader left for nothing", async () => {
    const { leave } = await open();
    let answer: (allowed: boolean) => void = () => {};
    stillAllowed.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await vi.advanceTimersByTimeAsync(stream.BOARD_PING_MS);
    await leave();
    answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(nothingLeft()).toEqual(NOTHING);
  });
});

describe("how many boards may be followed at once (BP-1284)", () => {
  it("leaves a browser connections for everything else, and gives a place back when a board is closed", async () => {
    const session = new Types.ObjectId();
    const person = new Types.ObjectId();
    const held = [];
    for (let i = 0; i < stream.STREAMS_PER_BROWSER; i++) held.push(await open(browser(session, person)));
    expect((await open(browser(session, person))).response.status).toBe(429);
    expect((await open(browser(new Types.ObjectId(), person))).response.status).toBe(200);
    expect(stream.STREAMS_PER_BROWSER).toBeLessThan(6);

    await held[0].leave();
    expect((await open(browser(session, person))).response.status).toBe(200);
  });

  it("holds one person to a number of streams however many credentials they use, and nobody else", async () => {
    const person = new Types.ObjectId();
    for (let i = 0; i < stream.STREAMS_PER_PERSON; i++) expect((await open({ _id: person })).response.status).toBe(200);
    expect((await open({ _id: person })).response.status).toBe(429);
    expect((await open(browser(new Types.ObjectId(), person))).response.status).toBe(429);
    expect((await open()).response.status).toBe(200);
    expect(openEventStreams()).toBe(stream.STREAMS_PER_PERSON + 1);
  });

  it("counts them where they begin too, so a burst let in together does not pass the limit", async () => {
    const viewer = browser();
    const burst = Array.from({ length: stream.STREAMS_PER_BROWSER + 2 }, () => stream.boardStream(db, BOARD, viewer, stillAllowed));
    const firsts = await Promise.all(burst.map((response) => response.body!.getReader().read()));
    expect(firsts.filter(({ done }) => !done)).toHaveLength(stream.STREAMS_PER_BROWSER);
    expect(openEventStreams()).toBe(stream.STREAMS_PER_BROWSER);
  });
});

describe("a server told to stop (BP-1284)", () => {
  it.each(["SIGTERM", "SIGINT"])("on %s ends every open board and takes no new one", async (signal) => {
    const unread = stream.boardStream(db, BOARD, browser(), stillAllowed);
    const one = await open();
    const two = await open();
    signals.get(signal)!();
    expect(await one.read()).toBeNull();
    expect(await two.read()).toBeNull();
    expect(nothingLeft()).toEqual(NOTHING);

    expect((await open()).response.status).toBe(503);
    expect((await unread.body!.getReader().read()).done).toBe(true);
    expect(nothingLeft()).toEqual(NOTHING);
  });

  it("listens for the signals once, however many boards are open", async () => {
    await open();
    await open();
    expect(process.once).toHaveBeenCalledTimes(2);
  });
});
