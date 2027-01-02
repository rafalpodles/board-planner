import { describe, it, expect, vi } from "vitest";
import { ApiClient, ClaimRefused, HeldAgent } from "./api.js";
import { createLoop, Loop } from "./loop.js";
import type { RunDisposition } from "./pipeline.js";
import { ClaimedTask } from "./types.js";

const task = { taskId: "t1", taskKey: "CP-158", projectId: "P1" } as ClaimedTask;

function apiStub(claim: ApiClient["claim"]) {
  return {
    claim: vi.fn<ApiClient["claim"]>(claim),
    setStatus: vi.fn<ApiClient["setStatus"]>().mockResolvedValue(undefined),
    comment: vi.fn<ApiClient["comment"]>().mockResolvedValue(undefined),
    release: vi.fn<ApiClient["release"]>().mockResolvedValue(undefined),
    statusIds: vi.fn<ApiClient["statusIds"]>(),
    boardColumns: vi.fn<ApiClient["boardColumns"]>(),
    // The loop itself never posts telemetry — api.ts, outbox.ts and wiring.ts do — but it takes a
    // whole ApiClient, so the stub has to be one. Deliberately without a resolved value: present to
    // satisfy the contract, not to answer for one. If the loop ever does post, awaiting undefined
    // fails loudly here rather than being handed a plausible {applied: true}.
    postEvent: vi.fn<ApiClient["postEvent"]>(),
    postJournal: vi.fn<ApiClient["postJournal"]>(),
    postRun: vi.fn<ApiClient["postRun"]>(),
    createDecision: vi.fn<ApiClient["createDecision"]>(),
    askQuestion: vi.fn<ApiClient["askQuestion"]>(),
    settleDecision: vi.fn<ApiClient["settleDecision"]>(),
    ci: vi.fn<ApiClient["ci"]>(),
    picture: vi.fn<ApiClient["picture"]>(),
  };
}

// Returns the given queue one task per claim, then reports the queue empty forever
function queue(...tasks: ClaimedTask[]): ApiClient["claim"] {
  const pending = [...tasks];
  return async () => pending.shift() ?? null;
}

function loopOver(
  api: ReturnType<typeof apiStub>,
  overrides: {
    assignments?: string[];
    execute?: (task: ClaimedTask) => Promise<RunDisposition>;
    sleep?: (ms: number) => Promise<void>;
    claimBlocked?: () => string;
    drain?: () => Promise<void>;
    heldAgents?: (projectId: string) => HeldAgent[];
  } = {}
): {
  loop: Loop;
  execute: ReturnType<typeof vi.fn>;
  sleep: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
} {
  const execute = vi.fn(overrides.execute ?? (async () => undefined));
  // Stopping on the first idle sleep is what ends every test below
  const sleep = vi.fn(overrides.sleep ?? (async () => loop.stop()));
  const log = vi.fn();
  const loop = createLoop({
    pollIntervalMs: () => 30_000,
    assignments: () => overrides.assignments ?? ["P1"],
    api,
    execute,
    sleep,
    claimBlocked: overrides.claimBlocked,
    drain: overrides.drain,
    heldAgents: overrides.heldAgents,
    log,
  });
  return { loop, execute, sleep, log };
}

/**
 * BP-512. A board with no column to claim into used to answer a claim with 204, exactly like an
 * empty queue, so a machine on such a board looked idle. The server now refuses with the reason,
 * api.claim turns that into a ClaimRefused, and the loop has three things to get right about it:
 * say it once rather than every poll, keep it where the menubar can read it, and let go of it the
 * moment the board claims again.
 */
