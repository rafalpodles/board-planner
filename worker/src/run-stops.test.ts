import { describe, expect, it, vi } from "vitest";
import { createRunGuard } from "./commands.js";
import { createRunStops, parseStop, parseStops, RunStop, StoppedByPerson } from "./run-stops.js";

const TASK = "6a7c686f70ed274cf658b1b3";
const PROJECT = "69a52e3b399b27d3cbb2c5b7";
const stopOf = (runId: string, by = "Ann"): RunStop => ({ runId, projectId: PROJECT, taskId: TASK, by });

function setup(settleLost: (stop: RunStop, unanswered: boolean) => Promise<void> = async () => {}) {
  const abort = vi.fn();
  const settle = vi.fn(settleLost);
  const log = vi.fn();
  return { abort, settle, log, stops: createRunStops({ runs: { abort }, settleLost: settle, log }) };
}

describe("parseStops", () => {
  it("reads what the board sends", () => {
    expect(parseStops([stopOf("run-1")])).toEqual([stopOf("run-1")]);
  });

  it.each([
    ["no run", { ...stopOf("run-1"), runId: undefined }],
    ["a run id that is a path", { ...stopOf("../../run") }],
    ["a task that is a path", { ...stopOf("run-1"), taskId: "../tasks" }],
    ["a project that is not an id", { ...stopOf("run-1"), projectId: "p1" }],
    ["nothing", null],
  ])("drops an entry with %s", (_what, entry) => {
    expect(parseStop(entry)).toBeNull();
    expect(parseStops([entry, stopOf("run-2")])).toEqual([stopOf("run-2")]);
  });

  it("answers nothing for a board that sends none", () => {
    expect(parseStops(undefined)).toEqual([]);
  });

  it("keeps a name to plain words, so a comment carries no mention and no markdown", () => {
    expect(parseStop(stopOf("run-1", "@ann\n`x` [Zoë](http://e) O'Neil"))?.by).toBe("ann x Zoë (http e) O'Neil");
    expect(parseStop(stopOf("run-1", "@@@"))?.by).toBe("somebody");
  });
});

describe("createRunStops", () => {
  it("aborts the run it names, as stopped by that person, once however often the board repeats it", () => {
    const { stops, abort } = setup();
    stops.claiming("run-1");
    stops.started("run-1");

    stops.ask(stopOf("run-1"));
    stops.ask(stopOf("run-1"));

    expect(abort).toHaveBeenCalledTimes(1);
    expect(abort.mock.calls[0][0]).toBeInstanceOf(StoppedByPerson);
    expect(abort.mock.calls[0][0].by).toBe("Ann");
  });

  it("never touches the run after the one it names", () => {
    const { stops, abort, settle } = setup();
    stops.started("run-1");
    stops.ended("run-1");
    stops.started("run-2");

    stops.ask(stopOf("run-1"));

    expect(abort).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it("stops a later run too, after one that was stopped", () => {
    const { stops, abort } = setup();
    for (const run of ["run-1", "run-2"]) {
      stops.started(run);
      stops.ask(stopOf(run));
      stops.ended(run);
    }

    expect(abort).toHaveBeenCalledTimes(2);
  });

  it("keeps a stop that arrives between the claim and the start, and applies it at the start", () => {
    const { stops, abort, settle } = setup();
    stops.claiming("run-1");

    stops.ask(stopOf("run-1"));
    expect(abort).not.toHaveBeenCalled();
    stops.started("run-1");

    expect(abort).toHaveBeenCalledTimes(1);
    expect(settle).not.toHaveBeenCalled();
  });

  it("settles at once a run this process never had, which a worker that died was holding", async () => {
    let finish = () => {};
    const { stops, abort, settle } = setup(() => new Promise((resolve) => (finish = resolve)));

    stops.ask(stopOf("run-old"));
    stops.ask(stopOf("run-old"));

    expect(settle).toHaveBeenCalledTimes(1);
    expect(abort).not.toHaveBeenCalled();
    finish();
  });

  it("tries a run it could not settle again on the next answer", async () => {
    const { stops, settle, log } = setup(async () => Promise.reject(new Error("offline")));

    stops.ask(stopOf("run-old"));
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("offline")));
    await new Promise((resolve) => setImmediate(resolve));
    stops.ask(stopOf("run-old"));

    expect(settle).toHaveBeenCalledTimes(2);
  });

  it("settles a run whose claim answer was lost, since nothing here is running it", () => {
    const { stops, settle } = setup();
    stops.claiming("run-1");
    stops.claimFailed("run-1");
    for (let poll = 0; poll < 60; poll++) {
      stops.claiming(`empty-${poll}`);
      stops.notClaimed(`empty-${poll}`);
    }

    stops.ask(stopOf("run-1"));
    stops.ask(stopOf("run-old"));

    expect(settle.mock.calls).toEqual([[stopOf("run-1"), true], [stopOf("run-old"), false]]);
  });

  it("ends the run under a real guard with the reason the pipeline reads", async () => {
    const runs = createRunGuard();
    const stops = createRunStops({ runs, settleLost: async () => {}, log: vi.fn() });
    stops.claiming("run-1");
    stops.ask(stopOf("run-1"));

    const reason = await runs.under(async (signal) => {
      stops.started("run-1");
      return signal.reason;
    });

    expect(reason).toBeInstanceOf(StoppedByPerson);
  });
});
