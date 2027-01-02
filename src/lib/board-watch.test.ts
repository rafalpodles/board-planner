import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import type { ScopedDb } from "./db-scope";

const connectDB = vi.fn(async () => {});
vi.mock("./db", () => ({ connectDB }));

const { BOARD_WATCH_MS, watchBoard } = await import("./board-watch");
const { loggingOrganisation } = await import("./organisation-log");

const BOARD = "69a52e3b399b27d3cbb2c5a5";
const OTHER = "69a52e3b399b27d3cbb2c5a6";

function organisation() {
  const versions = new Map<string, number | undefined>([[BOARD, undefined], [OTHER, 7]]);
  const asked: string[][] = [];
  const read = vi.fn(async (ids: string[]): Promise<object[]> =>
    ids.filter((id) => versions.has(id)).map((id) => ({ _id: new Types.ObjectId(id), boardVersion: versions.get(id) }))
  );
  const find = (filter: { _id: { $in: string[] } }) => {
    asked.push(filter._id.$in);
    return { select: () => ({ lean: () => read(filter._id.$in) }) };
  };
  return { db: { organisation: new Types.ObjectId(), Project: { find } } as unknown as ScopedDb, versions, asked, read };
}

const second = () => vi.advanceTimersByTimeAsync(BOARD_WATCH_MS);
const stops: (() => void)[] = [];
const watch = (...args: Parameters<typeof watchBoard>) => {
  const stop = watchBoard(...args);
  stops.push(stop);
  return stop;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await vi.advanceTimersByTimeAsync(BOARD_WATCH_MS);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("watchBoard (BP-1248)", () => {
  it("reads once a second, only the boards somebody has open, and nothing once the last one is closed", async () => {
    const { db, asked } = organisation();
    expect(vi.getTimerCount()).toBe(0);
    const stopOne = watch(db, BOARD, vi.fn());
    const stopTwo = watch(db, BOARD, vi.fn());
    const stopOther = watch(db, OTHER, vi.fn());
    await second();
    expect(asked).toEqual([[BOARD, OTHER]]);

    stopOther();
    stopOne();
    stopOne();
    await second();
    expect(asked).toEqual([[BOARD, OTHER], [BOARD]]);

    stopTwo();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * BOARD_WATCH_MS);
    expect(asked).toHaveLength(2);
    expect(connectDB).toHaveBeenCalledTimes(2);
  });

  it("calls once when the watch takes hold, then once for each second in which the version moved", async () => {
    const { db, versions } = organisation();
    const onChange = vi.fn();
    watch(db, BOARD, onChange);
    await second();
    await second();
    expect(onChange).toHaveBeenCalledTimes(1);

    versions.set(BOARD, 1);
    await second();
    versions.set(BOARD, 40);
    await second();
    await second();
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it("gives a watcher that came later its own first call, and the earlier ones none for it", async () => {
    const { db } = organisation();
    const early = vi.fn();
    const late = vi.fn();
    watch(db, OTHER, early);
    await second();
    watch(db, OTHER, late);
    await second();
    expect([early, late].map((fn) => fn.mock.calls.length)).toEqual([1, 1]);
  });

  it("says once that a board was deleted", async () => {
    const { db, versions } = organisation();
    const onChange = vi.fn();
    watch(db, BOARD, onChange);
    await second();
    versions.delete(BOARD);
    await second();
    await second();
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("does not call a watcher that left while the boards were being read", async () => {
    const { db, read } = organisation();
    let answer = (_rows: object[]) => {};
    read.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const onChange = vi.fn();
    const stop = watch(db, OTHER, onChange);
    await second();
    stop();
    answer([{ _id: new Types.ObjectId(OTHER), boardVersion: 8 }]);
    await second();
    expect(onChange).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not call a watcher that another one's call has just ended", async () => {
    const { db } = organisation();
    const ended = vi.fn();
    let stop = () => {};
    watch(db, OTHER, () => stop());
    stop = watch(db, OTHER, ended);
    await second();
    expect(ended).not.toHaveBeenCalled();
  });

  it("says nothing of a board opened while the others were being read until it has read that one too", async () => {
    const { db, read } = organisation();
    let answer = (_rows: object[]) => {};
    read.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const late = vi.fn();
    watch(db, BOARD, vi.fn());
    await second();
    watch(db, OTHER, late);
    answer([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(late).not.toHaveBeenCalled();
    await second();
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("goes round once when a watcher leaves and comes back from its own call", async () => {
    const { db } = organisation();
    let calls = 0;
    let stop = () => {};
    const again = () => {
      if (++calls > 50) throw new Error("called without end");
      stop();
      stop = watch(db, OTHER, again);
    };
    watch(db, OTHER, vi.fn());
    stop = watch(db, OTHER, again);
    await second();
    expect(calls).toBe(1);
    await second();
    expect(calls).toBe(2);
  });

  it("leaves a board somebody opened again alone when the one before is ended a second time", async () => {
    const { db } = organisation();
    const stop = watch(db, OTHER, vi.fn());
    stop();
    const reopened = vi.fn();
    watch(db, OTHER, reopened);
    stop();
    await second();
    expect(reopened).toHaveBeenCalledTimes(1);
  });

  it("stops reading the organisation whose last watcher left, and only that one", async () => {
    const left = organisation();
    const stays = organisation();
    const stop = watch(left.db, BOARD, vi.fn());
    watch(stays.db, BOARD, vi.fn());
    stop();
    await second();
    expect([left.asked, stays.asked]).toEqual([[], [[BOARD]]]);
  });

  it("knows a board by its id in capitals too", async () => {
    const { db, versions, asked } = organisation();
    const onChange = vi.fn();
    watch(db, OTHER.toUpperCase(), onChange);
    await second();
    expect(asked).toEqual([[OTHER]]);
    versions.set(OTHER, 8);
    await second();
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("refuses an id that is none at the door, so that the organisation's other boards are still read", async () => {
    const { db, asked } = organisation();
    watch(db, BOARD, vi.fn());
    expect(() => watch(db, "BP", vi.fn())).toThrow();
    await second();
    expect(asked).toEqual([[BOARD]]);
  });

  it("writes one line for each organisation that cannot be read, and another when it fails again", async () => {
    const first = organisation();
    const other = organisation();
    watch(first.db, BOARD, vi.fn());
    watch(other.db, BOARD, vi.fn());
    first.read.mockRejectedValue(new Error("refused"));
    await vi.advanceTimersByTimeAsync(5 * BOARD_WATCH_MS);
    expect(console.error).toHaveBeenCalledTimes(1);

    other.read.mockRejectedValueOnce(new Error("refused"));
    await vi.advanceTimersByTimeAsync(5 * BOARD_WATCH_MS);
    expect(console.error).toHaveBeenCalledTimes(2);

    other.read.mockRejectedValueOnce(new Error("refused"));
    await second();
    expect(console.error).toHaveBeenCalledTimes(3);
  });

  it("waits for a slow answer before it asks again", async () => {
    const { db, asked, read } = organisation();
    let answer = (_rows: object[]) => {};
    read.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    watch(db, OTHER, vi.fn());
    await second();
    watch(db, BOARD, vi.fn());
    await vi.advanceTimersByTimeAsync(5 * BOARD_WATCH_MS);
    expect(asked).toHaveLength(1);
    answer([]);
    await second();
    expect(asked).toEqual([[OTHER], [OTHER, BOARD]]);
  });

  it("writes one line for an outage, and tells of a change made during it", async () => {
    const { db, versions } = organisation();
    const onChange = vi.fn();
    watch(db, OTHER, onChange);
    await second();

    connectDB.mockRejectedValue(new Error("no server"));
    await vi.advanceTimersByTimeAsync(60 * BOARD_WATCH_MS);
    expect(console.error).toHaveBeenCalledTimes(1);
    versions.set(OTHER, 8);
    connectDB.mockResolvedValue(undefined);
    await second();
    expect(onChange).toHaveBeenCalledTimes(2);

    connectDB.mockRejectedValueOnce(new Error("no server"));
    await second();
    expect(console.error).toHaveBeenCalledTimes(2);
  });

  it("keeps one organisation's failure, and one watcher's, from the others", async () => {
    const broken = organisation();
    broken.read.mockRejectedValue(new Error("refused"));
    const sound = organisation();
    const seen: (string | undefined)[] = [];
    const last = vi.fn(() => void seen.push(loggingOrganisation()));
    watch(broken.db, BOARD, vi.fn());
    watch(sound.db, BOARD, () => { throw new Error("its stream is gone"); });
    watch(sound.db, BOARD, last);
    await second();
    expect(last).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([sound.db.organisation.toHexString()]);
  });

  it("does not keep the process alive", () => {
    vi.useRealTimers();
    const real = globalThis.setTimeout;
    const unref = vi.fn();
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, ms: number) => {
      const timer = real(work, ms);
      const original = timer.unref.bind(timer);
      timer.unref = () => (unref(), original());
      return timer;
    }) as never);
    watch(organisation().db, BOARD, vi.fn())();
    expect(unref).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
  });
});