describe("a board that refuses the claim outright", () => {
  const REASON = "This board has no column meaning In progress, so nothing moves.";

  it("logs the reason once, not on every pass", async () => {
    let passes = 0;
    const api = apiStub(async () => {
      throw new ClaimRefused(REASON);
    });
    const { loop, log } = loopOver(api, {
      sleep: async () => {
        if (++passes >= 3) loop.stop();
      },
    });

    await loop.start();

    expect(api.claim).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(`not claiming for project P1: ${REASON}`);
    // The control on the wording: it is the board's refusal, not a failed cycle of this worker
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("worker cycle failed"));
  });

  it("keeps the reason where the menubar can read it", async () => {
    const api = apiStub(async () => {
      throw new ClaimRefused(REASON);
    });
    const { loop } = loopOver(api);

    expect(loop.unclaimable("P1")).toBe("");
    await loop.start();

    expect(loop.unclaimable("P1")).toBe(REASON);
    expect(loop.unclaimable("P2")).toBe("");
  });

  it("says a changed reason again, and lets go of it once the board claims", async () => {
    let claims = 0;
    const api = apiStub(async () => {
      claims += 1;
      if (claims === 1) throw new ClaimRefused("first reason");
      if (claims === 2) throw new ClaimRefused("second reason");
      return null;
    });
    const { loop, log } = loopOver(api, {
      sleep: async () => {
        if (claims >= 3) loop.stop();
      },
    });

    await loop.start();

    expect(log.mock.calls.map(([line]) => line)).toEqual([
      "not claiming for project P1: first reason",
      "not claiming for project P1: second reason",
      "project P1 can be claimed from again",
    ]);
    expect(loop.unclaimable("P1")).toBe("");
  });

  // Same shape as a faulting project, one level down: a board that refuses must not cost a sibling
  // project its turn in the pass
  it("still claims from a sibling project in the same pass", async () => {
    // One task, then P2's queue is empty too — an endless queue never reaches the sleep that ends
    // the test, so the loop would run until it ran out of memory
    let handed = false;
    const api = apiStub(async (projectId: string) => {
      if (projectId === "P1") throw new ClaimRefused(REASON);
      if (handed) return null;
      handed = true;
      return { ...task, projectId };
    });
    const { loop, execute } = loopOver(api, { assignments: ["P1", "P2"] });

    await loop.start();

    expect(execute.mock.calls.map(([t]) => t.projectId)).toEqual(["P2"]);
    expect(loop.unclaimable("P1")).toBe(REASON);
  });
});

