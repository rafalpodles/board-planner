import { describe, it, expect, vi, beforeEach } from "vitest";
import { Types } from "mongoose";
import type { IMigration } from "@/models/migration";

const rows = new Map<string, IMigration>();
const copy = <T>(value: T): T => (value === undefined ? value : structuredClone(value));
const same = (a: unknown, b: unknown) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
const matches = (row: IMigration, filter: Record<string, unknown>) =>
  Object.entries(filter).every(([key, value]) => same(row[key as keyof IMigration], value));
let createFails: Error | null = null;

vi.mock("@/models/migration", () => ({
  Migration: {
    findById: (id: string) => ({ lean: async () => copy(rows.get(id)) ?? null }),
    find: () => ({ lean: async () => [...rows.values()].map(copy) }),
    create: async (doc: IMigration) => {
      if (createFails) throw createFails;
      if (rows.has(doc._id)) throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
      rows.set(doc._id, copy(doc));
      return doc;
    },
    updateOne: async (filter: Record<string, unknown>, update: { $set: Partial<IMigration> }) => {
      const row = rows.get(filter._id as string);
      if (!row || !matches(row, filter)) return { modifiedCount: 0 };
      rows.set(row._id, { ...row, ...copy(update.$set) });
      return { modifiedCount: 1 };
    },
  },
}));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn(async () => undefined) }));
vi.mock("@/lib/db-scope", () => ({ scoped: (organisation: Types.ObjectId) => ({ organisation }) }));
vi.mock("@/lib/organisation-jobs", () => ({ servedOrganisations: vi.fn(async () => []) }));

const { runMigrations, describeMigrations, currentBuild, afterMigrationsDelayMs, MigrationFailed } = await import("./migrations");
type DataMigration = import("./migrations").DataMigration;

const ORG_A = new Types.ObjectId();
const ORG_B = new Types.ObjectId();
const NOW = new Date("2026-12-16T12:00:00Z");
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function options(overrides: Record<string, unknown> = {}) {
  return {
    build: "abc1234",
    organisations: async () => [{ _id: ORG_A }, { _id: ORG_B }],
    now: () => NOW,
    sleep: tick,
    leaseMs: 60_000,
    heartbeatMs: 60_000,
    pollMs: 0,
    ...overrides,
  };
}

function migration(id: string, phase: "before" | "after", up: DataMigration["up"] = async () => ({ fixed: 1 })): DataMigration {
  return { id, phase, up: vi.fn(up) };
}

