import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const connect = vi.fn();
const close = vi.fn();
// `client` rather than the connection's own `close`: the code closes the MongoClient, because
// closing the connection would make mongoose rebuild every model's indexes on the reconnect.
type FakeClient = {
  close: () => Promise<void>;
  db?: () => { command: (cmd: unknown) => Promise<unknown> };
  s?: { activeSessions: Set<unknown>; activeCursors: Set<unknown> };
};
// The driver state releaseAbandonedClient reads to tell whether anything still runs on a client
const idle = () => ({ activeSessions: new Set<unknown>(), activeCursors: new Set<unknown>() });
const connection: {
  readyState: number;
  client?: FakeClient;
  getClient: () => FakeClient | undefined;
} = {
  readyState: 1,
  client: { close, s: idle() },
  getClient: () => connection.client,
};

vi.mock("mongoose", () => ({ default: { connect, connection } }));

type Db = typeof import("./db");

// The shapes the driver really produces. A plain `new Error("ECONNREFUSED")` is not one of them, and
// a fixture the system never builds cannot tell an outage from a misconfiguration — which is the
// only distinction this file exists to check.
function named(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

const refused = () =>
  named("MongooseServerSelectionError", "connect ECONNREFUSED 127.0.0.1:27017");
const misconfigured = () =>
  named("MongoParseError", 'tls/ssl must be either "true" or "false"');
const bufferingTimedOut = () =>
  named("MongooseError", "Operation `sessions.findOne()` buffering timed out after 10000ms");

async function freshModule(): Promise<Db> {
  vi.resetModules();
  return import("./db");
}

describe("connectDB", () => {
  beforeEach(() => {
    process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/test";
    connect.mockReset();
    close.mockReset();
    close.mockResolvedValue(undefined);
    connection.client = { close, s: idle() };
    connection.readyState = 1;
    delete (globalThis as { mongooseCache?: unknown }).mongooseCache;
  });

  afterEach(() => vi.restoreAllMocks());

  it("reuses one connection across calls", async () => {
    const { connectDB } = await freshModule();
    connect.mockResolvedValue({ ok: true });

    await connectDB();
    await connectDB();

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("reports an unreachable database as its own failure, carrying the cause", async () => {
    const { connectDB, DatabaseUnavailableError } = await freshModule();
    const cause = refused();
    connect.mockRejectedValue(cause);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const thrown = await connectDB().catch((e) => e);

    expect(thrown).toBeInstanceOf(DatabaseUnavailableError);
    expect(thrown.cause).toBe(cause);
    expect(thrown.message).toBe("connect ECONNREFUSED 127.0.0.1:27017");
  });

  // The bug behind BP-362's second half: the rejected promise stayed in the cache, so it became the
  // answer to every later request. One refused connection — at boot, or a restart of the database —
  // left the instance permanently unable to reach a database that had already come back, and only
  // a redeploy fixed it.
  it("retries after a failure instead of serving the rejection forever", async () => {
    vi.useFakeTimers();
    const { connectDB } = await freshModule();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    connect.mockRejectedValueOnce(refused()).mockResolvedValue({ ok: true });

    await expect(connectDB()).rejects.toThrow();
    // Past the burst cooldown: within it the answer comes from the last failure by design, which is
    // a different thing from the rejected promise being cached forever
    vi.advanceTimersByTime(1_500);
    await expect(connectDB()).resolves.toEqual({ ok: true });

    expect(connect).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("names the cause once per outage, not once per request", async () => {
    vi.useFakeTimers();
    const { connectDB } = await freshModule();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    connect.mockRejectedValue(refused());

    // Spread across the cooldown so these are genuine attempts rather than the burst absorber
    for (let i = 0; i < 5; i++) {
      await connectDB().catch(() => {});
      vi.advanceTimersByTime(1_500);
    }

    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain("MongoDB is unreachable");
    expect(connect).toHaveBeenCalledTimes(5);
    vi.useRealTimers();
  });

  it("says so once when the database comes back", async () => {
    vi.useFakeTimers();
    const { connectDB } = await freshModule();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    connect.mockRejectedValueOnce(refused()).mockResolvedValue({ ok: true });

    await connectDB().catch(() => {});
    vi.advanceTimersByTime(1_500);
    await connectDB();
    await connectDB();

    expect(log.mock.calls.filter((c) => String(c[0]).includes("reachable again"))).toHaveLength(1);
  });

  it("stays quiet on a first connection that works", async () => {
    const { connectDB } = await freshModule();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    connect.mockResolvedValue({ ok: true });

    await connectDB();

    expect(error).not.toHaveBeenCalled();
    expect(log.mock.calls.filter((c) => String(c[0]).includes("reachable again"))).toHaveLength(0);
  });

  it("still refuses to guess at a missing URI", async () => {
    const { connectDB, DatabaseUnavailableError } = await freshModule();
    delete process.env.MONGODB_URI;

    const thrown = await connectDB().catch((e) => e);

    // Misconfiguration, not an outage: nothing will fix it by being retried, and answering 503
    // would tell an operator to wait for a database that was never named
    expect(thrown).not.toBeInstanceOf(DatabaseUnavailableError);
    expect(thrown.message).toContain("MONGODB_URI");
    expect(connect).not.toHaveBeenCalled();
  });
});

describe("connectDB — a wrong deployment is not an outage", () => {
  beforeEach(() => {
    process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/test";
    connect.mockReset();
    close.mockReset();
    close.mockResolvedValue(undefined);
    connection.client = { close, s: idle() };
    connection.readyState = 1;
    delete (globalThis as { mongooseCache?: unknown }).mongooseCache;
  });

  afterEach(() => vi.restoreAllMocks());

  // Wrapping every rejection made a config typo present as a transient outage: the client retries
  // every few seconds forever, and the one line naming the cause had scrolled away
  it("leaves a configuration fault as itself, so it answers 500 rather than 'retry'", async () => {
    const { connectDB, DatabaseUnavailableError } = await freshModule();
    const cause = misconfigured();
    connect.mockRejectedValue(cause);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const thrown = await connectDB().catch((e) => e);

    expect(thrown).toBe(cause);
    expect(thrown).not.toBeInstanceOf(DatabaseUnavailableError);
  });

  it("says a configuration fault every time, because nothing will fix it by waiting", async () => {
    const { connectDB } = await freshModule();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    connect.mockRejectedValue(misconfigured());

    for (let i = 0; i < 3; i++) await connectDB().catch(() => {});

    expect(error).toHaveBeenCalledTimes(3);
    expect(String(error.mock.calls[0][0])).toContain("refused the connection as configured");
  });

  it("still retries after one, rather than serving it forever", async () => {
    const { connectDB } = await freshModule();
    vi.spyOn(console, "error").mockImplementation(() => {});
    connect.mockRejectedValueOnce(misconfigured()).mockResolvedValue({ ok: true });

    await expect(connectDB()).rejects.toThrow();
    await expect(connectDB()).resolves.toEqual({ ok: true });
  });

  // Latched, an operator who started reading the log after the first request saw an endless stream
  // of 503s with no cause anywhere
  it("repeats the outage line once the throttle window has passed", async () => {
    vi.useFakeTimers();
    const { connectDB } = await freshModule();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    connect.mockRejectedValue(refused());

    await connectDB().catch(() => {});
    await connectDB().catch(() => {});
    expect(error).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(61_000);
    await connectDB().catch(() => {});

    expect(error).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});

describe("isDatabaseUnreachable", () => {
  it("recognises the failure a database that died mid-connection produces", async () => {
    const { isDatabaseUnreachable } = await freshModule();

    // The common shape, and the one connectDB never sees: mongoose reports readyState 2 while it
    // reconnects, so the cached connection is handed back and the *query* is what fails
    expect(isDatabaseUnreachable(bufferingTimedOut())).toBe(true);
  });

  it("recognises the driver's network and selection errors", async () => {
    const { isDatabaseUnreachable } = await freshModule();

    for (const name of [
      "MongooseServerSelectionError",
      "MongoServerSelectionError",
      "MongoNetworkError",
      "MongoNetworkTimeoutError",
      "MongoNotConnectedError",
      "MongoTopologyClosedError",
      "MongoClientClosedError",
    ]) {
      expect(isDatabaseUnreachable(named(name, "boom"))).toBe(true);
    }
  });

  it("recognises its own wrapper", async () => {
    const { isDatabaseUnreachable, DatabaseUnavailableError } = await freshModule();

    expect(isDatabaseUnreachable(new DatabaseUnavailableError(refused()))).toBe(true);
  });

  it("does not answer for a misconfiguration, a bug, or a non-error", async () => {
    const { isDatabaseUnreachable } = await freshModule();

    expect(isDatabaseUnreachable(misconfigured())).toBe(false);
    expect(isDatabaseUnreachable(named("MongoServerError", "Authentication failed."))).toBe(false);
    expect(isDatabaseUnreachable(new TypeError("cannot read properties of undefined"))).toBe(false);
    expect(isDatabaseUnreachable(named("MongooseError", "Cast to ObjectId failed"))).toBe(false);
    expect(isDatabaseUnreachable("a string")).toBe(false);
    expect(isDatabaseUnreachable(undefined)).toBe(false);
  });
});

describe("connectDB — the state the tests could not see", () => {
  beforeEach(() => {
    process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/test";
    connect.mockReset();
    close.mockReset();
    close.mockResolvedValue(undefined);
    connection.client = { close, s: idle() };
    connection.readyState = 1;
    delete (globalThis as { mongooseCache?: unknown }).mongooseCache;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Never once executed by a test before: readyState was pinned to 1 in every setup, so the branch
  // that throws away a cached connection was dead code as far as the suite was concerned
  it("drops a cached connection the driver has given up on, and connects again", async () => {
    const { connectDB } = await freshModule();
    connect.mockResolvedValue({ ok: true });

    await connectDB();
    expect(connect).toHaveBeenCalledTimes(1);

    connection.readyState = 0;
    await connectDB();

    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("bounds the wait instead of taking the driver's 30 s default", async () => {
    const { connectDB } = await freshModule();
    connect.mockResolvedValue({ ok: true });

    await connectDB();

    expect(connect).toHaveBeenCalledWith(
      "mongodb://127.0.0.1:27017/test",
      expect.objectContaining({ serverSelectionTimeoutMS: 5_000 })
    );
  });

  it.each([
    ["boardplanner", "boardplanner"],
    ["", undefined],
    [undefined, undefined],
  ])("opens the database MONGODB_DB names, and leaves it to the URI for %j", async (set, opened) => {
    vi.stubEnv("MONGODB_DB", set);
    const { connectDB } = await freshModule();
    connect.mockResolvedValue({ ok: true });

    await connectDB();
    vi.unstubAllEnvs();

    expect(connect.mock.calls[0][1].dbName).toBe(opened);
  });

  // BP-366: a request already dispatched on a socket that looks live but never answers had no
  // bound at all before this — measured at 36.5 s against a suspended (not killed) proxy.
  it("bounds an already-dispatched operation too, not only the initial connect", async () => {
    const { connectDB } = await freshModule();
    connect.mockResolvedValue({ ok: true });

    await connectDB();

    expect(connect).toHaveBeenCalledWith(
      "mongodb://127.0.0.1:27017/test",
      expect.objectContaining({ socketTimeoutMS: 15_000 })
    );
  });

  // Without the cooldown each request in a burst pays the connect timeout in full — the price of no
  // longer serving a cached rejection, which is worth paying once and not eight times
  it("answers a burst from one attempt rather than attempting per request", async () => {
    vi.useFakeTimers();
    const { connectDB } = await freshModule();
    vi.spyOn(console, "error").mockImplementation(() => {});
    connect.mockRejectedValue(refused());

    await connectDB().catch(() => {});
    await Promise.all([connectDB().catch(() => {}), connectDB().catch(() => {})]);

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("tries again once the cooldown has passed", async () => {
    vi.useFakeTimers();
    const { connectDB } = await freshModule();
    vi.spyOn(console, "error").mockImplementation(() => {});
    connect.mockRejectedValue(refused());

    await connectDB().catch(() => {});
    vi.advanceTimersByTime(1_500);
    await connectDB().catch(() => {});

    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("still reports the cooldown refusal as an outage, not as a bad credential", async () => {
    vi.useFakeTimers();
    const { connectDB, DatabaseUnavailableError, isDatabaseUnreachable } = await freshModule();
    vi.spyOn(console, "error").mockImplementation(() => {});
    connect.mockRejectedValue(refused());

    await connectDB().catch(() => {});
    const thrown = await connectDB().catch((e) => e);

    expect(thrown).toBeInstanceOf(DatabaseUnavailableError);
    expect(isDatabaseUnreachable(thrown)).toBe(true);
  });

  // The flag used to be module-local while the cache it describes was on global, so one outage was
  // announced twice and the next went unlogged from the instance that saw it
  it("keeps its outage bookkeeping with the connection, across module instances", async () => {
    const first = await freshModule();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    connect.mockRejectedValue(refused());

    await first.connectDB().catch(() => {});
    expect(error).toHaveBeenCalledTimes(1);

    // A second instance of the module — instrumentation's graph is not a route's, and a dev reload
    // makes a third — sharing the one cache on global
    const second = await freshModule();
    await second.connectDB().catch(() => {});
    expect(error).toHaveBeenCalledTimes(1);

    connect.mockReset();
    connect.mockResolvedValue({ ok: true });
    connection.readyState = 1;
    vi.useFakeTimers();
    vi.advanceTimersByTime(1_500);
    await second.connectDB();

    expect(log.mock.calls.filter((c) => String(c[0]).includes("reachable again"))).toHaveLength(1);
  });
});

// The client a reconnect leaves behind. `mongoose.connect` assigns its MongoClient to the
// connection before awaiting `connect()`, and the next call overwrites that reference — so an
// outage used to strand the old client with its topology monitor still polling.
describe("connectDB — the client a reconnect abandons", () => {
  beforeEach(() => {
    process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/test";
    connect.mockReset();
    close.mockReset();
    close.mockResolvedValue(undefined);
    connection.client = { close, s: idle() };
    connection.readyState = 1;
    delete (globalThis as { mongooseCache?: unknown }).mongooseCache;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("closes the one it gave up on, once the replacement has been opened", async () => {
    // Each connect brings a client of its own, so the assertion is about *which* client was closed
    // and not merely that something was
    const clients: { close: ReturnType<typeof vi.fn> }[] = [];
    const order: string[] = [];
    connect.mockImplementation(async () => {
      const client = {
        close: vi.fn(async () => void order.push(`close #${clients.indexOf(client)}`)),
        s: idle(),
      };
      clients.push(client);
      connection.client = client;
      order.push(`connect #${clients.indexOf(client)}`);
      return { ok: true };
    });
    const { connectDB } = await freshModule();

    await connectDB();
    connection.readyState = 0;
    await connectDB();

    // Closing before the reconnect would end the requests still holding that client, while nothing
    // else is connected yet: readyState 0 is the driver marking the server unknown, and the client
    // goes on answering for seconds after it
    expect(order).toEqual(["connect #0", "connect #1", "close #0"]);
    expect(clients[1].close).not.toHaveBeenCalled();
  });

  // `openUri` returns the existing connection untouched when the monitor has meanwhile marked the
  // server usable again. Closing then would close the live client — the one every later request
  // depends on — over a reconnect that never happened.
  it("does not close the client the reconnect handed back", async () => {
    const { connectDB } = await freshModule();
    connect.mockImplementation(async () => {
      connection.readyState = 1;
      return { ok: true };
    });

    await connectDB();
    connection.readyState = 0;
    await connectDB();

    expect(close).not.toHaveBeenCalled();
  });

  it("closes it even when the replacement could not be opened", async () => {
    vi.useFakeTimers();
    const abandoned = { close, s: idle() };
    connection.client = abandoned;
    const { connectDB } = await freshModule();
    vi.spyOn(console, "error").mockImplementation(() => {});
    connect
      .mockResolvedValueOnce({ ok: true })
      .mockImplementation(async () => {
        connection.client = { close: vi.fn(), s: idle() };
        throw refused();
      });

    await connectDB();
    connection.readyState = 0;
    await connectDB().catch(() => {});

    expect(close).toHaveBeenCalledTimes(1);
  });

  // The control: a healthy connection is handed back, and closing the client under it would end
  // every request the process had left
  it("closes nothing while the connection is the one in use", async () => {
    const { connectDB } = await freshModule();
    connect.mockResolvedValue({ ok: true });

    await connectDB();
    await connectDB();
    await connectDB();

    expect(close).not.toHaveBeenCalled();
  });

  // A connect that never succeeded leaves a topology the driver has already closed — measured
  // against a real mongod, five failed connects left five closed topologies and no socket. Closing
  // there would release nothing and would race the cooldown-free configuration branch.
  it("closes nothing when a connect fails with no connection to replace", async () => {
    const { connectDB } = await freshModule();
    vi.spyOn(console, "error").mockImplementation(() => {});
    connect.mockRejectedValue(refused());

    await connectDB().catch(() => {});

    expect(close).not.toHaveBeenCalled();
  });

  // The close runs detached from the promise the caller awaits, so a close that throws must be
  // swallowed there: nobody is left to handle it, and an unhandled rejection can end the process
  it("reconnects even when the close fails, and leaves that failure unhandled nowhere", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const failingClose = vi.fn(async () => {
      throw new Error("topology already closed");
    });
    connect.mockImplementation(async () => {
      connection.client = { close: failingClose, s: idle() };
      return { ok: true };
    });
    const { connectDB } = await freshModule();

    try {
      await connectDB();
      connection.readyState = 0;

      await expect(connectDB()).resolves.toEqual({ ok: true });
      expect(connect).toHaveBeenCalledTimes(2);
      expect(failingClose).toHaveBeenCalledTimes(1);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("reports a reconnect that fails as an outage, not as a connection", async () => {
    vi.useFakeTimers();
    const { connectDB, DatabaseUnavailableError } = await freshModule();
    vi.spyOn(console, "error").mockImplementation(() => {});
    connect.mockResolvedValueOnce({ ok: true }).mockRejectedValue(refused());

    await connectDB();
    connection.readyState = 0;
    const thrown = await connectDB().catch((e) => e);

    expect(thrown).toBeInstanceOf(DatabaseUnavailableError);
    expect(
      (globalThis as { mongooseCache?: { promise: unknown } }).mongooseCache?.promise
    ).toBeNull();
    // And the next request tries again rather than being served the rejection
    vi.advanceTimersByTime(1_500);
    connect.mockResolvedValue({ ok: true });
    await expect(connectDB()).resolves.toEqual({ ok: true });
  });

  it("shares one reconnect between concurrent callers, and closes the old client once", async () => {
    const order: string[] = [];
    connect.mockImplementation(async () => {
      order.push("connect");
      connection.client = { close, s: idle() };
      return { ok: true };
    });
    close.mockImplementation(async () => void order.push("close"));
    const { connectDB } = await freshModule();

    await connectDB();
    connection.readyState = 0;

    const first = connectDB();
    const second = connectDB();

    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });
    // One reconnect between them: the second caller waits on the promise the first one put in the
    // cache, rather than opening a client of its own. The old client is idle, so it closes at once.
    expect(order).toEqual(["connect", "connect", "close"]);
  });
});

// BP-366: readyState synthesises disconnected from stale-heartbeat arithmetic alone, which a
// blocked event loop triggers as easily as a dead server — measured, a query still succeeded on a
// connection whose readyState had read 0 for a full minute. Every fixture elsewhere in this file
// gives its fake client no `db()`, so the ping always fails there and every one of those tests
// still exercises the "confirmed dead" path unchanged; these are the ones that pin the ping itself.
describe("connectDB — a readyState that lied", () => {
  const ping = vi.fn();

  beforeEach(() => {
    process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/test";
    connect.mockReset();
    close.mockReset();
    close.mockResolvedValue(undefined);
    ping.mockReset();
    connection.client = { close, db: () => ({ command: ping }), s: idle() };
    connection.readyState = 1;
    delete (globalThis as { mongooseCache?: unknown }).mongooseCache;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps the live connection when a ping answers despite readyState reading 0", async () => {
    const { connectDB } = await freshModule();
    connect.mockResolvedValue({ ok: true });
    ping.mockResolvedValue({ ok: 1 });

    await connectDB();
    connection.readyState = 0;
    const result = await connectDB();

    expect(result).toEqual({ ok: true });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it("still reconnects when the ping fails too", async () => {
    connect.mockImplementationOnce(async () => ({ ok: true })).mockImplementationOnce(async () => {
      connection.client = { close: vi.fn(), db: () => ({ command: ping }), s: idle() };
      return { ok: true };
    });
    ping.mockRejectedValue(named("MongoNetworkError", "no route to host"));
    const { connectDB } = await freshModule();

    await connectDB();
    connection.readyState = 0;
    await connectDB();

    expect(connect).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("gives up on a ping that never answers, rather than waiting on it forever", async () => {
    vi.useFakeTimers();
    const { connectDB } = await freshModule();
    connect.mockResolvedValue({ ok: true });
    ping.mockImplementation(() => new Promise(() => {})); // never settles

    await connectDB();
    connection.readyState = 0;
    const pending = connectDB();
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(pending).resolves.toEqual({ ok: true });
    expect(connect).toHaveBeenCalledTimes(2);
  });

  // The test above proves a bound exists and is at most 2s; this pins it to that value
  // specifically, so a regression that shrank it — flapping the connection on ordinary
  // event-loop jitter rather than only a truly dead ping — would not slip through unnoticed
  // (review: mutation-tested this way, the looser test alone did not catch that).
  it("waits the full 2 s for the ping before giving up, not less", async () => {
    vi.useFakeTimers();
    const { connectDB } = await freshModule();
    connect.mockResolvedValue({ ok: true });
    ping.mockImplementation(() => new Promise(() => {})); // never settles

    await connectDB();
    connection.readyState = 0;
    const pending = connectDB();

    await vi.advanceTimersByTimeAsync(1_999);
    expect(connect).toHaveBeenCalledTimes(1); // still waiting on the ping

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(connect).toHaveBeenCalledTimes(2);
  });

  // Async, unlike the promise-claim it mirrors: without a shared slot, two callers racing a burst
  // would each see readyState still 0 and each start their own ping and their own reconnect.
  it("shares one ping across a concurrent burst instead of starting one per caller", async () => {
    const { connectDB } = await freshModule();
    connect.mockResolvedValue({ ok: true });
    ping.mockResolvedValue({ ok: 1 });

    await connectDB();
    connection.readyState = 0;
    await Promise.all([connectDB(), connectDB(), connectDB()]);

    expect(ping).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
  });
});

// BP-789: a reset is decided on a ping that lost a race, and a starved event loop loses it against a
// client that is still answering. Closing that client at once ended the requests still running on
// it — MongoExpiredSessionError, MongoPoolClosedError, MongoClientClosedError — so the close now
// waits for them.
describe("connectDB — work still running on the client it abandons", () => {
  let abandoned: Required<Pick<FakeClient, "close" | "s">>;

  beforeEach(() => {
    vi.useFakeTimers();
    process.env.MONGODB_URI = "mongodb://127.0.0.1:27017/test";
    connect.mockReset();
    close.mockReset();
    close.mockResolvedValue(undefined);
    abandoned = { close, s: idle() };
    connection.client = abandoned;
    connection.readyState = 1;
    delete (globalThis as { mongooseCache?: unknown }).mongooseCache;
    connect
      .mockResolvedValueOnce({ ok: true })
      .mockImplementation(async () => {
        connection.client = { close: vi.fn(), s: idle() };
        return { ok: true };
      });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("waits for an operation still holding a session before closing", async () => {
    const { connectDB } = await freshModule();
    await connectDB();
    const operation = {};
    abandoned.s.activeSessions.add(operation);

    connection.readyState = 0;
    await expect(connectDB()).resolves.toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(close).not.toHaveBeenCalled();

    abandoned.s.activeSessions.delete(operation);
    await vi.advanceTimersByTimeAsync(250);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("waits for a cursor that has not been read to the end", async () => {
    const { connectDB } = await freshModule();
    await connectDB();
    const cursor = {};
    abandoned.s.activeCursors.add(cursor);

    connection.readyState = 0;
    await connectDB();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(close).not.toHaveBeenCalled();

    abandoned.s.activeCursors.delete(cursor);
    await vi.advanceTimersByTimeAsync(250);
    expect(close).toHaveBeenCalledTimes(1);
  });

  // The leak BP-520 fixed must not come back through a session nobody ends
  it("closes it anyway once the grace period is over", async () => {
    const { connectDB } = await freshModule();
    await connectDB();
    abandoned.s.activeSessions.add({});

    connection.readyState = 0;
    await connectDB();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("treats a driver whose bookkeeping it cannot read as busy, not as idle", async () => {
    const { connectDB } = await freshModule();
    await connectDB();
    connection.client = { close };

    connection.readyState = 0;
    await connectDB();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  // A driver that kept the fields but changed their shape must not read as idle: `.size` of
  // anything else is undefined, which compares as "nothing in flight"
  for (const [shape, state] of [
    ["cursors that are not a Set", { activeSessions: new Set(), activeCursors: [{}] }],
    ["sessions that are not a Set", { activeSessions: [{}], activeCursors: new Set() }],
    ["no cursors at all", { activeSessions: new Set() }],
  ] as const) {
    it(`treats ${shape} as busy`, async () => {
      const { connectDB } = await freshModule();
      await connectDB();
      connection.client = { close, s: state } as unknown as FakeClient;

      connection.readyState = 0;
      await connectDB();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(close).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledTimes(1);
    });
  }

  it("closes an idle one straight away", async () => {
    const { connectDB } = await freshModule();
    await connectDB();

    connection.readyState = 0;
    await connectDB();

    expect(close).toHaveBeenCalledTimes(1);
  });
});