describe("createLoop", () => {
  it("runs a claimed task", async () => {
    const api = apiStub(queue(task));
    const { loop, execute } = loopOver(api);

    await loop.start();

    expect(execute).toHaveBeenCalledWith(task);
  });

  it("claims against the assignment's project id, not a leftover from configuration", async () => {
    const api = apiStub(queue(task));
    const { loop } = loopOver(api, { assignments: ["P1"] });

    await loop.start();

    expect(api.claim.mock.calls[0][0]).toBe("P1");
  });

  it("takes the next task without sleeping while the queue has work", async () => {
    const second = { ...task, taskId: "t2", taskKey: "CP-159" };
    const api = apiStub(queue(task, second));
    const { loop, execute, sleep } = loopOver(api);

    await loop.start();

    expect(execute.mock.calls.map(([t]) => t.taskKey)).toEqual(["CP-158", "CP-159"]);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  // An unreachable remote fails every task identically. Claiming onward would march the whole
  // approved queue through a failure none of those tasks caused — and since a released attempt is
  // refunded but a charged one is never reset, the charged version parks them in front of a human
  // permanently. So the pass ends and the worker waits.
  it("stops claiming for the rest of the pass when a run reports a machine fault", async () => {
    const second = { ...task, taskId: "t2", taskKey: "CP-159" };
    const api = apiStub(queue(task, second));
    const { loop, execute, sleep } = loopOver(api, {
      execute: async () => "machine-fault" as const,
    });

    await loop.start();

    expect(execute.mock.calls.map(([t]) => t.taskKey)).toEqual(["CP-158"]);
    expect(sleep).toHaveBeenCalledWith(30_000, expect.any(AbortSignal));
  });

  it("does not claim a sibling project after a machine fault either", async () => {
    const api = apiStub(queue(task, { ...task, taskId: "t2", taskKey: "CP-159" }));
    const { loop, execute } = loopOver(api, {
      assignments: ["P1", "P2"],
      execute: async () => "machine-fault" as const,
    });

    await loop.start();

    expect(execute).toHaveBeenCalledTimes(1);
    expect(api.claim).toHaveBeenCalledTimes(1);
  });

  // A fault outranks work that already succeeded in the same pass: the fault is what the next
  // claim would hit, so it decides whether the pass continues.
  //
  // Both projects have endless work on purpose. With a draining queue this test could not fail:
  // a loop that took the earlier success as licence to carry on would sleep on the next pass
  // anyway, once there was nothing left to claim, and the assertion would still be met. The
  // executed list is what pins it — a loop that does not stop on the fault runs straight into the
  // stop() below and shows more than the one pass's worth of work.
  it("sleeps after a machine fault even when an earlier task in the pass succeeded", async () => {
    const api = apiStub(async (projectId: string) => ({ ...task, taskId: projectId, projectId }));
    const executed: string[] = [];
    const { loop, sleep } = loopOver(api, {
      assignments: ["P1", "P2"],
      execute: async (claimed) => {
        executed.push(claimed.projectId);
        if (executed.length >= 8) loop.stop();
        return claimed.projectId === "P2" ? ("machine-fault" as const) : undefined;
      },
    });

    await loop.start();

    expect(executed).toEqual(["P1", "P2"]);
    expect(sleep).toHaveBeenCalledWith(30_000, expect.any(AbortSignal));
  });

  // The starvation the per-assignment try/catch above exists to prevent, one level up: assignments()
  // is stable in order, and a project whose base cannot be resolved faults on every single pass. If
  // that project keeps the head of the list, the pass ends on it every time and nothing behind it is
  // ever claimed for again — not for one pass, but for as long as the misconfiguration lasts.
  it("keeps serving a sibling project across passes while one project faults on every pass", async () => {
    const api = apiStub(async (projectId: string) => ({ ...task, taskId: projectId, projectId }));
    const served: string[] = [];
    let passes = 0;
    const { loop } = loopOver(api, {
      assignments: ["P1", "P2"],
      execute: async (claimed) => {
        if (claimed.projectId === "P1") return "machine-fault" as const;
        served.push(claimed.projectId);
        // The sleep below is the only other way out, and a loop that stopped sleeping altogether
        // would never reach it — this makes that show up as a failed expectation, not a hang.
        if (served.length > 4) loop.stop();
        return undefined;
      },
      sleep: async () => {
        if (++passes >= 3) loop.stop();
      },
    });

    await loop.start();

    expect(served).toEqual(["P2", "P2"]);
  });

  it("sleeps for the configured interval when the queue is empty", async () => {
    const api = apiStub(queue());
    const { loop, sleep } = loopOver(api);

    await loop.start();

    expect(sleep).toHaveBeenCalledWith(30_000, expect.any(AbortSignal));
  });

  it("keeps polling after a claim throws", async () => {
    let claims = 0;
    const api = apiStub(async () => {
      claims += 1;
      if (claims === 1) throw new Error("network down");
      return null;
    });
    const { loop } = loopOver(api, {
      sleep: async () => {
        if (claims >= 2) loop.stop();
      },
    });

    await loop.start();

    expect(claims).toBeGreaterThanOrEqual(2);
  });

  it("keeps polling after a task run throws, rather than dying on one bad task", async () => {
    const api = apiStub(queue(task));
    const { loop, execute, sleep } = loopOver(api, {
      execute: async () => {
        throw new Error("pipeline exploded");
      },
    });

    await expect(loop.start()).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalled();
    expect(sleep).toHaveBeenCalled();
  });

  it("gives every cycle its own run id, so a retry cannot look like the first attempt", async () => {
    const api = apiStub(queue(task));
    const { loop } = loopOver(api);

    await loop.start();

    const runIds = api.claim.mock.calls.map(([, runId]) => runId);
    expect(new Set(runIds).size).toBe(runIds.length);
    expect(runIds[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("stops before claiming again once it is asked to stop mid-task", async () => {
    const api = apiStub(queue(task, { ...task, taskId: "t2" }));
    const { loop, execute } = loopOver(api, {
      execute: async () => {
        loop.stop();
      },
    });

    await loop.start();

    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("ends the poll wait the moment it is asked to stop, instead of waiting the interval out", async () => {
    const api = apiStub(queue());
    let waitSignal: AbortSignal | undefined;
    const loop = createLoop({
      pollIntervalMs: () => 30_000,
      assignments: () => ["P1"],
      api,
      execute: vi.fn(),
      // Settles only on the abort, so a loop that does not abort its own wait never returns here
      sleep: (_ms, signal) =>
        new Promise<void>((resolve) => {
          waitSignal = signal;
          signal?.addEventListener("abort", () => resolve(), { once: true });
          loop.stop();
        }),
      log: vi.fn(),
    });

    await loop.start();

    expect(waitSignal?.aborted).toBe(true);
  });

  it("claims nothing more once paused mid-task", async () => {
    const api = apiStub(queue(task, { ...task, taskId: "t2" }));
    let cycles = 0;
    const loop = createLoop({
      pollIntervalMs: () => 30_000,
      assignments: () => ["P1"],
      api,
      execute: async () => {
        loop.pause();
      },
      sleep: async () => {
        cycles += 1;
        if (cycles >= 3) loop.stop();
      },
      log: vi.fn(),
    });

    await loop.start();

    expect(api.claim).toHaveBeenCalledTimes(1);
    expect(cycles).toBeGreaterThanOrEqual(3);
  });

  it("resumes claiming after resume", async () => {
    const api = apiStub(queue(task));
    let cycles = 0;
    const loop = createLoop({
      pollIntervalMs: () => 30_000,
      assignments: () => ["P1"],
      api,
      execute: vi.fn().mockResolvedValue(undefined),
      sleep: async () => {
        cycles += 1;
        if (cycles === 1) loop.resume();
        if (cycles >= 3) loop.stop();
      },
      log: vi.fn(),
    });
    loop.pause();

    expect(loop.paused()).toBe(true);
    await loop.start();

    expect(cycles).toBeGreaterThanOrEqual(3);
    expect(api.claim).toHaveBeenCalled();
  });

  it("drains while paused, even when the loop is not claiming", async () => {
    const order: string[] = [];
    const api = apiStub(queue(task));
    const loop = createLoop({
      pollIntervalMs: () => 30_000,
      assignments: () => ["P1"],
      api,
      execute: vi.fn(),
      drain: async () => {
        order.push("drain");
      },
      sleep: async () => {
        order.push("sleep");
        if (order.filter((x) => x === "drain").length >= 3) loop.stop();
      },
      log: vi.fn(),
    });
    loop.pause();

    await loop.start();

    expect(order.filter((x) => x === "drain").length).toBeGreaterThanOrEqual(3);
    expect(api.claim).not.toHaveBeenCalled();
  });

  it("gives every assignment a turn in the same pass, so the last one is never starved", async () => {
    const attempted: string[] = [];
    const api = apiStub(async (projectId: string) => {
      attempted.push(projectId);
      return null;
    });
    const { loop } = loopOver(api, { assignments: ["A", "B", "C"] });

    await loop.start();

    expect(attempted).toEqual(["A", "B", "C"]);
  });

  it("does not let one assignment's claim failure skip the rest of the pass", async () => {
    const attempted: string[] = [];
    const api = apiStub(async (projectId: string) => {
      attempted.push(projectId);
      if (projectId === "A") throw new Error("A is down");
      return null;
    });
    const { loop } = loopOver(api, { assignments: ["A", "B", "C"] });

    await loop.start();

    expect(attempted).toEqual(["A", "B", "C"]);
  });

  it("keeps every assignment moving across repeated passes, not just the first one tried", async () => {
    const tasksByProject: Record<string, ClaimedTask[]> = {
      A: [{ ...task, taskId: "a1", projectId: "A" }],
      B: [{ ...task, taskId: "b1", projectId: "B" }],
      C: [{ ...task, taskId: "c1", projectId: "C" }],
    };
    const api = apiStub(async (projectId: string) => tasksByProject[projectId].shift() ?? null);
    const executed: string[] = [];
    const { loop } = loopOver(api, {
      assignments: ["A", "B", "C"],
      execute: async (t) => {
        executed.push(t.taskId);
      },
    });

    await loop.start();

    // A busy-loop pass (claimedAny) revisits every assignment again, not only the one that hit —
    // so B and C are claimed in the very same pass A's task is, not deferred behind it
    expect(executed).toEqual(["a1", "b1", "c1"]);
  });
});

describe("draining undelivered reports", () => {
  it("drains before claiming, so a stranded task is settled first", async () => {
    const order: string[] = [];
    const api = apiStub(async (projectId: string) => {
      order.push(`claim:${projectId}`);
      return null;
    });
    const loop = createLoop({
      pollIntervalMs: () => 30_000,
      assignments: () => ["P1"],
      api,
      execute: vi.fn(),
      drain: async () => {
        order.push("drain");
      },
      sleep: async () => loop.stop(),
      log: vi.fn(),
    });

    await loop.start();

    expect(order).toEqual(["drain", "claim:P1"]);
  });

  describe("as each run ends", () => {
    async function pass(over: { execute?: () => Promise<undefined>; report?: () => Promise<void> } = {}) {
      const order: string[] = [];
      const left = new Map([["P1", [{ ...task, projectId: "P1" }]], ["P2", [{ ...task, projectId: "P2" }]]]);
      const loop = createLoop({
        pollIntervalMs: () => 30_000,
        assignments: () => ["P1", "P2"],
        api: apiStub(async (projectId: string) => left.get(projectId)?.shift() ?? null),
        execute: async (taken) => {
          order.push(`run:${taken.projectId}`);
          if (taken.projectId === "P1") await over.execute?.();
          return undefined;
        },
        report: async () => {
          order.push("report");
          await over.report?.();
        },
        sleep: async () => loop.stop(),
        log: vi.fn(),
      });
      await loop.start();
      return order;
    }
    const all = ["run:P1", "report", "run:P2", "report"];

    it("reports it before another board's run begins (BP-1266)", async () => {
      expect(await pass()).toEqual(all);
    });

    it("reports a run that broke too, and a failing report costs no other board its turn", async () => {
      const broken = async () => {
        throw new Error("broke");
      };

      expect(await pass({ execute: broken })).toEqual(all);
      expect(await pass({ report: broken })).toEqual(all);
    });

    it("still ends the pass on a fault whose report could not be sent", async () => {
      const execute = vi.fn(async () => "machine-fault" as const);
      const loop = createLoop({
        pollIntervalMs: () => 30_000,
        assignments: () => ["P1", "P2"],
        api: apiStub(queue(task, task)),
        execute,
        report: async () => {
          throw new Error("board away");
        },
        sleep: async () => loop.stop(),
        log: vi.fn(),
      });

      await loop.start();

      expect(execute).toHaveBeenCalledOnce();
    });

    it("leaves the reports for the next start when the worker is stopping", async () => {
      const report = vi.fn(async () => {});
      const loop = createLoop({
        pollIntervalMs: () => 30_000,
        assignments: () => ["P1"],
        api: apiStub(queue(task)),
        execute: async () => loop.stop() as undefined,
        report,
        sleep: async () => loop.stop(),
        log: vi.fn(),
      });

      await loop.start();

      expect(report).not.toHaveBeenCalled();
    });
  });

  it("keeps working when the drain itself fails", async () => {
    const api = apiStub(queue(task));
    const execute = vi.fn().mockResolvedValue(undefined);
    const loop = createLoop({
      pollIntervalMs: () => 30_000,
      assignments: () => ["P1"],
      api,
      execute,
      drain: async () => {
        throw new Error("disk full");
      },
      sleep: async () => loop.stop(),
      log: vi.fn(),
    });

    await expect(loop.start()).resolves.toBeUndefined();
  });
});

/**
 * BP-349. A machine that cannot confine the agent cannot run any step of any task. The executor
 * refuses such a step on its own — that is what stops an unconfined agent running, and it stays
 * where it is — but a worker that refuses every step and keeps claiming still takes each task off
 * the queue for a pass, comments on it and writes a run record, for ever. So it stops claiming.
 */
describe("a machine that must not take work", () => {
  const blocked = () => "set CP_ALLOW_UNCONFINED_AGENT=1 on this machine to run anyway";

  it("claims nothing at all", async () => {
    const api = apiStub(queue(task));
    const { loop, execute } = loopOver(api, { claimBlocked: blocked });

    await loop.start();

    expect(api.claim).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("claims for no other board once a run has found that out, and says why on the next pass", async () => {
    const api = apiStub(queue(task, task, task));
    let reason = "";
    const { loop, execute, log } = loopOver(api, {
      assignments: ["P1", "P2", "P3"],
      claimBlocked: () => reason,
      execute: async () => void (reason = "the limit is reached"),
    });

    await loop.start();

    expect(execute).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("not claiming any work: the limit is reached");
  });

  it("gives the next run to another board than the one that found it out", async () => {
    let reason = "";
    let passes = 0;
    const api = apiStub(async () => task);
    const { loop } = loopOver(api, {
      assignments: ["P1", "P2", "P3"],
      claimBlocked: () => reason,
      execute: async () => void (reason = "the limit is reached"),
      sleep: async () => {
        reason = "";
        if (++passes === 3) loop.stop();
      },
    });

    await loop.start();

    expect(vi.mocked(api.claim).mock.calls.map(([project]) => project)).toEqual(["P1", "P2", "P3"]);
  });

  // The outbox still has to empty and decisions still have to settle on a machine that is taking no
  // new work: the reports it owes are from runs that already happened.
  it("still drains what it owes", async () => {
    const api = apiStub(queue(task));
    const drain = vi.fn(async () => {});
    const { loop } = loopOver(api, { claimBlocked: blocked, drain });

    await loop.start();

    expect(drain).toHaveBeenCalled();
  });

  it("says why, once, rather than once per poll", async () => {
    const api = apiStub(queue(task));
    let passes = 0;
    const { loop, log } = loopOver(api, {
      claimBlocked: blocked,
      sleep: async () => {
        if (++passes >= 3) loop.stop();
      },
    });

    await loop.start();

    expect(passes).toBe(3);
    const said = log.mock.calls.filter(([line]) => /not claiming any work/.test(String(line)));
    expect(said).toHaveLength(1);
    expect(String(said[0][0])).toContain("CP_ALLOW_UNCONFINED_AGENT=1");
  });

  // The operator sets the variable and restarts, or fixes the machine: nothing latches.
  it("claims again as soon as it is no longer blocked", async () => {
    const api = apiStub(queue(task));
    let reason = "no sandbox here";
    const { loop, execute } = loopOver(api, {
      claimBlocked: () => reason,
      sleep: async () => {
        if (!reason) return loop.stop();
        reason = "";
      },
    });

    await loop.start();

    expect(execute).toHaveBeenCalledTimes(1);
  });

  // The board gets the reason as a comment on the task; the operator watching the worker's own log
  // got nothing, for a fault that is the machine's rather than the task's.
  it("says locally that a run hit a machine fault, not only on the board", async () => {
    const api = apiStub(queue(task));
    const { loop, log } = loopOver(api, { execute: async () => "machine-fault" });

    await loop.start();

    expect(log).toHaveBeenCalledWith(expect.stringContaining("machine fault on CP-158"));
  });

  it("ends the pass on a settings fault too, and does not call it the machine's", async () => {
    const api = apiStub(queue(task, task));
    const { loop, log, execute } = loopOver(api, { execute: async () => "settings-fault" as const });

    await loop.start();

    expect(execute).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("settings fault on CP-158"));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("machine fault"));
  });

  it("goes on claiming after a run whose start could not be used, which is about that task alone", async () => {
    const api = apiStub(queue(task, task));
    const { loop, log, execute } = loopOver(api, { execute: async () => "start-unavailable" as const });

    await loop.start();

    expect(execute).toHaveBeenCalledTimes(2);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("fault"));
  });

  it("hands each project's claim what is held on that project", async () => {
    const api = apiStub(queue());
    const asked: string[] = [];
    const held = (projectId: string) => [{ agentId: `held-on-${projectId}`, gates: [] }];
    const { loop } = loopOver(api, {
      assignments: ["P1", "P2"],
      heldAgents: (projectId) => {
        asked.push(projectId);
        return held(projectId);
      },
    });

    await loop.start();

    expect(asked).toEqual(["P1", "P2"]);
    expect(api.claim).toHaveBeenCalledWith("P1", expect.any(String), held("P1"));
    expect(api.claim).toHaveBeenCalledWith("P2", expect.any(String), held("P2"));
  });

  it("claims normally when nothing blocks it", async () => {
    const api = apiStub(queue(task));
    const { loop, execute } = loopOver(api, { claimBlocked: () => "" });

    await loop.start();

    expect(execute).toHaveBeenCalledTimes(1);
  });
});
