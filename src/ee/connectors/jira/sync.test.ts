import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import type { ScopedDb } from "@/lib/db-scope";
import { ConnectorRefusal } from "../sync";
import { fakeCollection, type Row } from "../tracker/fake-collection";
import { JiraRefusal } from "./client";

const runRound = vi.hoisted(() => vi.fn());
vi.mock("../tracker/round", () => ({ runRound }));
const raiseBoardVersion = vi.hoisted(() => vi.fn());
vi.mock("@/lib/board-version", () => ({ raiseBoardVersion }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/lib/encryption", () => ({ decryptSecret: (sealed: string) => sealed.replace("sealed:", "") }));

const { jiraSyncState, syncInBackground, syncProjectWithJira } = await import("./sync");

const PROJECT = new Types.ObjectId();
const TARGET = "https://team.atlassian.net ABC";
const RESULT = { created: 0, updated: 1, sent: 0, problems: 0, more: false };
const NOW = new Date();
const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

let project: Row & Record<string, unknown>;
let state: Row[];
let links: Row[];
let tasks: Row[];

const Task = fakeCollection(() => tasks, ["project"]);
const db = {
  organisation: new Types.ObjectId(),
  Project: { findById: () => ({ lean: async () => project }) },
  TrackerSync: fakeCollection(() => state, ["project"]),
  TrackerLink: fakeCollection(() => links, ["project"]),
  Task: { ...Task, countDocuments: async (filter: Record<string, unknown>) => ((await Task.find(filter).lean()) as Row[]).length },
} as unknown as ScopedDb;

beforeEach(() => {
  vi.clearAllMocks();
  runRound.mockResolvedValue(RESULT);
  project = {
    _id: PROJECT,
    key: "BP",
    columns: [],
    jiraHost: "https://team.atlassian.net",
    jiraEmail: "sync@example.com",
    jiraProjectKey: "ABC",
    jiraToken: "sealed:one",
    jiraIssueType: "10001",
  };
  state = [{ _id: new Types.ObjectId(), source: "Jira", target: TARGET, syncedAt: later(-10), error: "", pausedUntil: null, refusedSecret: "" }];
  links = [];
  tasks = [];
});

describe("what a round leaves behind", () => {
  const sync = async () => (await syncProjectWithJira(db, String(PROJECT))).status;

  it("is the time it went through, and nothing of an earlier failure", async () => {
    Object.assign(state[0], { error: "old", pausedUntil: later(5), refusedSecret: "x", syncedAt: null });

    expect(await sync()).toBe(200);

    expect(state[0]).toMatchObject({ error: "", pausedUntil: null, refusedSecret: "", syncedAt: expect.any(Date) });
  });

  it("is why it stopped, in words, with the last good time kept", async () => {
    runRound.mockRejectedValue(new ConnectorRefusal("No column fits Open.", 400));

    expect(await sync()).toBe(400);

    expect(state[0]).toMatchObject({ error: "No column fits Open.", pausedUntil: null, refusedSecret: "", syncedAt: later(-10) });
  });

  it("is Jira's own reason when it names a time to come back with another refusal", async () => {
    runRound.mockRejectedValue(new JiraRefusal("Jira answered 503.", 503, {}, [], 60_000));
    await sync();
    expect(state[0]).toMatchObject({ error: "Jira answered 503.", pausedUntil: expect.any(Date) });

    runRound.mockRejectedValue(new JiraRefusal("Try again in 60 seconds.", 429, {}, [], 60_000));
    await sync();
    expect(state[0].error).toBe("Jira asked to slow down.");
  });

  it("does not repeat what broke inside this server", async () => {
    runRound.mockRejectedValue(new Error("E11000 dup key at db.internal"));

    await expect(sync()).rejects.toThrow("E11000");

    expect(state[0].error).toContain("error of this server");
    expect(state[0].error).not.toContain("E11000");
  });

  it("raises the board's version when it broke off, since the answer is no success and the first page may be written (BP-1248)", async () => {
    await sync();
    expect(raiseBoardVersion, "the project middleware raises for a success").not.toHaveBeenCalled();

    runRound.mockRejectedValueOnce(new JiraRefusal("Jira answered 503.", 503));
    expect(await sync()).not.toBe(200);
    expect(raiseBoardVersion.mock.calls).toEqual([[db, String(PROJECT)]]);
  });

  it("is nothing when another round had the board", async () => {
    runRound.mockRejectedValue(new ConnectorRefusal("already running", 409));

    expect(await sync()).toBe(409);

    expect(state[0].error).toBe("");
  });
});

describe("a round in the background", () => {
  const tick = (now = NOW) => syncInBackground(db, String(PROJECT), now);

  it("runs on a board that was synced with this Jira project before", async () => {
    expect(await tick()).toBe(true);
    expect(runRound).toHaveBeenCalledTimes(1);
  });

  it("raises the board's version once for a round that wrote, or broke off and may have (BP-1248)", async () => {
    await tick();
    expect(raiseBoardVersion.mock.calls).toEqual([[db, String(PROJECT)]]);

    runRound.mockResolvedValueOnce({ ...RESULT, updated: 0 });
    await tick();
    expect(raiseBoardVersion).toHaveBeenCalledTimes(1);

    runRound.mockRejectedValueOnce(new Error("half way"));
    await expect(tick()).rejects.toThrow("half way");
    expect(raiseBoardVersion).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["nobody has synced yet", () => (state = [])],
    ["whose first sync never went through", () => Object.assign(state[0], { syncedAt: null })],
    ["pointed at another project since", () => Object.assign(project, { jiraProjectKey: "XYZ" })],
    ["pointed at another site since", () => Object.assign(project, { jiraHost: "https://other.atlassian.net" })],
  ])("does not run on a board %s", async (_what, arrange) => {
    arrange();

    expect(await tick()).toBe(false);
    expect(runRound).not.toHaveBeenCalled();
  });

  it("waits as long as Jira asked", async () => {
    runRound.mockRejectedValueOnce(new JiraRefusal("slow down", 429, {}, [], 30 * 60_000));
    await expect(tick()).rejects.toThrow("slow down");

    expect(await tick(later(29))).toBe(false);
    expect(await tick(later(31))).toBe(true);
  });

  it("does not ask again with a token Jira turned down, and does with one entered since", async () => {
    runRound.mockRejectedValueOnce(new JiraRefusal("not accepted", 401));
    await expect(tick()).rejects.toThrow("not accepted");
    expect(await tick()).toBe(false);

    project.jiraToken = "sealed:two";
    expect(await tick()).toBe(true);
  });

  it("does with the e-mail of the account corrected", async () => {
    runRound.mockRejectedValueOnce(new JiraRefusal("not accepted", 401));
    await expect(tick()).rejects.toThrow("not accepted");

    project.jiraEmail = "right@example.com";
    expect(await tick()).toBe(true);
  });

  it("asks again at once after any other trouble", async () => {
    runRound.mockRejectedValueOnce(new JiraRefusal("Jira answered 503.", 503));
    await expect(tick()).rejects.toThrow("503");

    expect(await tick()).toBe(true);
  });
});

describe("the state of the sync", () => {
  const task = (taskNumber: number, over: object = {}) => {
    const row = { _id: new Types.ObjectId(), taskNumber, title: `Task ${taskNumber}`, archivedAt: null, ...over };
    tasks.push(row);
    return row;
  };
  const link = (row: Row, problem: string, site = "https://team.atlassian.net", externalKey = `ABC-${row.taskNumber}`) =>
    links.push({ _id: new Types.ObjectId(), source: "Jira", site, task: row._id, problem, externalKey });

  it("names the tasks out of step and why, not the archived ones nor those of a site or project before", async () => {
    link(task(1), "no way");
    link(task(2), "");
    link(task(3, { archivedAt: new Date() }), "archived");
    link(task(4), "other site", "https://old.atlassian.net");
    link(task(5), "read only");
    link(task(6), "other project", undefined, "XABC-6");

    expect(await jiraSyncState(db, String(PROJECT))).toEqual({
      everyMs: 300_000,
      automatic: true,
      syncedAt: later(-10).toISOString(),
      error: "",
      pausedUntil: null,
      problemCount: 2,
      problems: [
        { taskNumber: 5, title: "Task 5", problem: "read only" },
        { taskNumber: 1, title: "Task 1", problem: "no way" },
      ],
    });
  });

  it("says whether the board is synced by itself as it stands, and nothing of the project it was connected to before", async () => {
    const shown = () => jiraSyncState(db, String(PROJECT));
    runRound.mockRejectedValueOnce(new JiraRefusal("not accepted", 401));
    await syncProjectWithJira(db, String(PROJECT));
    expect(await shown()).toMatchObject({ automatic: false, error: "not accepted", syncedAt: later(-10).toISOString() });

    project.jiraProjectKey = "XYZ";
    expect(await shown()).toMatchObject({ automatic: false, error: "", syncedAt: null });

    Object.assign(project, { jiraProjectKey: "ABC" });
    Object.assign(state[0], { syncedAt: null, refusedSecret: "", pausedUntil: later(5) });
    expect(await shown()).toMatchObject({ automatic: false, pausedUntil: later(5).toISOString() });
  });

  it("names no issue that was not made once nobody asks for new ones", async () => {
    link(task(1), "no such type", undefined, "");
    link(task(2), "read only");
    expect((await jiraSyncState(db, String(PROJECT))).problemCount).toBe(2);

    project.jiraIssueType = "";
    expect((await jiraSyncState(db, String(PROJECT))).problems).toEqual([{ taskNumber: 2, title: "Task 2", problem: "read only" }]);
  });

  it("shows fifty and counts them all", async () => {
    for (let n = 1; n <= 53; n++) link(task(n), "no way");

    const shown = await jiraSyncState(db, String(PROJECT));

    expect(shown.problemCount).toBe(53);
    expect(shown.problems).toHaveLength(50);
  });

  it("reads on a board that was never synced, and forgets a pause that is over", async () => {
    Object.assign(state[0], { pausedUntil: later(-1) });
    expect((await jiraSyncState(db, String(PROJECT))).pausedUntil).toBeNull();
    Object.assign(state[0], { pausedUntil: later(5) });
    expect((await jiraSyncState(db, String(PROJECT))).pausedUntil).toBe(later(5).toISOString());

    state = [];
    project.jiraHost = "";
    expect(await jiraSyncState(db, String(PROJECT))).toMatchObject({ syncedAt: null, error: "", problems: [] });
  });
});