beforeEach(() => {
  rows.clear();
  createFails = null;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("runMigrations", () => {
  it("runs a pending migration once in every organisation and records the summed counts", async () => {
    const seen: string[] = [];
    const one = migration("0001-one", "before", async (db) => {
      seen.push(db.organisation.toHexString());
      return { fixed: 2, skipped: 1 };
    });

    const outcomes = await runMigrations("before", [one], options());

    expect(seen).toEqual([ORG_A.toHexString(), ORG_B.toHexString()]);
    expect(outcomes).toEqual([{ id: "0001-one", outcome: "applied", report: { organisations: 2, counts: { fixed: 4, skipped: 2 } } }]);
    expect(rows.get("0001-one")).toMatchObject({
      phase: "before",
      state: "applied",
      build: "abc1234",
      finishedAt: NOW,
      report: { organisations: 2, counts: { fixed: 4, skipped: 2 } },
      error: null,
    });
  });

  it("does not run an applied migration again", async () => {
    const one = migration("0001-one", "before");
    await runMigrations("before", [one], options());
    const again = await runMigrations("before", [one], options({ build: "def5678" }));

    expect(one.up).toHaveBeenCalledTimes(2);
    expect(again).toEqual([{ id: "0001-one", outcome: "already", report: { organisations: 2, counts: { fixed: 2 } } }]);
  });

  it("runs only the migrations of the phase it is asked for, in order", async () => {
    const order: string[] = [];
    const list = [
      migration("0001-a", "after", async () => (order.push("0001-a"), {})),
      migration("0002-b", "before", async () => (order.push("0002-b"), {})),
      migration("0003-c", "after", async () => (order.push("0003-c"), {})),
    ];

    await runMigrations("after", list, options({ organisations: async () => [{ _id: ORG_A }] }));

    expect(order).toEqual(["0001-a", "0003-c"]);
    expect(rows.has("0002-b")).toBe(false);
  });

  it("runs a migration once when two instances start together, and the second waits for the first", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const one = migration("0001-one", "before", async () => {
      await gate;
      return { fixed: 1 };
    });

    const first = runMigrations("before", [one], options());
    const second = runMigrations("before", [one], options());
    for (let i = 0; i < 5; i += 1) await tick();
    let secondDone = false;
    void second.then(() => (secondDone = true));
    await tick();
    expect(secondDone).toBe(false);

    release();
    const [a, b] = await Promise.all([first, second]);

    expect(one.up).toHaveBeenCalledTimes(2);
    expect([a[0].outcome, b[0].outcome].sort()).toEqual(["already", "applied"]);
  });

  it("takes over a migration whose runner stopped sending heartbeats", async () => {
    rows.set("0001-one", {
      _id: "0001-one",
      phase: "before",
      state: "running",
      build: "abc1234",
      runner: "dead",
      startedAt: new Date(NOW.getTime() - 120_000),
      heartbeatAt: new Date(NOW.getTime() - 60_001),
      finishedAt: null,
      report: null,
      error: null,
    });
    const one = migration("0001-one", "before");

    const outcomes = await runMigrations("before", [one], options());

    expect(outcomes[0].outcome).toBe("applied");
    expect(rows.get("0001-one")?.runner).not.toBe("dead");
  });

  it("does not take over a runner that sent a heartbeat after the row was read", async () => {
    rows.set("0001-one", {
      _id: "0001-one",
      phase: "before",
      state: "running",
      build: "abc1234",
      runner: "slow",
      startedAt: NOW,
      heartbeatAt: new Date(NOW.getTime() - 60_001),
      finishedAt: null,
      report: null,
      error: null,
    });
    let reads = 0;
    const now = () => {
      reads += 1;
      if (reads === 1) rows.set("0001-one", { ...rows.get("0001-one")!, heartbeatAt: NOW });
      return NOW;
    };
    const sleep = async () => {
      rows.set("0001-one", { ...rows.get("0001-one")!, state: "applied", report: { organisations: 1, counts: {} } });
    };
    const one = migration("0001-one", "before");

    const outcomes = await runMigrations("before", [one], options({ now, sleep }));

    expect(one.up).not.toHaveBeenCalled();
    expect(outcomes[0].outcome).toBe("already");
    expect(rows.get("0001-one")?.runner).toBe("slow");
  });

  it("lets one of two instances take over an abandoned migration, and the other waits", async () => {
    rows.set("0001-one", {
      _id: "0001-one",
      phase: "before",
      state: "running",
      build: "abc1234",
      runner: "dead",
      startedAt: NOW,
      heartbeatAt: new Date(NOW.getTime() - 60_001),
      finishedAt: null,
      report: null,
      error: null,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const one = migration("0001-one", "before", async () => {
      await gate;
      return { fixed: 1 };
    });
    const first = runMigrations("before", [one], options());
    const second = runMigrations("before", [one], options());
    for (let i = 0; i < 5; i += 1) await tick();
    release();

    const [a, b] = await Promise.all([first, second]);

    expect(one.up).toHaveBeenCalledTimes(2);
    expect([a[0].outcome, b[0].outcome].sort()).toEqual(["already", "applied"]);
  });

  it("keeps its claim alive with a heartbeat while it runs", async () => {
    let clock = NOW.getTime();
    const now = () => new Date((clock += 1_000));
    let beats = 0;
    const one = migration("0001-slow", "before", async () => {
      const startedAt = rows.get("0001-slow")!.heartbeatAt.getTime();
      while (rows.get("0001-slow")!.heartbeatAt.getTime() === startedAt && beats < 200) {
        beats += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return {};
    });

    await runMigrations("before", [one], options({ now, heartbeatMs: 10, organisations: async () => [{ _id: ORG_A }] }));

    expect(beats).toBeLessThan(200);
  });

  it("does not swallow a database error that is not another instance's claim", async () => {
    createFails = new Error("not primary");
    const one = migration("0001-one", "before");

    await expect(runMigrations("before", [one], options())).rejects.toThrow("not primary");
    expect(one.up).not.toHaveBeenCalled();
  });

  it("waits on a running migration whose heartbeat is inside the lease", async () => {
    rows.set("0001-one", {
      _id: "0001-one",
      phase: "before",
      state: "running",
      build: "abc1234",
      runner: "alive",
      startedAt: new Date(NOW.getTime() - 3_600_000),
      heartbeatAt: new Date(NOW.getTime() - 60_000),
      finishedAt: null,
      report: null,
      error: null,
    });
    let polls = 0;
    const sleep = async () => {
      polls += 1;
      if (polls === 3) rows.set("0001-one", { ...rows.get("0001-one")!, state: "applied", report: { organisations: 1, counts: {} } });
    };
    const one = migration("0001-one", "before");

    const outcomes = await runMigrations("before", [one], options({ sleep }));

    expect(polls).toBe(3);
    expect(one.up).not.toHaveBeenCalled();
    expect(outcomes[0].outcome).toBe("already");
  });

  it("records a failure with its build, throws, and runs none of the migrations after it", async () => {
    const broken = migration("0001-broken", "before", async () => {
      throw new TypeError("cannot read x");
    });
    const next = migration("0002-next", "before");

    const run = runMigrations("before", [broken, next], options());

    await expect(run).rejects.toThrow(MigrationFailed);
    await expect(run).rejects.toThrow("Migration 0001-broken failed: TypeError: cannot read x");
    expect(rows.get("0001-broken")).toMatchObject({ state: "failed", build: "abc1234", error: "TypeError: cannot read x", finishedAt: NOW });
    expect(next.up).not.toHaveBeenCalled();
  });

  it("refuses a migration that failed in this deploy without running it again", async () => {
    const broken = migration("0001-broken", "before", async () => {
      throw new Error("boom");
    });
    await expect(runMigrations("before", [broken], options())).rejects.toThrow(MigrationFailed);

    await expect(runMigrations("before", [broken], options())).rejects.toThrow(/failed in this deploy \(abc1234\)/);
    expect(broken.up).toHaveBeenCalledTimes(1);
  });

  it("runs a migration that failed in an earlier build again", async () => {
    let fail = true;
    const flaky = migration("0001-flaky", "before", async () => {
      if (fail) throw new Error("boom");
      return { fixed: 1 };
    });
    await expect(runMigrations("before", [flaky], options())).rejects.toThrow(MigrationFailed);
    fail = false;

    const outcomes = await runMigrations("before", [flaky], options({ build: "def5678" }));

    expect(outcomes[0].outcome).toBe("applied");
    expect(rows.get("0001-flaky")).toMatchObject({ state: "applied", build: "def5678", error: null });
  });

  it("keeps the recorded error short", async () => {
    const loud = migration("0001-loud", "before", async () => {
      throw new Error("x".repeat(2_000));
    });

    await expect(runMigrations("before", [loud], options())).rejects.toThrow(MigrationFailed);

    expect(rows.get("0001-loud")!.error!.length).toBeLessThanOrEqual(501);
  });
});

describe("describeMigrations", () => {
  it("names each migration with its state and counts", async () => {
    await runMigrations("before", [migration("0001-one", "before")], options());
    await expect(
      runMigrations("before", [migration("0002-two", "before", async () => Promise.reject(new Error("boom")))], options())
    ).rejects.toThrow();

    const summary = await describeMigrations([
      migration("0001-one", "before"),
      migration("0002-two", "before"),
      migration("0003-three", "after"),
    ]);

    expect(summary).toBe(
      'Migrations: 0001-one applied 2026-12-16 in 2 organisation(s) {"fixed":2}; 0002-two failed (build abc1234): Error: boom; 0003-three pending'
    );
  });
});

describe("currentBuild", () => {
  it("is Railway's deployment, else the commit, else the package version", () => {
    expect(currentBuild({ RAILWAY_DEPLOYMENT_ID: "dep-1", RAILWAY_GIT_COMMIT_SHA: "abcdef1234567" })).toBe("dep-1");
    expect(currentBuild({ RAILWAY_GIT_COMMIT_SHA: "ABCDEF1234567" })).toBe("abcdef1234567");
    expect(currentBuild({})).toMatch(/^v\d+\.\d+\.\d+/);
  });
});

describe("afterMigrationsDelayMs", () => {
  it("waits a minute by default, takes a whole number, and 0 turns it off", () => {
    expect(afterMigrationsDelayMs({})).toBe(60_000);
    expect(afterMigrationsDelayMs({ DATA_MIGRATIONS_AFTER_MS: "5000" })).toBe(5_000);
    expect(afterMigrationsDelayMs({ DATA_MIGRATIONS_AFTER_MS: "0" })).toBe(0);
  });

  it("falls back to the default on a value that is not a whole number, and says so", () => {
    expect(afterMigrationsDelayMs({ DATA_MIGRATIONS_AFTER_MS: "soon" })).toBe(60_000);
    expect(afterMigrationsDelayMs({ DATA_MIGRATIONS_AFTER_MS: "-1" })).toBe(60_000);
    expect(afterMigrationsDelayMs({ DATA_MIGRATIONS_AFTER_MS: String(2 ** 31) })).toBe(60_000);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("DATA_MIGRATIONS_AFTER_MS=soon"));
  });
});
