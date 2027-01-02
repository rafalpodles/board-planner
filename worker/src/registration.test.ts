import { describe, it, expect, vi } from "vitest";
import { CommandHandlers } from "./commands.js";
import { HeartbeatDeps, Store, loadIdentity, startHeartbeat } from "./registration.js";

type Stored = { workerId: string; credential: string; heartbeatMs: number };

function handlerStub(): CommandHandlers {
  return { pause: vi.fn(), resume: vi.fn(), stop: vi.fn() };
}

function depsWith(
  opts: {
    status?: number;
    throws?: Error;
    stored?: Stored | null;
    registerResponse?: Partial<Stored>;
    body?: Record<string, unknown>;
    handlers?: CommandHandlers;
    enrolmentToken?: string;
    registerStatus?: number;
    registerError?: unknown;
    forgetEnrolmentToken?: () => void;
    enrolmentTokenFile?: string;
    enrolmentTokenError?: string;
  } = {}
): HeartbeatDeps {
  const initialStored = opts.stored === undefined ? { workerId: "6a7c686f70ed274cf658b1b3", credential: "cpw_existing", heartbeatMs: 60_000 } : opts.stored;

  let text = initialStored ? JSON.stringify(initialStored) : "";
  const write = vi.fn((value: string) => {
    text = value;
  });
  const store: Store = { read: () => text, write };

  const fetchImpl = vi.fn(async (url: string) => {
    if (opts.throws) throw opts.throws;
    if (String(url).endsWith("/api/workers/register")) {
      if (opts.registerStatus && opts.registerStatus >= 400) {
        return {
          ok: false,
          status: opts.registerStatus,
          json: async () => (opts.registerError === undefined ? {} : { error: opts.registerError }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ workerId: "6a7c686f70ed274cf658b1b3", credential: "cpw_new", heartbeatMs: 60_000, ...opts.registerResponse }),
      };
    }
    const status = opts.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => opts.body ?? {} };
  });

  return {
    apiBaseUrl: "https://app.example.com",
    enrolmentToken: opts.enrolmentToken === undefined ? "cpe_one_time" : opts.enrolmentToken,
    forgetEnrolmentToken: opts.forgetEnrolmentToken,
    enrolmentTokenFile: opts.enrolmentTokenFile,
    enrolmentTokenError: opts.enrolmentTokenError,
    registration: { name: "worker-1", host: "host-1", platform: "darwin", version: "1.0.0" },
    store,
    handlers: opts.handlers ?? handlerStub(),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    log: vi.fn(),
  };
}

