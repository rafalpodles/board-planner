import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import { ConnectorRefusal } from "../sync";

const syncInBackground = vi.hoisted(() => vi.fn());
const plan = vi.hoisted(() => ({ value: "pro" as "free" | "pro" }));
const served = vi.hoisted(() => ({ still: true }));
const find = vi.hoisted(() => vi.fn());
vi.mock("./sync", () => ({ syncInBackground }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/organisation", () => ({ getOrganisation: async () => ({ entitlements: { plan: plan.value, features: [] } }) }));
const eachOrganisation = vi.fn((_job: string, work: (db: unknown) => Promise<void>, _options?: object) => work(db));
const db = { organisation: new Types.ObjectId(), Project: { find } };
vi.mock("@/lib/organisation-jobs", () => ({
  forEachServedOrganisation: (...args: [string, (db: unknown) => Promise<void>, object?]) => eachOrganisation(...args),
  stillServed: async () => served.still,
}));

const { jiraSyncTick } = await import("./schedule");
const { jiraSyncTickMs } = await import("./schedule-tick");

beforeEach(() => {
  vi.clearAllMocks();
  plan.value = "pro";
  served.still = true;
  find.mockReturnValue({ lean: async () => [{ _id: "p1" }, { _id: "p2" }, { _id: "p3" }] });
  syncInBackground.mockResolvedValue(true);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("a tick", () => {
  it("syncs every connected board that is not archived, whatever happens to the one before", async () => {
    syncInBackground.mockRejectedValueOnce(new Error("boom")).mockRejectedValueOnce(new ConnectorRefusal("already running", 409));

    await jiraSyncTick();

    expect(syncInBackground.mock.calls.map(([, id]) => id).sort()).toEqual(["p1", "p2", "p3"]);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.warn).not.toHaveBeenCalled();
    const set = { $gt: "" };
    expect(find).toHaveBeenCalledWith({ jiraHost: set, jiraEmail: set, jiraProjectKey: set, jiraToken: set, archived: { $ne: true } }, "_id");
  });

  it("does nothing for an organisation whose plan has no Jira", async () => {
    plan.value = "free";

    await jiraSyncTick();

    expect(find).not.toHaveBeenCalled();
  });

  it("serves several organisations at a time, so a slow one does not hold up all the others", async () => {
    await jiraSyncTick();

    expect(eachOrganisation).toHaveBeenCalledWith("Jira sync", expect.any(Function), { atOnce: 5 });
  });

  it("leaves an organisation that has had its time for the next tick, and does not begin with the same board then", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValueOnce(0.9).mockReturnValueOnce(0.5).mockReturnValueOnce(0.1);
    syncInBackground.mockImplementation(async () => vi.advanceTimersByTime(150_000));

    await jiraSyncTick();
    vi.useRealTimers();

    expect(syncInBackground.mock.calls.map(([, id]) => id)).toEqual(["p3", "p2"]);
  });

  it("stops between boards once the organisation is suspended", async () => {
    syncInBackground.mockImplementationOnce(async () => (served.still = false));

    await jiraSyncTick();

    expect(syncInBackground).toHaveBeenCalledTimes(1);
  });
});

describe("JIRA_SYNC_TICK_MS", () => {
  it.each([
    [undefined, 300_000],
    ["", 300_000],
    ["0", 0],
    ["60000", 60_000],
    ["59999", 300_000],
    ["-1", 300_000],
    ["soon", 300_000],
    ["99999999999", 300_000],
  ])("%j is %i", (raw, ms) => {
    expect(jiraSyncTickMs(raw)).toBe(ms);
  });

  it("says so at start when it cannot be used", () => {
    jiraSyncTickMs("soon", true);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("JIRA_SYNC_TICK_MS=soon"));
  });
});

describe("the scheduler", () => {
  it("arms one timer, which never starts a tick over another", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.stubEnv("JIRA_SYNC_TICK_MS", "60000");
    const { startJiraSyncScheduler } = await import("./schedule");
    let finish = () => {};
    syncInBackground.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));

    expect(startJiraSyncScheduler()).toEqual({ started: true, tickMs: 60_000 });
    expect(startJiraSyncScheduler()).toEqual({ started: false, reason: "already running" });
    await vi.advanceTimersByTimeAsync(180_000);
    expect(syncInBackground).toHaveBeenCalledTimes(1);

    syncInBackground.mockResolvedValue(true);
    finish();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(syncInBackground.mock.calls.length).toBeGreaterThan(3);
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("is off at 0", async () => {
    vi.resetModules();
    vi.stubEnv("JIRA_SYNC_TICK_MS", "0");
    const { startJiraSyncScheduler } = await import("./schedule");
    expect(startJiraSyncScheduler()).toEqual({ started: false, reason: "off" });
    vi.unstubAllEnvs();
  });
});