function calls(deps: HeartbeatDeps) {
  return (deps.fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;
}

describe("loadIdentity", () => {
  it("returns null when the store is empty", () => {
    expect(loadIdentity({ read: () => "" })).toBeNull();
  });

  it("returns null for malformed JSON", () => {
    expect(loadIdentity({ read: () => "{not json" })).toBeNull();
  });

  it("returns null when a required field is missing", () => {
    expect(loadIdentity({ read: () => JSON.stringify({ workerId: "6a7c686f70ed274cf658b1b3" }) })).toBeNull();
  });

  it("returns the identity when both fields are present, ignoring extra fields", () => {
    const text = JSON.stringify({ workerId: "6a7c686f70ed274cf658b1b3", credential: "cpw_x", heartbeatMs: 60_000 });
    expect(loadIdentity({ read: () => text })).toEqual({ workerId: "6a7c686f70ed274cf658b1b3", credential: "cpw_x" });
  });

  // The identity file lives under the state directory, which the agent reaches through its own
  // HOME. A still-valid credential paired with a rewritten workerId is the reachable half of it.
  it("returns null when the stored workerId is not the ObjectId the server mints", () => {
    const text = JSON.stringify({ workerId: "../../evil", credential: "cpw_x", heartbeatMs: 60_000 });
    expect(loadIdentity({ read: () => text })).toBeNull();
  });
});

// BP-1278
describe("runs somebody stopped, on the heartbeat's answer", () => {
  const stop = { runId: "run-1", projectId: "69a52e3b399b27d3cbb2c5b7", taskId: "6a7c686f70ed274cf658b1b3", by: "Ann" };

  it("hands on what the board names, beside the standing command", async () => {
    const onStops = vi.fn();
    const handlers = handlerStub();
    const deps = { ...depsWith({ body: { command: "pause", stops: [stop, { runId: "../x" }] }, handlers }), onStops };

    await startHeartbeat(deps).tick();

    expect(onStops.mock.calls).toEqual([[[stop]]]);
    expect(handlers.pause).toHaveBeenCalledTimes(1);
  });

  it("says nothing for a board that names none, or is too old to", async () => {
    const onStops = vi.fn();
    await startHeartbeat({ ...depsWith({ body: { command: "", stops: [] } }), onStops }).tick();
    await startHeartbeat({ ...depsWith({ body: { command: "" } }), onStops }).tick();

    expect(onStops).not.toHaveBeenCalled();
  });
});

// BP-1271
describe("the tasks waiting for the owner, on the heartbeat's answer", () => {
  const beat = async (opts: Parameters<typeof depsWith>[0]) => {
    const onWaiting = vi.fn();
    await startHeartbeat({ ...depsWith(opts), onWaiting }).tick();
    return onWaiting.mock.calls.map(([waiting]) => waiting);
  };

  it("hands on the key and the title", async () => {
    expect(await beat({ body: { waiting: [{ key: "BP-7", title: "Store the invoices", text: "Which database?" }] } })).toEqual([[{ key: "BP-7", title: "Store the invoices" }]]);
  });

  it.each([[{ waiting: [] }], [{ command: "" }]])("empties the list for %j: all answered, or a server too old to say", async (body) => {
    expect(await beat({ body })).toEqual([[]]);
  });

  it.each([401, 403])("empties the list when the server refuses this machine with %i", async (status) => {
    expect(await beat({ status })).toEqual([[]]);
  });

  it("leaves the last list standing while the server cannot be reached or fails", async () => {
    expect(await beat({ throws: new Error("fetch failed") })).toEqual([]);
    expect(await beat({ status: 503 })).toEqual([]);
  });
});

// BP-327: the register response's workerId becomes a filesystem path — repos.ts derives the
// worktree root from it — so "a non-empty string" was never a strong enough shape for it.
describe("the workerId a registration hands back", () => {
  it("is refused when it would traverse out of the worktree root", async () => {
    const deps = depsWith({
      stored: null,
      registerResponse: { workerId: "../../../../Users/owner/Library/LaunchAgents" },
    });

    await startHeartbeat(deps).tick();

    expect(loadIdentity(deps.store)).toBeNull();
    expect(calls(deps).some(([url]) => String(url).includes("/heartbeat"))).toBe(false);
  });

  it("is refused when it is an ObjectId of the wrong length", async () => {
    const deps = depsWith({ stored: null, registerResponse: { workerId: "6a7c686f70ed274cf658b1" } });

    await startHeartbeat(deps).tick();

    expect(loadIdentity(deps.store)).toBeNull();
  });

  // The enrolment token is spent by the registration that returned the bad id, so forgetting it
  // here would strand the worker with no way to try again
  it("leaves the enrolment token in place when it refuses", async () => {
    const forgetEnrolmentToken = vi.fn();
    const deps = depsWith({
      stored: null,
      forgetEnrolmentToken,
      registerResponse: { workerId: "../evil" },
    });

    await startHeartbeat(deps).tick();

    expect(forgetEnrolmentToken).not.toHaveBeenCalled();
  });

  it("is accepted when it is one", async () => {
    const deps = depsWith({ stored: null, registerResponse: { workerId: "6a7c686f70ed274cf658b1b3" } });

    await startHeartbeat(deps).tick();

    expect(loadIdentity(deps.store)?.workerId).toBe("6a7c686f70ed274cf658b1b3");
  });
});

describe("startHeartbeat", () => {
  it("reuses a stored identity instead of registering again", async () => {
    const deps = depsWith();

    await startHeartbeat(deps).tick();

    expect(calls(deps).some(([url]) => String(url).endsWith("/api/workers/register"))).toBe(false);
  });

  it("persists the credential at mode 0600 when registering for the first time", async () => {
    const deps = depsWith({ stored: null });

    await startHeartbeat(deps).tick();

    expect(deps.store.write).toHaveBeenCalledWith(expect.any(String), { mode: 0o600 });
  });

  // Registration authenticates with a single-use enrolment token, never the operational token. The
  // agent runs at this uid with Read, so whatever sits on this disk must not be able to lift the
  // worker's own kill switch — and an unscoped admin token could.
  it("registers with the enrolment token, not the operational one", async () => {
    const deps = depsWith({ stored: null });

    await startHeartbeat(deps).tick();

    const [, init] = calls(deps).find(([url]) => String(url).endsWith("/api/workers/register"))!;
    expect(init.headers.Authorization).toBe("Bearer cpe_one_time");
    expect(init.headers["X-CP-Protocol"]).toBe("1");
    expect(init.headers["X-CP-Capabilities"]).toBe("gate-commands,stop-run,plan-step,continue-pull-request,correct-ci,board-rules,skills,multi-repository");
  });

  it("removes the spent enrolment token once the credential is safely on disk", async () => {
    const forget = vi.fn();
    const deps = depsWith({ stored: null, forgetEnrolmentToken: forget });

    await startHeartbeat(deps).tick();

    expect(deps.store.write).toHaveBeenCalled();
    expect(forget).toHaveBeenCalledTimes(1);
  });

  // Order matters: forgetting first would strand the worker with a spent token and no credential
  it("says so once a registration has stored the new identity, and not before", async () => {
    const onRegistered = vi.fn();
    const deps = depsWith({ stored: null });
    deps.onRegistered = () => onRegistered(JSON.parse(vi.mocked(deps.store.write).mock.calls[0][0]).workerId);

    await startHeartbeat(deps).tick();

    expect(onRegistered).toHaveBeenCalledWith("6a7c686f70ed274cf658b1b3");
  });

  it("says nothing of a registration that failed", async () => {
    const onRegistered = vi.fn();
    const deps = depsWith({ stored: null, registerStatus: 401 });
    deps.onRegistered = onRegistered;

    await startHeartbeat(deps).tick();

    expect(onRegistered).not.toHaveBeenCalled();
  });

  // BP-989: a Free organisation's second machine is refused with a sentence saying why, and a bare
  // "402" in the log sent the operator looking for a fault on the machine
  it("logs the server's reason for refusing the registration, and only the status when it gives none", async () => {
    const refused = depsWith({ stored: null, registerStatus: 402, registerError: "The Free plan connects one machine." });
    await startHeartbeat(refused).tick();
    expect(refused.log).toHaveBeenCalledWith("worker registration failed: 402 (The Free plan connects one machine.)");

    const bare = depsWith({ stored: null, registerStatus: 401, registerError: { not: "a sentence" } });
    await startHeartbeat(bare).tick();
    expect(bare.log).toHaveBeenCalledWith("worker registration failed: 401");
  });

  it("keeps the token when registration fails", async () => {
    const forget = vi.fn();
    const deps = depsWith({ stored: null, registerStatus: 401, forgetEnrolmentToken: forget });

    await startHeartbeat(deps).tick();

    expect(forget).not.toHaveBeenCalled();
  });

  // The failure the ordering exists for: if the credential cannot be persisted and the token has
  // already been spent server-side, deleting it too leaves this worker unable to ever register.
  it("keeps the token when the credential cannot be written to disk", async () => {
    const forget = vi.fn();
    const deps = depsWith({ stored: null, forgetEnrolmentToken: forget });
    (deps.store.write as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error("disk full");
    });

    await startHeartbeat(deps).tick();

    expect(forget).not.toHaveBeenCalled();
  });

  it("does not attempt to register at all with no enrolment token", async () => {
    const deps = depsWith({ stored: null, enrolmentToken: "" });

    await startHeartbeat(deps).tick();

    expect(calls(deps).some(([url]) => String(url).endsWith("/api/workers/register"))).toBe(false);
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining("CP_ENROLMENT_TOKEN"));
  });

  it("sends a machine with no token to the page any person can mint one on, and never asks for a deletion the worker does itself", async () => {
    const deps = depsWith({ stored: null, enrolmentToken: "" });

    await startHeartbeat(deps).tick();

    const message = String(vi.mocked(deps.log!).mock.calls[0][0]);
    expect(message).toContain("Settings -> Machines -> Connect a machine");
    expect(message).toContain("restart the worker");
    expect(message).toContain("the worker deletes the file itself");
    expect(message).not.toContain("Settings -> Workers");
    expect(message).not.toContain("delete it afterwards");
  });

  it("names the configured token file when it is missing, rather than asking for it to be set", async () => {
    const deps = depsWith({
      stored: null,
      enrolmentToken: "",
      enrolmentTokenFile: "/Users/op/.boardplanner/token",
    });

    await startHeartbeat(deps).tick();

    const message = String(vi.mocked(deps.log!).mock.calls[0][0]);
    expect(message).toContain("CP_ENROLMENT_TOKEN_FILE (/Users/op/.boardplanner/token) is missing");
    expect(message).not.toContain("and set CP_ENROLMENT_TOKEN_FILE");
    expect(message).toContain("Settings -> Machines -> Connect a machine");
    expect(message).toContain("then restart the worker");
    expect(message).not.toContain("Settings -> Workers");
  });

  it("with no identity, reports why the token file could not be used and does not register", async () => {
    const deps = depsWith({
      stored: null,
      enrolmentToken: "",
      enrolmentTokenFile: "/Users/op/.boardplanner/token",
      enrolmentTokenError:
        "CP_ENROLMENT_TOKEN_FILE: /Users/op/.boardplanner/token is readable by group or others (mode 644); run chmod 600 on it",
    });

    await startHeartbeat(deps).tick();

    expect(calls(deps).some(([url]) => String(url).endsWith("/api/workers/register"))).toBe(false);
    const message = String(vi.mocked(deps.log!).mock.calls[0][0]);
    expect(message).toContain("readable by group or others");
    expect(message).toContain("chmod 600");
  });

  it("with an identity, never mentions an unusable token file and heartbeats as usual", async () => {
    const deps = depsWith({
      enrolmentToken: "",
      enrolmentTokenFile: "/Users/op/.boardplanner/token",
      enrolmentTokenError: "CP_ENROLMENT_TOKEN_FILE: readable by group or others; run chmod 600 on it",
    });

    await startHeartbeat(deps).tick();

    expect(calls(deps)[0][1].headers.Authorization).toBe("Bearer cpw_existing");
    expect(deps.log).not.toHaveBeenCalledWith(expect.stringContaining("chmod 600"));
  });

  // An enrolled worker must keep booting after the operator deletes the token, which is the whole
  // point of removing it
  it("still heartbeats on a stored identity with no enrolment token present", async () => {
    const deps = depsWith({ enrolmentToken: "" });

    await startHeartbeat(deps).tick();

    const [, init] = calls(deps)[0];
    expect(init.headers.Authorization).toBe("Bearer cpw_existing");
  });

  it("sends the worker credential, X-Worker-Id and X-CP-Protocol on the heartbeat", async () => {
    const deps = depsWith();

    await startHeartbeat(deps).tick();

    const [, init] = calls(deps)[0];
    expect(init.headers.Authorization).toBe("Bearer cpw_existing");
    expect(init.headers["X-Worker-Id"]).toBe("6a7c686f70ed274cf658b1b3");
    expect(init.headers["X-CP-Protocol"]).toBe("1");
    expect(init.headers["X-CP-Capabilities"]).toBe("gate-commands,stop-run,plan-step,continue-pull-request,correct-ci,board-rules,skills,multi-repository");
  });

  it("aborts the run in flight when the heartbeat is refused", async () => {
    const onAbort = vi.fn();
    const heartbeat = startHeartbeat(depsWith({ status: 403 }));
    heartbeat.onAbort(onAbort);

    await heartbeat.tick();

    expect(onAbort).toHaveBeenCalled();
  });

  // A network blip is not a kill switch
  it("does not abort when the heartbeat merely fails to reach the server", async () => {
    const onAbort = vi.fn();
    const heartbeat = startHeartbeat(depsWith({ throws: new Error("ECONNREFUSED") }));
    heartbeat.onAbort(onAbort);

    await heartbeat.tick();

    expect(onAbort).not.toHaveBeenCalled();
  });

  // The other half of the 401-vs-network distinction: a blip must not make the worker treat its
  // own credential as invalid, or it would re-register and mint a duplicate identity
  it("does not clear the stored identity when the heartbeat merely fails to reach the server", async () => {
    const deps = depsWith({ throws: new Error("ECONNREFUSED") });

    await startHeartbeat(deps).tick();

    expect(deps.store.write).not.toHaveBeenCalled();
  });

  function answering(deps: HeartbeatDeps, outcomes: Array<Error | number>): void {
    deps.fetchImpl = vi.fn(async () => {
      const next = outcomes.shift();
      if (next instanceof Error) throw next;
      const status = next ?? 200;
      return { ok: status < 300, status, json: async () => ({}) };
    }) as unknown as typeof fetch;
  }

  it("says an unreachable server once per outage, and again for the next one", async () => {
    const deps = depsWith();
    const down = () => new Error("ECONNREFUSED");
    answering(deps, [down(), down(), down(), 200, down()]);
    const heartbeat = startHeartbeat(deps);

    for (let i = 0; i < 3; i++) await heartbeat.tick();
    expect(deps.log).toHaveBeenCalledTimes(1);
    expect(deps.log).toHaveBeenCalledWith("heartbeat could not reach the server: Error: ECONNREFUSED");

    await heartbeat.tick();
    await heartbeat.tick();
    // The recovery is said too, or the error log's last line goes on saying the server is gone
    expect(vi.mocked(deps.log!).mock.calls.map(([line]) => line)).toEqual([
      "heartbeat could not reach the server: Error: ECONNREFUSED",
      "heartbeat reached the server again",
      "heartbeat could not reach the server: Error: ECONNREFUSED",
    ]);
    heartbeat.stop();
  });

  it("says what failed underneath fetch's own \"fetch failed\"", async () => {
    const deps = depsWith();
    answering(deps, [new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 10.0.0.2:443") })]);
    const heartbeat = startHeartbeat(deps);

    await heartbeat.tick();

    expect(deps.log).toHaveBeenCalledWith(
      "heartbeat could not reach the server: TypeError: fetch failed (Error: connect ECONNREFUSED 10.0.0.2:443)"
    );
    heartbeat.stop();
  });

  it("names the code of a failure whose cause says nothing else, such as a host with two addresses", async () => {
    const deps = depsWith();
    const both = Object.assign(new AggregateError([], ""), { code: "ECONNREFUSED" });
    answering(deps, [new TypeError("fetch failed", { cause: both })]);
    const heartbeat = startHeartbeat(deps);

    await heartbeat.tick();

    expect(deps.log).toHaveBeenCalledWith(
      "heartbeat could not reach the server: TypeError: fetch failed (ECONNREFUSED: AggregateError)"
    );
    heartbeat.stop();
  });

  it("says one outage once even while its cause keeps changing", async () => {
    const deps = depsWith();
    const flapping = (code: string) => new TypeError("fetch failed", { cause: new Error(`getaddrinfo ${code} board.example.com`) });
    answering(deps, [flapping("EAI_AGAIN"), flapping("ENOTFOUND"), flapping("EAI_AGAIN")]);
    const heartbeat = startHeartbeat(deps);

    for (let i = 0; i < 3; i++) await heartbeat.tick();

    expect(deps.log).toHaveBeenCalledTimes(1);
    heartbeat.stop();
  });

  it("says nothing about a recovery when the server was never out of reach", async () => {
    const deps = depsWith();
    answering(deps, [200, 200]);
    const heartbeat = startHeartbeat(deps);

    await heartbeat.tick();
    await heartbeat.tick();

    expect(deps.log).not.toHaveBeenCalled();
    heartbeat.stop();
  });

  it("counts a refused heartbeat as the server answering, so the next outage is said again", async () => {
    const deps = depsWith();
    answering(deps, [new Error("ECONNREFUSED"), 403, new Error("ECONNREFUSED")]);
    const heartbeat = startHeartbeat(deps);

    for (let i = 0; i < 3; i++) await heartbeat.tick();

    expect(vi.mocked(deps.log!).mock.calls.map(([line]) => line)).toEqual([
      "heartbeat could not reach the server: Error: ECONNREFUSED",
      "heartbeat reached the server again",
      "heartbeat could not reach the server: Error: ECONNREFUSED",
    ]);
    heartbeat.stop();
  });

  it("says a different failure even while the first one is still going on", async () => {
    const deps = depsWith();
    answering(deps, [new Error("ECONNREFUSED"), new Error("ENOTFOUND")]);
    const heartbeat = startHeartbeat(deps);

    await heartbeat.tick();
    await heartbeat.tick();

    expect(deps.log).toHaveBeenCalledTimes(2);
    heartbeat.stop();
  });

  it("echoes the command it applied, so the console can stop saying Pausing", async () => {
    const deps = depsWith();
    const heartbeat = startHeartbeat(deps);

    heartbeat.ack("pause");
    await heartbeat.tick();

    const [, init] = calls(deps)[0];
    expect(JSON.parse(init.body).acked).toBe("pause");
  });

  it("sends no acked field before ack() has ever been called", async () => {
    const deps = depsWith();

    await startHeartbeat(deps).tick();

    const [, init] = calls(deps)[0];
    expect(JSON.parse(init.body).acked).toBeUndefined();
  });

  it("dispatches the standing command carried by the heartbeat body", async () => {
    const handlers = handlerStub();
    const deps = depsWith({
      handlers,
      body: { command: "pause", commandIssuedAt: "2026-08-01T12:00:00.000Z" },
    });

    await startHeartbeat(deps).tick();

    expect(handlers.pause).toHaveBeenCalledWith("2026-08-01T12:00:00.000Z");
    expect(handlers.resume).not.toHaveBeenCalled();
    expect(handlers.stop).not.toHaveBeenCalled();
  });

  it("dispatches a command whose issuance the server left out, rather than dropping it", async () => {
    const handlers = handlerStub();

    await startHeartbeat(depsWith({ handlers, body: { command: "stop" } })).tick();

    expect(handlers.stop).toHaveBeenCalledWith(undefined);
  });

  it("dispatches nothing for a command name outside pause/resume/stop", async () => {
    const handlers = handlerStub();

    await startHeartbeat(depsWith({ handlers, body: { command: "reboot" } })).tick();

    expect(handlers.pause).not.toHaveBeenCalled();
    expect(handlers.resume).not.toHaveBeenCalled();
    expect(handlers.stop).not.toHaveBeenCalled();
  });

  // A refusal is already an abort; obeying a stale command from the same response would be a
  // second, unrelated state change on a worker the server has just cut off
  it("dispatches no command on a refused heartbeat", async () => {
    const handlers = handlerStub();
    const heartbeat = startHeartbeat(
      depsWith({ handlers, status: 403, body: { command: "pause" } })
    );

    await heartbeat.tick();

    expect(handlers.pause).not.toHaveBeenCalled();
  });

  it("clears the stored identity on a 401, so the next tick registers again", async () => {
    const deps = depsWith({ status: 401 });

    await startHeartbeat(deps).tick();

    expect(deps.store.write).toHaveBeenCalledWith("", { mode: 0o600 });
  });

  it("does not call the server once stopped", async () => {
    const deps = depsWith();
    const heartbeat = startHeartbeat(deps);
    heartbeat.stop();

    await heartbeat.tick();

    expect(deps.fetchImpl).not.toHaveBeenCalled();
  });

  it("does not throw when registration itself fails over the network", async () => {
    const deps = depsWith({ stored: null, throws: new Error("ECONNREFUSED") });

    await expect(startHeartbeat(deps).tick()).resolves.toBeUndefined();
    expect(deps.store.write).not.toHaveBeenCalled();
  });

  it("tells the server whether the loop is halted and who halted it", async () => {
    const deps = depsWith();
    deps.halt = () => ({ paused: true, by: "machine", command: "pause" });

    await startHeartbeat(deps).tick();

    const [, init] = calls(deps)[0];
    expect(JSON.parse(init.body).halt).toEqual({ paused: true, by: "machine", command: "pause" });
  });

  it("sends no halt at all from a worker that cannot tell, rather than claiming it runs", async () => {
    const deps = depsWith();

    await startHeartbeat(deps).tick();

    const [, init] = calls(deps)[0];
    expect("halt" in JSON.parse(init.body)).toBe(false);
  });

  it("sends an empty binding error when nothing has ever been reported", async () => {
    const deps = depsWith();

    await startHeartbeat(deps).tick();

    const [, init] = calls(deps)[0];
    expect(JSON.parse(init.body).bindingError).toBe("");
  });

  it("sends the reported binding error on the next heartbeat", async () => {
    const deps = depsWith();
    const heartbeat = startHeartbeat(deps);

    heartbeat.reportBindingError("p1: not approved on this machine; add it to repos.json");
    await heartbeat.tick();

    const [, init] = calls(deps)[0];
    expect(JSON.parse(init.body).bindingError).toBe(
      "p1: not approved on this machine; add it to repos.json"
    );
  });

  // BP-1165: the board names the reason on a task whose agent has a build or test gate
  it("sends the projects whose gates the checkout refuses, and an empty list once none are", async () => {
    const deps = depsWith();
    const heartbeat = startHeartbeat(deps);

    await heartbeat.tick();
    heartbeat.reportGatesRefused([{ project: "p1", reason: "no package-lock.json" }]);
    await heartbeat.tick();
    heartbeat.reportGatesRefused([]);
    await heartbeat.tick();

    expect(calls(deps).map(([, init]) => JSON.parse(init.body).gatesRefused)).toEqual([
      [],
      [{ project: "p1", reason: "no package-lock.json" }],
      [],
    ]);
  });

  // The operator fixes repos.json; the server-side field must clear, not stay stuck forever
  it("clears a previously reported binding error once told there is none", async () => {
    const deps = depsWith();
    const heartbeat = startHeartbeat(deps);

    heartbeat.reportBindingError("p1: not approved on this machine");
    heartbeat.reportBindingError("");
    await heartbeat.tick();

    const [, init] = calls(deps)[0];
    expect(JSON.parse(init.body).bindingError).toBe("");
  });
});
