import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { agentArgs, answerSandboxProbe, isAgentSpawn, isLoginRenewal, isSandboxProbe, isStartProbe } from "./__fixtures__/agent-spawn.js";
import { SANDBOX_COMMAND } from "./sandbox.js";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CLAUDE_SIGNED_OUT } from "./agents/claude.js";
import { CODEX_LIMIT_REACHED, CODEX_LOGIN_NOT_RENEWED } from "./agents/codex.js";
import { capabilities } from "./capabilities.js";
import { ApiClient, type CiAnswer, ClaimRefused, PhaseEvent } from "./api.js";
import type { Followed } from "./follow-up.js";
import { ControlDeps } from "./control.js";
import { CommandResult, Runner, RunOpts } from "./exec.js";
import { LocalConfigView, LocalServer, LocalServerDeps } from "./local-server.js";
import { Store } from "./outbox.js";
import { CLAUDE_LIMIT_REACHED, CLAUDE_LOGIN_REFUSED, CLAUDE_MISSING, PreflightReport, runPreflight } from "./preflight.js";
import { GatesRefused, Heartbeat, HeartbeatDeps } from "./registration.js";
import { createTelemetry } from "./telemetry.js";
import { ClaimedTask } from "./types.js";
import { agentHash } from "./kept-work.js";
import { createWorker, WorkerDeps } from "./wiring.js";
import { scopedConfigListZ } from "./config-list.fixtures.js";
import { stubWorktree } from "./__fixtures__/stub-worktree.js";

const STATE_DIR = "/tmp/cp-wiring-test-state";

interface RemoteCall {
  args: string[];
  env: NodeJS.ProcessEnv;
}

// GIT_CONFIG_COUNT/KEY_n/VALUE_n is how hardenedGitConfig carries config in the environment. Read
// back the way git reads it, so the assertion is about the configuration that reaches git and not
// about the spelling of a variable name.
function gitConfigPairs(env: NodeJS.ProcessEnv): [string, string][] {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  const pairs: [string, string][] = [];
  for (let index = 0; index < count; index += 1) {
    pairs.push([env[`GIT_CONFIG_KEY_${index}`] ?? "", env[`GIT_CONFIG_VALUE_${index}`] ?? ""]);
  }
  return pairs;
}

const ENV = {
  CP_API_URL: "https://app.example.com",
  CP_API_TOKEN: "cp_admin_token",
  CP_WORKER_NAME: "worker-1",
  CP_STATE_DIR: STATE_DIR,
};

const IDENTITY = JSON.stringify({ workerId: "6a7c686f70ed274cf658b1b3", credential: "cpw_x", heartbeatMs: 60_000 });

function memoryStore(contents: string): Store {
  let text = contents;
  return {
    read: () => text,
    write: (next) => {
      text = next;
    },
  };
}

function fakeHeartbeat(bindingErrors: string[] = [], gatesRefused: GatesRefused[][] = []): Heartbeat {
  return {
    tick: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn(),
    onAbort: vi.fn(),
    ack: vi.fn(),
    reportBindingError: vi.fn((message: string) => {
      bindingErrors.push(message);
    }),
    reportGatesRefused: vi.fn((refused: GatesRefused[]) => {
      gatesRefused.push(refused);
    }),
  };
}

// Everything the wiring reaches for, replaced. No process ever spawns, no socket ever binds and no
// request ever leaves — what is under test is which component each seam was joined to.
function harness(overrides: Partial<WorkerDeps> = {}) {
  const heartbeat = fakeHeartbeat();
  const local: LocalServer = { ready: Promise.resolve(), close: vi.fn().mockResolvedValue(undefined) };

  const api = {
    claim: vi.fn().mockResolvedValue(null),
    release: vi.fn().mockResolvedValue(undefined),
  } as unknown as ApiClient;

  const seen = {
    heartbeat: undefined as HeartbeatDeps | undefined,
    control: undefined as ControlDeps | undefined,
    local: undefined as LocalServerDeps | undefined,
    api,
  };

  const control = { close: vi.fn() };
  const logError = vi.fn<WorkerDeps["logError"]>();

  const deps: Partial<WorkerDeps> = {
    env: ENV,
    runner: { run: vi.fn() } as unknown as Runner,
    hostname: () => "host-1",
    sleep: vi.fn().mockResolvedValue(undefined),
    log: vi.fn(),
    logError,
    uid: 501,
    realpath: (path) => path,
    stat: () => ({ uid: 501, mode: 0o40700 }),
    fetchImpl: vi.fn().mockResolvedValue({ ok: false, status: 404 }) as unknown as typeof fetch,
    createStore: (path) => memoryStore(path.endsWith("worker.json") ? IDENTITY : ""),
    createApi: () => api,
    startHeartbeat: (heartbeatDeps) => {
      seen.heartbeat = heartbeatDeps;
      return heartbeat;
    },
    connectControl: (controlDeps) => {
      seen.control = controlDeps;
      return control;
    },
    startLocalServer: (localDeps) => {
      seen.local = localDeps;
      return local;
    },
    ...overrides,
  };

  const worker = createWorker(deps);
  return { worker, seen, heartbeat, control, local, logError };
}

// BP-1271
describe("the tasks waiting for the owner", () => {
  it("are on the local socket as the last heartbeat named them, key and title only", () => {
    const { seen } = harness();
    expect(seen.local?.config().waiting).toEqual([]);

    seen.heartbeat?.onWaiting?.([{ key: "BP-7", title: "Store the invoices", text: "Which database?" } as never]);
    expect(seen.local?.config().waiting).toEqual([{ key: "BP-7", title: "Store the invoices" }]);

    seen.heartbeat?.onWaiting?.([]);
    expect(seen.local?.config().waiting).toEqual([]);
  });
});

describe("the enrolment token file in the wiring", () => {
  it("tells the heartbeat which file to name when it has no token to register with", () => {
    const { seen } = harness({ env: { ...ENV, CP_ENROLMENT_TOKEN_FILE: "/nonexistent/cp-enrol/token" } });

    expect(seen.heartbeat?.enrolmentTokenFile).toBe("/nonexistent/cp-enrol/token");
  });

  // The upgrade path: an old plist's CP_API_TOKEN_FILE held a cp_ token at mode 0644, and the new
  // plist points CP_ENROLMENT_TOKEN_FILE at that same file
  it("starts an enrolled worker past a token file others can read", () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-wiring-enrol-"));
    const path = join(dir, "token");
    writeFileSync(path, "cp_legacy\n");
    chmodSync(path, 0o644);
    try {
      const { seen } = harness({ env: { ...ENV, CP_ENROLMENT_TOKEN_FILE: path } });

      expect(seen.heartbeat).toBeDefined();
      expect(seen.heartbeat?.enrolmentToken).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hands registration the refusal when there is no identity to fall back on", () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-wiring-enrol-"));
    const path = join(dir, "token");
    writeFileSync(path, "cpe_x\n");
    chmodSync(path, 0o644);
    try {
      const { seen } = harness({
        env: { ...ENV, CP_ENROLMENT_TOKEN_FILE: path },
        createStore: () => memoryStore(""),
      });

      expect(seen.heartbeat?.enrolmentTokenError).toMatch(/readable by group or others.*chmod 600/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names no file when none is configured", () => {
    const { seen } = harness();

    expect(seen.heartbeat?.enrolmentTokenFile).toBeUndefined();
  });
});

describe("the version the worker reports", () => {
  it("registers with the version it was built from, not a literal", () => {
    const { seen } = harness({ version: "1.2.3" });

    expect(seen.heartbeat?.registration.version).toBe("1.2.3");
  });
});

describe("the local socket's place in the wiring", () => {
  // The two server channels deliver the same standing command, so they must share the guard that
  // tells a redelivery from a fresh instruction.
  it("gives both server channels the one guarded dispatcher", () => {
    const { seen } = harness();

    expect(seen.heartbeat?.handlers).toBe(seen.control?.handlers);
  });

  // The socket still goes through commands.ts — a socket handed loop.pause() would skip the
  // acknowledgement — but by the local entry point. Handing it the server's record would order this
  // laptop's clock against the server's, and a fast laptop would drop a board-issued stop.
  it("keeps the socket out of the guard the server's clock writes to", () => {
    const { seen } = harness();

    expect(seen.local?.handlers).toBeDefined();
    expect(seen.local?.handlers).not.toBe(seen.heartbeat?.handlers);
  });

  it("puts the socket in the worker's own state directory", () => {
    const { seen } = harness();

    expect(seen.local?.socketPath).toBe(join(STATE_DIR, "worker.sock"));
    expect(seen.local?.privateDirectory).toBe(false);
  });

  // BP-778 review: a socket moved under /tmp has to have its directory checked before it binds
  it("asks for the private-directory check when a deep state dir moves the socket to /tmp", () => {
    const deep = `/Users/operator/${"nested/".repeat(12)}state`;
    const { seen } = harness({ env: { ...ENV, CP_STATE_DIR: deep } });

    expect(seen.local?.socketPath).toMatch(/^\/tmp\/cp-worker-\d+-[0-9a-f]{16}\/worker\.sock$/);
    expect(seen.local?.privateDirectory).toBe(true);
  });

  it("reports the live loop's pause state, not a copy taken at startup", () => {
    const { seen } = harness();

    expect(seen.local?.paused()).toBe(false);
    seen.local?.handlers.pause();

    expect(seen.local?.paused()).toBe(true);
  });

  it("gives the socket the same telemetry bus the run reports into", () => {
    const telemetry = createTelemetry();
    const { seen } = harness({ createTelemetry: () => telemetry });

    telemetry.emit({ phase: "agent" });

    expect(seen.local?.telemetry).toBe(telemetry);
    expect(seen.local?.telemetry.recent()).toEqual([{ phase: "agent" }]);
  });
});

describe("the worker's lifecycle", () => {
  it("closes the socket, the control stream and the heartbeat when the loop ends", async () => {
    const { worker, heartbeat, control, local } = harness();

    const running = worker.run();
    worker.shutdown();
    await running;

    expect(heartbeat.stop).toHaveBeenCalledTimes(1);
    expect(control.close).toHaveBeenCalledTimes(1);
    expect(local.close).toHaveBeenCalledTimes(1);
  });

  // Since children run in their own session, a terminal Ctrl-C reaches only the worker. Without an
  // abort, shutdown is a flag checked between tasks — so stopping could mean waiting out the whole
  // task timeout with the agent still working.
  it("keeps claiming when the socket cannot be opened at all", async () => {
    const { worker, logError } = harness({
      startLocalServer: () => ({
        ready: Promise.reject(new Error("EADDRINUSE")),
        close: vi.fn().mockResolvedValue(undefined),
      }),
    });

    const running = worker.run();
    worker.shutdown();
    await running;

    expect(logError).toHaveBeenCalledWith(expect.stringContaining("local control socket unavailable"));
  });
});

// Nothing below is mocked between the agent's stdout and the two sinks. Everything part B built is
// inert until this join exists, and in part A every whole-branch defect lived in exactly this kind
// of seam: a producer in one task, a consumer in another, and no test that ran both at once.
describe("telemetry, from the agent's stdout to the two sinks", () => {
  // Real directories, not names. Since BP-349 the agent is confined to its worktree and seatbelt is
  // given the resolved path, so a worktree that exists only in the stub's answers cannot be
  // confined to — every run below would fail for that rather than for what the test is about. The
  // worktree root the worker derives sits beside these, so one temp root covers all of it.
  const REPO_ROOT = mkdtempSync(join(tmpdir(), "cp-wiring-repos-"));
  afterAll(() => rmSync(REPO_ROOT, { recursive: true, force: true }));
  const REPO = join(REPO_ROOT, "demo");
  const REMOTE = "git@github.com:owner/repo.git";
  // A second checkout on the same machine, for the tests about what a quarantine covers
  const OTHER_REPO = join(REPO_ROOT, "other");
  const OTHER_REMOTE = "git@github.com:owner/other.git";
  const remoteFor = (cwd?: string) => (cwd === OTHER_REPO ? OTHER_REMOTE : REMOTE);
  const BASE_SHA = "cafef00d".repeat(5);
  const SERVER_RUN_ID = "run-minted-by-the-server";
  const AGENT_SECRET = "cpw_deadbeef0123456789abcdef01234567";
  // establishPreflight resolves git's absolute path with `<shell> -lc "command -v git"` before any
  // task is claimed (BP-641), and every git-spawning call site below reads that resolved path back
  // rather than the bare name — so the runners in this file answer the probe with a fixed path and
  // match on it, the same way they used to match on the literal "git".
  const GIT_PATH = "/opt/homebrew/bin/git";
  // The same for gh, claude and npm since BP-733: each spawn reads back the path preflight found.
  const toolPathFor = (probe: string) => `/opt/homebrew/bin/${probe.split(" ").pop()}`;
  const isPreflightAsking = (command: string, args: string[]) =>
    command.startsWith("/opt/homebrew/bin/") &&
    !command.endsWith("/git") &&
    (args[0] === "--version" || (args[0] === "auth" && args[1] === "status"));

  const CLAIMED: ClaimedTask = {
    taskId: "t1",
    projectId: "p1",
    taskKey: "CP-9",
    taskNumber: 9,
    title: "Add a thing",
    description: "body",
    acceptanceCriteria: [],
    attempts: 1,
    previousRejectionReason: "",
    lastQuestion: null,
    answeredBefore: [], sentBack: null,
    taskContext: null,
    namedFiles: null,
    plan: null,
    boardRules: [],
    runId: SERVER_RUN_ID,
    // The default agent, as the server resolves it: today's pipeline, one entry per stage. The
    // blocks name no model, so the project's policy is still what these tests are reading.
    agent: {
      agentId: "a1",
      name: "Default",
      sequence: [
        { key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit" },
        { key: "protected-paths", kind: "gate", name: "Protected files", gateKind: "protected-paths" },
        { key: "diff-size", kind: "gate", name: "Size", gateKind: "diff-size" },
        { key: "test-presence", kind: "gate", name: "Test written", gateKind: "test-presence" },
        { key: "build", kind: "gate", name: "Builds", gateKind: "build" },
        { key: "test-run", kind: "gate", name: "Tests pass", gateKind: "test-run" },
        { key: "review", kind: "gate", name: "Reviewed", gateKind: "review" },
        { key: "push", kind: "step", name: "Push", deterministic: true },
        { key: "pull-request", kind: "step", name: "Pull request", deterministic: true },
      ],
    },
  };

  // The task the worker moves on to, so a refusal that settles late has a live run to endanger
  const NEXT_TASK: ClaimedTask = { ...CLAIMED, taskId: "t2", taskKey: "CP-10", taskNumber: 10 };

  const RESULT_PAYLOAD = {
    status: "completed",
    summary: "did it",
    filesChanged: ["src/a.ts"],
    testsAdded: [],
    blockedReason: "",
  };

  // Shaped like the captured fixture: an init event that summarises to nothing, one tool call whose
  // input carries a secret, and the final result.
  const AGENT_STREAM = `${[
    { type: "system", subtype: "init" },
    {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "Edit",
            input: { file_path: "src/a.ts", content: `TOKEN=${AGENT_SECRET}` },
          },
        ],
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 3,
      total_cost_usd: 0.42,
      result: JSON.stringify(RESULT_PAYLOAD),
    },
  ]
    .map((event) => JSON.stringify(event))
    .join("\n")}\n`;

  // 17 bytes: small enough that every line is cut, and a tick apart, the way a real pipe flushes
  function pipeFlushes(text: string): string[] {
    const parts: string[] = [];
    for (let index = 0; index < text.length; index += 17) parts.push(text.slice(index, index + 17));
    return parts;
  }

  function streamingRunner(
    claudeCalls: string[][] = [],
    onAgentStart?: (nth: number) => void,
    everyCall: string[][] = [],
    remoteCalls: RemoteCall[] = [],
    // What `config --list --show-scope` answers — the listing both `bindRepository` and the run
    // judge, because since BP-517 they are the same scan. `plantAfterBind` is what lets a test put
    // a key where only the run can find it: the first scan of a checkout is the bind, and a key
    // planted after it is the reachable case — minutes pass between binding a checkout and
    // claiming against it, and the agent of an earlier run is what writes the key.
    scopedConfig: string | Record<string, string> = "",
    sandboxBroken = false,
    plantAfterBind = false,
    // What `gh auth token` and `gh api user` answer, and the environment each staging call got
    gh: { token?: string; user?: string } = {},
    stagingEnvs: NodeJS.ProcessEnv[] = [],
    // Tools preflight finds nowhere on this machine
    unresolvedTools: string[] = [],
    // A run whose change is there to review and to deliver: a diff, one commit, and a pull request
    deliverable = false,
    pushEnvs: NodeJS.ProcessEnv[] = []
  ): Runner {
    // `bindRepository` asks `rev-parse --show-toplevel` first and scans second, so the scan that
    // follows one in the same directory is the bind's. Nothing else tells the two apart: since
    // BP-517 they are the same call, in the same place, judging the same listing.
    //
    // It holds because bind always reaches its scan. A test that made `bindRepository` return
    // between the two — a toplevel that does not match the path — would leave the mark set, and
    // the next scan in that directory is the *run's*: it would read clean and quietly disarm every
    // assertion after it. No test does that today; one that wants to must not use plantAfterBind.
    const committed = new Set<string | undefined>();
    const binding = new Set<string>();
    const scopedFor = (cwd?: string) => {
      const planted =
        typeof scopedConfig === "string" ? scopedConfig : (scopedConfig[cwd ?? ""] ?? "");
      if (!plantAfterBind) return planted;
      if (!binding.delete(cwd ?? "")) return planted;
      return "";
    };
    return {
      async run(command, args, opts) {
        everyCall.push([command, ...args]);
        if (command.endsWith("/gh") && args[0] === "auth" && args[1] === "token" && gh.token) {
          return { code: 0, stdout: `${gh.token}\n`, stderr: "", timedOut: false };
        }
        if (command.endsWith("/gh") && args[0] === "api" && args[1] === "user" && gh.user) {
          return { code: 0, stdout: gh.user, stderr: "", timedOut: false };
        }
        if (command === GIT_PATH && args.includes("status") && args.includes("--porcelain")) {
          stagingEnvs.push(opts.env ?? {});
        }
        // establishPreflight's own resolution call, ahead of everything else: answered with the
        // fixed path every check below matches on.
        if (args[0] === "-lc" && args[1]?.startsWith("command -v ")) {
          if (unresolvedTools.includes(args[1].split(" ").pop() ?? "")) {
            return { code: 1, stdout: "", stderr: "", timedOut: false };
          }
          return { code: 0, stdout: `${toolPathFor(args[1])}\n`, stderr: "", timedOut: false };
        }
        // Preflight asking each resolved tool whether it runs, which is not the agent spawn below
        // even though it is the same absolute path
        if (isStartProbe(command, args) || (!isSandboxProbe(command, args) && isPreflightAsking(command, args))) {
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        }
        // Who the run commits as, asked once before the agent starts (BP-516). A machine git will
        // not name one for is refused at `create`, so the fake has to answer it.
        if (command === GIT_PATH && args.includes("GIT_AUTHOR_IDENT")) {
          return { code: 0, stdout: "The Operator <operator@example.com> 1789000000 +0200\n", stderr: "", timedOut: false };
        }
        // …and whether anybody chose that address, rather than git guessing it from
        // the hostname — which is what a CI runner's dotted name makes it do (BP-516).
        if (command === GIT_PATH && args.includes("user.email")) {
          return { code: 0, stdout: "operator@example.com\\n", stderr: "", timedOut: false };
        }
        if (command === GIT_PATH && args.includes("--show-toplevel")) binding.add(opts.cwd ?? "");
        if (command === GIT_PATH && args.includes("--show-scope")) {
          return { code: 0, stdout: scopedFor(opts.cwd), stderr: "", timedOut: false };
        }
        // everyCall keeps argv only, and the base lookup's hardening lives entirely in its
        // environment — workspace.ts composes those two calls' env instead of their args.
        if (command === GIT_PATH && (args[0] === "ls-remote" || args[0] === "fetch")) {
          remoteCalls.push({ args, env: opts.env ?? {} });
        }
        if (command === GIT_PATH && args[0] === "push") pushEnvs.push(opts.env ?? {});
        // A machine whose sandbox row is red claims nothing at all since BP-349, so the probe has
        // to be answered or the loop below never reaches a task.
        if (isSandboxProbe(command, args)) {
          // Unanswered means the marker is never written, which is exactly what preflight reads as
          // "the probe never ran" — a machine with no working sandbox.
          if (!sandboxBroken) answerSandboxProbe(args);
          return { code: sandboxBroken ? 65 : 0, stdout: "", stderr: "", timedOut: false };
        }
        // Who the run commits as, asked once before the agent starts (BP-516). A machine git will
        // not name one for is refused at `create`, so the fake has to answer it.
        if (command === GIT_PATH && args.includes("GIT_AUTHOR_IDENT")) {
          return {
            code: 0,
            stdout: "The Operator <operator@example.com> 1789000000 +0200\n",
            stderr: "",
            timedOut: false,
          };
        }
        // …and whether anybody chose that address, rather than git guessing it from
        // the hostname — which is what a CI runner's dotted name makes it do (BP-516).
        if (command === GIT_PATH && args.includes("user.email")) {
          return { code: 0, stdout: "operator@example.com\\n", stderr: "", timedOut: false };
        }
        // git is stubbed here, so the directory `git worktree add` would have made is made here:
        // the agent cannot be confined to a worktree that does not exist (BP-349).
        if (command === GIT_PATH && args.includes("worktree") && args.includes("add")) {
          const separator = args.indexOf("--");
          if (separator !== -1 && args[separator + 1]) {
            stubWorktree(args[separator + 1], opts.cwd ?? REPO);
          }
        }
        if (isAgentSpawn(command, args)) {
          const asked = agentArgs(command, args);
          // The review gate asks for one JSON object rather than a stream, and is answered with an
          // approval, so a sequence that reaches it can go on to delivery
          if (asked[asked.indexOf("--output-format") + 1] === "json") {
            const verdict = JSON.stringify({ approved: true, reason: "fine" });
            return { code: 0, stdout: JSON.stringify({ result: verdict }), stderr: "", timedOut: false };
          }
          claudeCalls.push(asked);
          onAgentStart?.(claudeCalls.length);
          for (const part of pipeFlushes(AGENT_STREAM)) {
            opts.onStdout?.(part);
            await new Promise((resolve) => setImmediate(resolve));
          }
          return { code: 0, stdout: AGENT_STREAM, stderr: "", timedOut: false };
        }
        if (deliverable) {
          const answer = (stdout: string) => ({ code: 0, stdout, stderr: "", timedOut: false });
          if (command.endsWith("/gh") && args.includes("create")) return answer("https://github.com/o/r/pull/1\n");
          const commit = "1234567812345678123456781234567812345678";
          if (command === GIT_PATH && args.includes("commit")) committed.add(opts.cwd);
          if (command === GIT_PATH && args.includes("status") && args.includes("--porcelain")) {
            return answer(committed.has(opts.cwd) ? "" : " M src/a.ts\n");
          }
          if (command === GIT_PATH && args.includes("rev-list")) return answer(`${commit}\n`);
          if (command === GIT_PATH && args.includes("rev-parse") && (args.at(-1) === "HEAD" || (committed.has(opts.cwd) && args.at(-1) === "HEAD^{commit}"))) return answer(`${commit}\n`);
          if (command === GIT_PATH && args.includes("diff") && args.includes("--numstat")) return answer("1\t0\tsrc/a.ts\n");
          if (command === GIT_PATH && args.includes("diff") && !args.includes("--raw")) {
            return answer("diff --git a/src/a.ts b/src/a.ts\n+one\n");
          }
        }
        // The base is resolved off the wire now, so ls-remote has to answer with the ref it was
        // asked for; whether the *right* ref is picked out is gate-integrity's subject, on real git
        if (args[0] === "ls-remote") {
          return { code: 0, stdout: `${BASE_SHA}\t${args[args.length - 1]}\n`, stderr: "", timedOut: false };
        }
        // workspace.ts verifies the fetched sha with `rev-parse --verify <sha>^{commit}` before
        // trusting it as the base; collectDiff then refuses anything that is not an object id, so
        // this has to answer with one rather than the content-free "" every other call gets
        if (args.includes("--verify")) {
          return { code: 0, stdout: `${BASE_SHA}\n`, stderr: "", timedOut: false };
        }
        // bindRepository insists the path is its own toplevel; every other git call is content-free
        return {
          code: 0,
          // The directory it ran in, not a constant: bindRepository insists a path is its own
          // toplevel, and a fixture answering the same path for every cwd cannot have a second
          // checkout at all.
          stdout: args.includes("rev-parse")
            ? (opts.cwd ?? REPO)
            : args.includes("get-url")
              ? remoteFor(opts.cwd)
              : "",
          stderr: "",
          timedOut: false,
        };
      },
    };
  }

  // One full pass of the real loop: register, refresh, bind, claim, run, and stop. The diff comes
  // back empty, so the run ends where most real ones do — rejected at a gate, not merged.
  // postEvent is deliberately a plain function, never a vi.fn: a spy attaches its own handler to
  // whatever it returns, which quietly settles a rejection the source left unhandled — and that is
  // exactly the failure this suite has to be able to see.
  async function runOneTask(
    postEvent: ApiClient["postEvent"] = async () => ({ applied: true }),
    policy?: Record<string, unknown>,
    opts: {
      assignmentRemote?: string;
      extraAssignmentFields?: Record<string, unknown>;
      readFile?: (path: string) => string | null;
      // Written into the run's own state directory before the worker starts, the way an operator's
      // choices already sit there — repos.json, worker.json, and now the pinned GitHub account
      stateFiles?: Record<string, string>;
      // Claimed in order, one per pass of the loop, then the queue runs dry
      tasks?: ClaimedTask[];
      // What the board answers a claim naming held agents, as x-agents-held
      boardStillHolds?: string[];
      boardIgnoresGates?: boolean;
      // The board refusing the claim outright, in the server's words (BP-512). A string refuses
      // every project; a map refuses only the projects it names, which is what it takes to put one
      // project's board refusal next to a sibling's quarantine.
      claimRefusal?: string | Record<string, string>;
      onAgentStart?: (nth: number) => void;
      // The heartbeat and the control stream as the worker wired them, before it runs
      onChannels?: (channels: { heartbeat: HeartbeatDeps; control: ControlDeps; config: () => LocalConfigView | undefined }) => void;
      // The run id the worker sent with the claim, as the board answers it
      echoRunIds?: boolean;
      onSpawn?: (args: string[], runOpts: RunOpts) => void;
      onClaim?: (runId: string) => void;
      // What the checkout's scoped git config says, for the tests about a planted key
      scopedConfig?: string | Record<string, string>;
      // Hide it from the first scan of each checkout, which is the one `bindRepository` makes
      plantAfterBind?: boolean;
      // Written into repos.json; defaults to the single REPO every other test uses
      repos?: string[];
      // Replaces the single p1 assignment; each entry binds by remote the way the server's do
      assignments?: { project: string; remote: string; policy?: Record<string, unknown>; repositories?: { id: string; name: string; remote: string }[] }[];
      // How many passes the loop is allowed before it is stopped. One is a single pass, which is
      // what almost every test here wants; two is what it takes to see whether a project is
      // claimed from AGAIN.
      passes?: number;
      // Moves the clock on at each sleep, so a later pass really re-binds: refreshServerState is
      // throttled by MIN_REFRESH_INTERVAL_MS and would otherwise return without doing anything,
      // which makes "survives a rebind" a claim no test could see.
      clockJumpOnSleepMs?: number;
      // The probe preflight runs is left unanswered, which is what a machine with no working
      // sandbox looks like from here (BP-349)
      sandboxBroken?: boolean;
      // What the startup reap answers (BP-796); the runner has none when unset
      // An array is answered in turn, its last entry from then on
      leftovers?: { answer: string | string[]; calls: { stateDir: string; runnerCallsBefore: number }[] };
      // Replaces the default 200-with-assignments response — a server this worker cannot reach at
      // all, rather than one answering something to parse.
      fetchImpl?: typeof fetch;
      gh?: { token?: string; user?: string };
      unresolvedTools?: string[];
      path?: string;
      // The node the gates would find first on their PATH, and the version it reports (BP-1101)
      gateNode?: { path: string; version: string; code?: number; stdout?: string };
      deliverable?: boolean;
      // How many times runPreflight throws before the real one answers; true is every time
      preflightThrows?: boolean | number;
      // What it rejects with, when not the default Error
      preflightRejection?: unknown;
      // What `claude auth status` answers, and what the agent's spawn does in place of its usual run
      claudeAuth?: (nth: number) => CommandResult;
      // What `--version` inside the sandbox answers, for the one CLI named; it starts otherwise
      startProbe?: { cli: "claude" | "codex"; answer: (nth: number, path: string) => CommandResult };
      agentResult?: (args: string[]) => CommandResult | undefined;
      answerRun?: (command: string, args: string[], cwd?: string, signal?: AbortSignal) => CommandResult | undefined;
      // A Codex installed and signed in, on disk, since whether it still is is asked of the disk
      codexHome?: string;
      // What `codex login status` answers, when not signed in
      codexLogin?: (nth: number) => CommandResult;
      // What a Codex run ends with
      codexResult?: () => CommandResult;
      // Run between passes, after the clock jump — the one hook point available to change what is
      // on disk mid-run, for a test about recovering from a failure and then repeating it.
      onSleep?: (stateDir: string, sleepIndex: number, pause: () => void) => void;
      // The worker's own stops, for a test that lands one in the middle of something
      onStart?: (halt: Record<"pause" | "stop" | "shutdown", () => void>) => void;
      // Called for each comment before the board has it, and what it throws the board answers
      onComment?: (nth: number) => void;
      // What queued-merges.json holds when the worker starts, and what `gh pr view` answers (BP-1128)
      queuedMerges?: string;
      // What followed-pull-requests.json holds, and what the board answers about CI there (BP-1274)
      followed?: string;
      ciAnswers?: CiAnswer[];
      // What outbox.jsonl holds when the worker starts
      outbox?: string;
      // How many comments fail before the board takes one
      commentsRefused?: number;
      postJournal?: ApiClient["postJournal"];
      prView?: string;
      mergeSettings?: string;
      // What pushed-commits.json holds, and what the remote answers for the task's branch (BP-1292)
      pushedCommits?: string;
      branchHead?: string;
      // What kept-work.json holds (BP-1268)
      keptWork?: string;
    } = {}
  ) {
    const queuedMergesStore = memoryStore(opts.queuedMerges ?? "");
    const pushedCommitsStore = memoryStore(opts.pushedCommits ?? "");
    const followedStore = memoryStore(opts.followed ?? "");
    const prViews: RunOpts[] = [];
    let seenHeartbeat: HeartbeatDeps | undefined;
    const reportsBeforePreflight: ReturnType<NonNullable<HeartbeatDeps["preflight"]>>[] = [];
    let preflightFailures = opts.preflightThrows === true ? Infinity : Number(opts.preflightThrows ?? 0);
    let claudeAsked = 0;
    let startsAsked = 0;
    let codexAsked = 0;
    let codexRenewals = 0;
    const stateDir = mkdtempSync(join(tmpdir(), "cp-wiring-run-"));
    writeFileSync(join(stateDir, "repos.json"), JSON.stringify({ repos: opts.repos ?? [REPO] }), {
      mode: 0o600,
    });

    for (const [name, contents] of Object.entries(opts.stateFiles ?? {})) {
      writeFileSync(join(stateDir, name), contents, { mode: 0o600 });
    }

    const telemetry = createTelemetry();
    const posted: PhaseEvent[] = [];
    const claudeCalls: string[][] = [];
    const everyCall: string[][] = [];
    const remoteCalls: RemoteCall[] = [];
    const pushEnvs: NodeJS.ProcessEnv[] = [];
    const bindingErrors: string[] = [];
    const gatesRefused: GatesRefused[][] = [];
    const stagingEnvs: NodeJS.ProcessEnv[] = [];
    const queue = opts.tasks ?? [CLAIMED];
    const logError = vi.fn();
    const log = vi.fn();
    let claims = 0;
    let slept = 0;
    let commentsRefused = opts.commentsRefused ?? 0;
    // wiring reads Date.now() directly for the refresh throttle, so this is what lets a test move
    // past it. Installed inside the try below rather than here: this file has no afterEach, so a
    // spy installed before the worker is built would outlive a throw and stand for the rest of it.
    let clockOffset = 0;
    let serverFetch = vi.fn();
    const wallClock = Date.now;
    let localConfig: (() => LocalConfigView) | undefined;
    let pause = (): void => {};
    let comments = 0;

    const api = {
      claim: vi.fn<ApiClient["claim"]>(async (projectId, runId, heldAgents, onStillHeld, unrunnable) => {
        const refusal =
          typeof opts.claimRefusal === "string" ? opts.claimRefusal : opts.claimRefusal?.[projectId];
        if (refusal) throw new ClaimRefused(refusal);
        if (opts.boardStillHolds && heldAgents?.length) onStillHeld?.(opts.boardStillHolds);
        if (opts.boardIgnoresGates && unrunnable?.gates.length) unrunnable.ignored();
        opts.onClaim?.(runId);
        const next = queue[claims++] ?? null;
        return next && opts.echoRunIds ? { ...next, runId } : next;
      }),
      setStatus: vi.fn<ApiClient["setStatus"]>().mockResolvedValue(undefined),
      comment: vi.fn<ApiClient["comment"]>(async () => {
        opts.onComment?.(comments++);
        if (commentsRefused-- > 0) throw new Error("offline");
      }),
      release: vi.fn<ApiClient["release"]>().mockResolvedValue(undefined),
      statusIds: vi
        .fn<ApiClient["statusIds"]>()
        .mockResolvedValue({ approved: "todo", review: "in_review", done: "done" }),
      boardColumns: vi.fn<ApiClient["boardColumns"]>().mockResolvedValue([
        { id: "todo", role: "approved" },
        { id: "in_progress", role: "active" },
        { id: "in_review", role: "review" },
        { id: "done", role: "done" },
      ]),
      postRun: vi.fn<ApiClient["postRun"]>().mockResolvedValue(undefined),
      ci: vi.fn<ApiClient["ci"]>(async () => opts.ciAnswers?.shift() ?? { state: "wait" }),
      postEvent: (event: PhaseEvent) => {
        posted.push(event);
        return postEvent(event);
      },
      postJournal: vi.fn<ApiClient["postJournal"]>(opts.postJournal ?? (async () => ({ full: false }))),
    };

    const inner = streamingRunner(
      claudeCalls,
        opts.onAgentStart,
        everyCall,
        remoteCalls,
        opts.scopedConfig,
        opts.sandboxBroken,
        opts.plantAfterBind,
        opts.gh,
        stagingEnvs,
        opts.unresolvedTools,
        opts.deliverable,
        pushEnvs
    );

    let stop = (): void => {};
    const worker = createWorker({
      env: {
        ...ENV,
        CP_STATE_DIR: stateDir,
        ...(opts.path ? { PATH: opts.path } : {}),
        ...(opts.gateNode ? { PATH: `${dirname(opts.gateNode.path)}:/usr/bin` } : {}),
        ...(opts.codexHome ? { CODEX_HOME: opts.codexHome } : {}),
      },
      runner: {
        ...(opts.leftovers
          ? {
              reapLeftovers: async (dir: string) => {
                opts.leftovers?.calls.push({ stateDir: dir, runnerCallsBefore: everyCall.length });
                const answer = opts.leftovers?.answer ?? "";
                return typeof answer === "string" ? answer : answer.length > 1 ? (answer.shift() ?? "") : (answer[0] ?? "");
              },
            }
          : {}),
        ...inner,
        run: (command: string, args: string[], runOpts: RunOpts) => {
          const answered = opts.answerRun?.(command, args, runOpts.cwd, runOpts.signal);
          if (answered) return Promise.resolve(answered);
          opts.onSpawn?.(args, runOpts);
          if (opts.branchHead && args.includes("ls-remote") && args.includes("refs/heads/cp-9/worker")) {
            return Promise.resolve({ code: 0, stdout: `${opts.branchHead}\trefs/heads/cp-9/worker\n`, stderr: "", timedOut: false });
          }
          if (opts.branchHead && args.includes("merge-base")) {
            return Promise.resolve({ code: args.at(-1) === args.at(-2) ? 0 : 1, stdout: "", stderr: "", timedOut: false });
          }
          if (opts.mergeSettings !== undefined && command.endsWith("/gh") && args[0] === "api" && args[1] === "graphql") {
            return Promise.resolve({ code: 0, stdout: opts.mergeSettings, stderr: "", timedOut: false });
          }
          if (opts.prView !== undefined && command.endsWith("/gh") && args[0] === "pr" && args[1] === "view") {
            prViews.push(runOpts);
            return Promise.resolve({ code: 0, stdout: opts.prView, stderr: "", timedOut: false });
          }
          if (opts.startProbe && isStartProbe(command, args) && args[args.length - 2].endsWith(`/${opts.startProbe.cli}`)) {
            return Promise.resolve(opts.startProbe.answer(startsAsked++, args[args.length - 2]));
          }
          if (opts.claudeAuth && command.endsWith("/claude") && args[0] === "auth") {
            return Promise.resolve(opts.claudeAuth(claudeAsked++));
          }
          if (opts.codexHome && args[0] === "-lc" && args[1] === "command -v codex") {
            return Promise.resolve({ code: 0, stdout: `${join(opts.codexHome, "codex")}\n`, stderr: "", timedOut: false });
          }
          if (opts.codexLogin && opts.codexHome && command === join(opts.codexHome, "codex") && args[0] === "login") {
            return Promise.resolve(opts.codexLogin(codexAsked++));
          }
          const codex = opts.codexHome && join(opts.codexHome, "codex");
          if (command === codex && args[0] === "debug") codexRenewals += 1;
          if (opts.codexResult && codex && command === SANDBOX_COMMAND && args.includes(codex) && !isStartProbe(command, args)) return Promise.resolve(opts.codexResult());
          const answer = isAgentSpawn(command, args) && !isPreflightAsking(command, args) ? opts.agentResult?.(agentArgs(command, args)) : undefined;
          if (answer) return Promise.resolve(answer);
          return opts.gateNode && command === opts.gateNode.path && args[0] === "--version"
            ? Promise.resolve({
                code: opts.gateNode.code ?? 0,
                stdout: opts.gateNode.stdout ?? `v${opts.gateNode.version}\n`,
                stderr: "",
                timedOut: false,
              })
            : inner.run(command, args, runOpts);
        },
      },
      hostname: () => "host-1",
      // Found only through the probe above, so a tool the probe does not answer is really missing
      isExecutable: (path) => opts.gateNode?.path === path,
      ...(opts.preflightThrows
        ? {
            runPreflight: (preflightDeps) => {
              reportsBeforePreflight.push(seenHeartbeat?.preflight?.());
              return preflightFailures-- > 0
                ? Promise.reject("preflightRejection" in opts ? opts.preflightRejection : new Error("no shell on this machine"))
                : runPreflight(preflightDeps);
            },
          }
        : {}),
      // the loop only sleeps once it has nothing left to claim, which is one pass after the run
      sleep: async () => {
        clockOffset += opts.clockJumpOnSleepMs ?? 0;
        opts.onSleep?.(stateDir, slept, () => pause());
        if (++slept >= (opts.passes ?? 1)) stop();
      },
      log,
      logError,
      uid: 501,
      realpath: (path) => path,
      stat: () => ({ uid: 501, mode: 0o40700 }),
      // Held rather than inlined: refreshServerState is this call's only caller, so the count is
      // how a test says whether a rebind actually happened instead of assuming the clock got it there.
      fetchImpl: (serverFetch = vi.fn(
        opts.fetchImpl ??
          (async () => ({
            ok: true,
            status: 200,
            json: async () => ({
              // What this machine could set up but has not — read only by the socket, never by the
              // claim loop
              offers: [
                {
                  project: "p2",
                  key: "SB",
                  name: "Sandbox",
                  repositoryUrl: "https://github.com/owner/sandbox",
                },
              ],
              // Work policy travels with the assignment now: it describes the project, so two
              // projects on one machine can resolve differently.
              assignments: (
                opts.assignments ?? [{ project: "p1", remote: opts.assignmentRemote ?? REMOTE }]
              ).map((assignment) => ({
                ...assignment,
                ...(opts.extraAssignmentFields ?? {}),
                ...(policy ? { policy } : {}),
              })),
            }),
          }))
      )) as unknown as typeof fetch,
      createStore: (path) =>
        path === join(stateDir, "followed-pull-requests.json")
          ? followedStore
          : path.endsWith("queued-merges.json")
          ? queuedMergesStore
          : path === join(stateDir, "pushed-commits.json")
            ? pushedCommitsStore
            : memoryStore(path === join(stateDir, "kept-work.json") ? (opts.keptWork ?? "") : path.endsWith("worker.json") ? IDENTITY : path.endsWith("outbox.jsonl") ? (opts.outbox ?? "") : ""),
      createApi: () => api as unknown as ApiClient,
      createTelemetry: () => telemetry,
      // A checkout with what the gates need, unless a test says otherwise. Left to the real
      // filesystem this described a repository with no lockfile and no scripts — which since
      // BP-379 is one the worker declines to claim from, so every run test would be asserting
      // against a machine that correctly refuses to work.
      readFile:
        opts.readFile ??
        ((path: string) =>
          path.endsWith("package-lock.json")
            ? "{}"
            : path.endsWith("package.json")
              ? JSON.stringify({ scripts: { build: "tsc", test: "vitest" } })
              // Everything else still comes off the real filesystem, which is how the state
              // directory written by `stateFiles` reaches the worker.
              : existsSync(path)
                ? readFileSync(path, "utf8")
                : null),
      startHeartbeat: (heartbeatDeps) => {
        seenHeartbeat = heartbeatDeps;
        return fakeHeartbeat(bindingErrors, gatesRefused);
      },
      connectControl: (controlDeps) => {
        if (seenHeartbeat) opts.onChannels?.({ heartbeat: seenHeartbeat, control: controlDeps, config: () => localConfig?.() });
        return { close: vi.fn() };
      },
      startLocalServer: (localDeps) => {
        localConfig = localDeps.config;
        pause = () => localDeps.handlers.pause();
        opts.onStart?.({ pause, stop: () => localDeps.handlers.stop(), shutdown: () => worker.shutdown() });
        return { ready: Promise.resolve(), close: vi.fn().mockResolvedValue(undefined) };
      },
    });
    stop = () => worker.shutdown();

    const clock = vi.spyOn(Date, "now").mockImplementation(() => wallClock() + clockOffset);
    try {
      await worker.run();
    } finally {
      clock.mockRestore();
      rmSync(stateDir, { recursive: true, force: true });
    }

    return {
      api,
      posted,
      bindingErrors,
      gatesRefused,
      log,
      logError,
      codexRenewals,
      claims,
      claimed: claudeCalls.length > 0,
      everyCall,
      remoteCalls,
      pushEnvs,
      workspacePaths: claudeCalls.flat(),
      phases: posted.map((event) => event.phase),
      telemetry,
      worker,
      claudeArgs: claudeCalls[0] ?? [],
      localConfig,
      heartbeatDeps: seenHeartbeat,
      reportsBeforePreflight,
      rebinds: serverFetch.mock.calls.length,
      stagingEnvs,
      queuedMerges: () => JSON.parse(queuedMergesStore.read() || "[]") as { taskId: string }[],
      prViews,
      followed: () => JSON.parse(followedStore.read() || "[]") as Followed[],
      pushedCommits: () => JSON.parse(pushedCommitsStore.read() || "[]") as { repository: string; branch: string; commits: string[]; made: string[] }[],
    };
  }

  it("looks up the work kept for an answered question in its own state directory (BP-1268)", async () => {
    const lastQuestion = { refused: false, askedAt: "2027-01-01T10:00:00.000Z", text: "Which?", answers: [], olderLeftOut: false, runId: "run-0", workKept: true };
    const kept = { taskId: "t1", runId: "run-0", agent: "another", position: 0, commit: "", pushedCommit: "", prUrl: "", summary: "", checks: [], repaired: [], keptAt: Date.now() };
    const { api } = await runOneTask(undefined, undefined, { tasks: [{ ...CLAIMED, lastQuestion }], keptWork: JSON.stringify([kept]) });

    expect(api.comment).toHaveBeenCalledWith("p1", "t1", expect.stringContaining("its agent was changed after the question was asked"));
  });

  it("watches the pull request a run left with auto-merge armed (BP-1128)", async () => {
    const queuing: ClaimedTask = {
      ...CLAIMED,
      agent: {
        agentId: "a1",
        name: "Merges its own work",
        sequence: [
          { key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit" },
          { key: "push", kind: "step", name: "Push", deterministic: true },
          { key: "pull-request", kind: "step", name: "Pull request", deterministic: true },
          { key: "merge", kind: "step", name: "Merge", deterministic: true },
        ],
      },
    };
    const { api, queuedMerges } = await runOneTask(undefined, undefined, {
      tasks: [queuing],
      deliverable: true,
      mergeSettings: JSON.stringify({ data: { repository: { squashMergeAllowed: true, autoMergeAllowed: true } } }),
      prView: '{"state":"OPEN"}',
    });

    expect(api.comment).toHaveBeenCalledWith("p1", "t1", expect.stringContaining("auto-merge armed"));
    expect(queuedMerges()).toEqual([
      expect.objectContaining({ taskId: "t1", runId: CLAIMED.runId, prUrls: ["https://github.com/o/r/pull/1"], done: "done" }),
    ]);
  });

  it("moves a task whose queued pull request GitHub merged to done from review, asking as the pinned account (BP-1128)", async () => {
    const { api, prViews, queuedMerges } = await runOneTask(undefined, undefined, {
      queuedMerges: JSON.stringify([
        {
          projectId: "p1",
          taskId: "t9",
          taskKey: "CP-9",
          runId: "run-9",
          prUrls: ["https://github.com/x/y/pull/7"],
          review: "in_review",
          done: "done",
          queuedAt: new Date().toISOString(),
        },
      ]),
      prView: '{"state":"MERGED"}',
      stateFiles: { "github.json": JSON.stringify({ account: "owner" }) },
      gh: { token: "gho_pinned" },
    });

    expect(api.comment).toHaveBeenCalledWith("p1", "t9", "GitHub merged https://github.com/x/y/pull/7.");
    expect(api.setStatus).toHaveBeenCalledWith("p1", "t9", "done", { from: "in_review", fromRun: "run-9" });
    expect(prViews[0]?.env?.GH_TOKEN).toBe("gho_pinned");
    expect(queuedMerges()).toEqual([]);
  });

  describe("a pull request whose failed CI its agent corrects (BP-1274)", () => {
    const head = "a".repeat(40);
    const watch = (taskId: string, over: Partial<Followed> = {}): Followed => ({ projectId: "p1", taskId, taskKey: "CP-9", runId: "run-9", prUrl: "https://github.com/x/y/pull/7", head, queuedAt: "2027-01-02T10:00:00.000Z", ...over });
    const delivering: ClaimedTask = {
      ...CLAIMED,
      agent: {
        ...CLAIMED.agent,
        followUp: true,
        sequence: [
          { key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit" },
          { key: "push", kind: "step", name: "Push", deterministic: true },
          { key: "pull-request", kind: "step", name: "Pull request", deterministic: true },
        ],
      },
    };

    it("is noted with the run and the commit it was delivered at, and not asked about at once", async () => {
      const { api, followed } = await runOneTask(undefined, undefined, { tasks: [delivering], deliverable: true });
      expect(followed()).toEqual([expect.objectContaining({ projectId: "p1", taskId: "t1", runId: CLAIMED.runId, prUrl: "https://github.com/o/r/pull/1", head: "1234567812345678123456781234567812345678" })]);
      expect(api.ci).not.toHaveBeenCalled();
    });

    it("has a round started, and says so, before the next task is claimed", async () => {
      const order: string[] = [];
      const check = { name: "test", url: null, job: 7, blocks: true, cancelled: false, onBase: false };
      const { api, followed } = await runOneTask(undefined, undefined, {
        tasks: [],
        followed: JSON.stringify([watch("t9")]),
        ciAnswers: [{ state: "red", base: "main", failed: [check], round: 1, of: 2 }, { state: "started", round: 1, of: 2 }],
        onClaim: () => void order.push("claim"),
        onComment: () => void order.push("comment"),
        stateFiles: { "github.json": JSON.stringify({ account: "owner" }) },
        gh: { token: "gho_pinned" },
        answerRun: (command, args, cwd) => {
          if (!command.endsWith("/gh") || (args[0] !== "pr" && args[0] !== "api") || args[1] === "user") return undefined;
          const line = args.join(" ");
          const answer = line.includes("pulls/7")
            ? { state: "open", merged: false, head: { sha: head, ref: "cp-9/worker", repo: { full_name: "x/y" } } }
            : line.includes("actions/jobs/7")
              ? { id: 7, run_id: 3, run_attempt: 1, head_sha: head, conclusion: "failure", runner_id: 1, steps: [{}] }
              : line.includes("runs/3/jobs")
                ? { jobs: [{ id: 7, run_id: 3, head_sha: head, conclusion: "failure", runner_id: 1, steps: [{}] }] }
                : { workflow_runs: [{ id: 3, status: "completed", head_branch: "cp-9/worker", head_repository: { full_name: "x/y" } }] };
          expect(cwd).toContain("cp-wiring-run-");
          return { code: 0, stdout: JSON.stringify(answer), stderr: "", timedOut: false };
        },
      });
      expect(api.ci.mock.calls.map(([, start]) => start)).toEqual([undefined, ["job:7"]]);
      expect(api.comment).toHaveBeenCalledWith("p1", "t9", "Correction 1 of 2: CI failed on `test`.");
      expect(order[0]).toBe("comment");
      expect(followed()).toEqual([]);
    });

    it("is forgotten once its task is claimed again, and the others are not", async () => {
      const later = { checkedAt: "2999-01-01T00:00:00.000Z" };
      const { claimed, followed } = await runOneTask(undefined, undefined, { followed: JSON.stringify([watch(CLAIMED.taskId, later), watch("t9", later)]) });
      expect(claimed).toBe(true);
      expect(followed().map(({ taskId }) => taskId)).toEqual(["t9"]);
    });
  });

  // BP-1128. A merge an earlier run queued must not move the task over what this run reports
  it("forgets a merge an earlier run queued once the task is claimed again, and keeps the others", async () => {
    const watch = (taskId: string) => ({
      projectId: "p1",
      taskId,
      taskKey: "CP-1",
      prUrls: ["https://github.com/x/y/pull/7"],
      review: "in_review",
      done: "done",
      queuedAt: "2026-11-03T10:00:00.000Z",
      checkedAt: "2999-01-01T00:00:00.000Z",
    });
    const { claimed, queuedMerges } = await runOneTask(undefined, undefined, {
      queuedMerges: JSON.stringify([watch(CLAIMED.taskId), watch("t9")]),
    });

    expect(claimed).toBe(true);
    expect(queuedMerges().map((entry) => entry.taskId)).toEqual(["t9"]);
  });

  /**
   * BP-349. The executor refuses an unconfinable step, and that refusal stays where it is — it is
   * what stops an unconfined agent running. This is the other half: a machine that would refuse
   * every step must not keep taking tasks off the queue to hand them straight back, one per poll,
   * each with a board comment and a run record behind it.
   *
   * Driven through the real preflight rather than a stubbed report: the probe is left unanswered,
   * which is what a machine with no working sandbox actually looks like from here.
   */
  it("claims nothing at all when this machine's sandbox probe never ran", async () => {
    const { claims, claimed, logError } = await runOneTask(undefined, undefined, {
      sandboxBroken: true,
    });

    expect(claims).toBe(0);
    expect(claimed).toBe(false);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining("not claiming any work"));
  });

  // BP-796. A survivor of an earlier worker process carries this worker's mark, and nothing but the
  // startup reap names it — so a reap that failed leaves it live, and nothing may be claimed
  it("claims nothing when what an earlier run of this worker left could not be killed", async () => {
    const leftovers = { answer: "a process an earlier run of this worker confined may still be running: cannot kill process 42", calls: [] };
    const { claims, claimed, logError } = await runOneTask(undefined, undefined, { leftovers });

    expect(claims).toBe(0);
    expect(claimed).toBe(false);
    expect(logError).toHaveBeenCalledWith(`not claiming any work: ${leftovers.answer}`);
    expect(logError).toHaveBeenCalledWith(`preflight: sandbox: ${leftovers.answer}`);
  });

  it("says it is the leftovers that block it, even when preflight itself could not run", async () => {
    const leftovers = { answer: "a process an earlier run of this worker confined may still be running: cannot kill process 42", calls: [] };
    const { claims, logError } = await runOneTask(undefined, undefined, { leftovers, preflightThrows: true });

    expect(claims).toBe(0);
    expect(logError).toHaveBeenCalledWith(`not claiming any work: ${leftovers.answer}`);
  });

  it("puts the leftovers on the sandbox row it reports when preflight could not run either", async () => {
    const leftovers = { answer: "a process an earlier run of this worker confined may still be running: cannot kill process 42", calls: [] };
    const { heartbeatDeps } = await runOneTask(undefined, undefined, { leftovers, preflightThrows: true });

    expect(heartbeatDeps?.preflight?.()).toEqual({
      ok: false,
      account: "",
      checks: [{ name: "sandbox", ok: false, detail: leftovers.answer }],
    });
  });

  it("clears the block once a retried reap succeeds, without a restart", async () => {
    const failure = "a process an earlier run of this worker confined may still be running: the reaper did not answer within 5s";
    const leftovers = { answer: [failure, ""], calls: [] as { stateDir: string; runnerCallsBefore: number }[] };
    const { claimed, log, logError } = await runOneTask(undefined, undefined, { leftovers });

    expect(leftovers.calls).toHaveLength(2);
    expect(logError).toHaveBeenCalledWith(`preflight: sandbox: ${failure}`);
    expect(log).toHaveBeenCalledWith("what an earlier run of this worker left behind is gone; claiming again");
    expect(claimed).toBe(true);
  });

  it("keeps retrying while the reap keeps failing, and claims nothing", async () => {
    const leftovers = { answer: "cannot kill process 42", calls: [] as { stateDir: string; runnerCallsBefore: number }[] };
    const { claims } = await runOneTask(undefined, undefined, { leftovers, passes: 3 });

    expect(claims).toBe(0);
    expect(leftovers.calls.length).toBeGreaterThanOrEqual(3);
  });

  it("reaps this worker's leftovers before preflight's probe runs, and then claims", async () => {
    const leftovers = { answer: "", calls: [] as { stateDir: string; runnerCallsBefore: number }[] };
    const { claimed } = await runOneTask(undefined, undefined, { leftovers });

    expect(leftovers.calls).toEqual([{ stateDir: expect.any(String), runnerCallsBefore: 0 }]);
    expect(claimed).toBe(true);
  });

  // BP-733. Without the tool the step is refused as a machine fault and the task released with its
  // attempt refunded — so a worker still claiming would take the same task on every poll, and for
  // npm run the whole paid Implement step before the build gate refused it.
  it("claims nothing at all when preflight found no claude", async () => {
    const { claims, claimed, logError, claudeArgs } = await runOneTask(undefined, undefined, {
      unresolvedTools: ["claude"],
    });

    expect(claims).toBe(0);
    expect(claimed).toBe(false);
    expect(claudeArgs).toEqual([]);
    expect(logError).toHaveBeenCalledWith(
      "not claiming any work: claude could not be found on this machine, and no task can run without it or a signed-in Codex"
    );
  });

  // BP-1125. A step on Codex never runs claude, so a machine signed in to Codex alone takes work, and
  // the server, told only Codex, offers it nothing that would need claude.
  describe("a machine with a signed-in Codex and no claude it can run", () => {
    const SIGNED_OUT = { code: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: "", timedOut: false };
    const SIGNED_IN = { code: 0, stdout: JSON.stringify({ loggedIn: true, email: "a@b.c" }), stderr: "", timedOut: false };
    const row = (report: ReturnType<NonNullable<HeartbeatDeps["preflight"]>>) =>
      report?.checks.find((check) => check.name === "claude");
    const codexHomes: string[] = [];
    afterAll(() => codexHomes.forEach((home) => rmSync(home, { recursive: true, force: true })));
    const signedInCodex = () => {
      const home = mkdtempSync(join(tmpdir(), "cp-wiring-codex-"));
      codexHomes.push(home);
      writeFileSync(join(home, "codex"), "", { mode: 0o755 });
      writeFileSync(join(home, "auth.json"), "{}");
      return home;
    };

    it("sweeps at boot what a killed worker left in the temp folder, the login copies and the skills", async () => {
      const tmp = mkdtempSync(join(tmpdir(), "cp-wiring-sweep-"));
      codexHomes.push(tmp);
      const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
      const live = `cp-skills-${process.pid}-live`;
      for (const name of [`cp-skills-${dead}-aaaa`, `cp-codex-${dead}-bbbb`, live]) mkdirSync(join(tmp, name));
      vi.stubEnv("TMPDIR", tmp);
      try {
        await runOneTask(undefined, undefined, { tasks: [] });
      } finally {
        vi.unstubAllEnvs();
      }

      expect(readdirSync(tmp).filter((name) => /^cp-(skills|codex)-/.test(name))).toEqual([live]);
    });

    it("claims with claude missing, telling the server it runs Codex and not Claude Code", async () => {
      const { claims, logError, heartbeatDeps } = await runOneTask(undefined, undefined, {
        unresolvedTools: ["claude"],
        codexHome: signedInCodex(),
        tasks: [],
      });

      expect(claims).toBeGreaterThan(0);
      expect(logError).not.toHaveBeenCalledWith(expect.stringContaining("not claiming any work"));
      expect(capabilities()).toContain("agent-codex");
      expect(capabilities()).not.toContain("agent-claude");
      const report = heartbeatDeps?.preflight?.();
      expect(row(report)).toEqual({
        name: "claude",
        ok: true,
        warn: true,
        detail: `${CLAUDE_MISSING}; this machine takes no task whose agent runs on Claude Code`,
      });
    });

    it("claims with claude signed out, and offers Claude Code again once it signs in", async () => {
      const { claims, logError, log } = await runOneTask(undefined, undefined, {
        claudeAuth: (nth) => (nth < 2 ? SIGNED_OUT : SIGNED_IN),
        codexHome: signedInCodex(),
        tasks: [],
        passes: 3,
      });

      expect(claims).toBeGreaterThanOrEqual(3);
      expect(logError).not.toHaveBeenCalledWith(expect.stringContaining("not claiming any work"));
      expect(log).toHaveBeenCalledWith("claude is signed in again");
      expect(capabilities()).toEqual(expect.arrayContaining(["agent-claude", "agent-codex"]));
    });

    it("goes on claiming after a run finds claude's session gone, offered Codex alone", async () => {
      const stdout = JSON.stringify({ type: "result", is_error: true, total_cost_usd: 0, result: "Not logged in · Please run /login" });
      const { api, claims } = await runOneTask(undefined, undefined, {
        claudeAuth: (nth) => (nth === 0 ? SIGNED_IN : SIGNED_OUT),
        agentResult: () => ({ code: 1, stdout, stderr: "", timedOut: false }),
        codexHome: signedInCodex(),
        tasks: [CLAIMED],
        passes: 3,
      });

      expect(api.release).toHaveBeenCalledTimes(1);
      expect(claims).toBeGreaterThan(1);
      expect(capabilities()).toContain("agent-codex");
      expect(capabilities()).not.toContain("agent-claude");
    });

    it("takes work once Codex is signed in, with no restart", async () => {
      const { claims, logError, log } = await runOneTask(undefined, undefined, {
        unresolvedTools: ["claude"],
        codexHome: signedInCodex(),
        // Preflight's answer, then the first pass's
        codexLogin: (nth) => (nth < 2 ? { code: 1, stdout: "", stderr: "Not logged in", timedOut: false } : { code: 0, stdout: "Logged in using ChatGPT", stderr: "", timedOut: false }),
        tasks: [],
        passes: 3,
      });

      expect(logError).toHaveBeenCalledWith(
        "not claiming any work: claude could not be found on this machine, and no task can run without it or a signed-in Codex"
      );
      expect(log).toHaveBeenCalledWith("codex is signed in: taking the tasks that run on Codex");
      expect(claims).toBeGreaterThan(0);
      expect(capabilities()).toContain("agent-codex");
    });

    // The hold BP-1077 puts on a login `auth status` still calls good, which only a run can see
    it("goes on claiming through the hold on a login claude's own status still calls good, offered Codex alone", async () => {
      const refused = JSON.stringify({ type: "result", is_error: true, total_cost_usd: 0, result: "Not logged in · Please run /login" });
      const { api, claims, logError, heartbeatDeps } = await runOneTask(undefined, undefined, {
        claudeAuth: () => SIGNED_IN,
        agentResult: () => ({ code: 1, stdout: refused, stderr: "", timedOut: false }),
        codexHome: signedInCodex(),
        tasks: [CLAIMED],
        passes: 3,
      });

      expect(api.release).toHaveBeenCalledTimes(1);
      expect(claims).toBeGreaterThan(1);
      expect(logError).not.toHaveBeenCalledWith(expect.stringContaining("not claiming any work"));
      expect(capabilities()).toContain("agent-codex");
      expect(capabilities()).not.toContain("agent-claude");
      expect(row(heartbeatDeps?.preflight?.())).toEqual({
        name: "claude",
        ok: true,
        warn: true,
        detail: `${CLAUDE_LOGIN_REFUSED}; this machine takes no task whose agent runs on Claude Code`,
      });
    });

    it("goes on claiming through a Claude usage limit, offered Codex alone", async () => {
      const limited = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } });
      const { api, claims, logError, heartbeatDeps } = await runOneTask(undefined, undefined, {
        claudeAuth: () => SIGNED_IN,
        agentResult: () => ({ code: 1, stdout: limited, stderr: "", timedOut: false }),
        codexHome: signedInCodex(),
        tasks: [CLAIMED],
        passes: 3,
      });

      expect(api.release).toHaveBeenCalledTimes(1);
      expect(claims).toBeGreaterThan(1);
      expect(logError).not.toHaveBeenCalledWith(expect.stringContaining("not claiming any work"));
      expect(capabilities()).toContain("agent-codex");
      expect(capabilities()).not.toContain("agent-claude");
      expect(row(heartbeatDeps?.preflight?.())).toMatchObject({ ok: true, warn: true, detail: expect.stringContaining(CLAUDE_LIMIT_REACHED) });
    });

    // BP-1316. A poll every ten minutes: Claude Code reaches its limit on the first and is back at 40
    describe("a codex that is away while claude is at its limit", () => {
      async function awayFrom(minuteGone: number, minuteBack: number, { home = signedInCodex(), goneAgain = Infinity } = {}) {
        const resetsAt = Math.round(Date.now() / 1000) + 35 * 60;
        const limited = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } });
        const offeredAt: number[] = [];
        const askedAt: number[] = [];
        let minute = 0;
        await runOneTask(undefined, undefined, {
          claudeAuth: () => SIGNED_IN,
          agentResult: () => ({ code: 1, stdout: limited, stderr: "", timedOut: false }),
          answerRun: (command, args) => {
            if (args[0] !== "-lc" || args[1] !== "command -v codex") return undefined;
            askedAt.push(minute);
            return existsSync(join(home, "codex")) ? undefined : { code: 1, stdout: "", stderr: "", timedOut: false };
          },
          codexHome: home,
          tasks: [CLAIMED],
          passes: 11,
          clockJumpOnSleepMs: 10 * 60_000,
          onSleep: () => {
            if (capabilities().includes("agent-codex")) offeredAt.push(minute);
            minute += 10;
            if (minute === minuteGone || minute === goneAgain) rmSync(join(home, "codex"));
            if (minute === minuteBack) writeFileSync(join(home, "codex"), "", { mode: 0o755 });
          },
        });
        return { offeredAt, askedAt };
      }

      it("is used again without a restart when it was missing on the last poll before claude came back", async () => {
        const { offeredAt } = await awayFrom(30, 40);

        expect(offeredAt).toEqual([0, 10, 20, 50, 60, 70, 80, 90, 100]);
      });

      it("is asked for every 15 minutes and not on every poll when it was removed for good", async () => {
        const { offeredAt, askedAt } = await awayFrom(30, Infinity);

        expect(offeredAt).toEqual([0, 10, 20]);
        expect(askedAt).toEqual([0, 30, 50, 70, 90]);
      });

      it("is not asked for on and on once it was found again", async () => {
        const { offeredAt, askedAt } = await awayFrom(30, 40, { goneAgain: 70 });

        expect(offeredAt).toEqual([0, 10, 20, 50, 60]);
        expect(askedAt).toEqual([0, 30, 50]);
      });

      it("is never asked for once claude is back on a machine that never had it", async () => {
        const home = signedInCodex();
        rmSync(join(home, "codex"));
        const { offeredAt, askedAt } = await awayFrom(Infinity, Infinity, { home });

        expect(offeredAt).toEqual([]);
        // Twice at 0: preflight, and the poll right after the run that met the limit
        expect(askedAt).toEqual([0, 0, 10, 20, 30]);
      });
    });

    it("stops claiming once Codex is signed out as well, and says claude is why", async () => {
      const home = signedInCodex();
      const { claims, logError, heartbeatDeps } = await runOneTask(undefined, undefined, {
        unresolvedTools: ["claude"],
        codexHome: home,
        tasks: [],
        passes: 3,
        onSleep: () => rmSync(join(home, "auth.json"), { force: true }),
      });

      expect(claims).toBe(1);
      expect(logError).toHaveBeenCalledWith(
        "not claiming any work: claude could not be found on this machine, and no task can run without it or a signed-in Codex"
      );
      expect(row(heartbeatDeps?.preflight?.())).toEqual({ name: "claude", ok: false, stopsClaims: true, detail: CLAUDE_MISSING });
    });
  });

  // BP-1095. `codex login status` reads the file and asks nobody, so only a run finds a login that ended
  describe("a codex nothing can run on for now", () => {
    const homes: string[] = [];
    afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));
    const signedInCodex = () => {
      const home = mkdtempSync(join(tmpdir(), "cp-wiring-codex-"));
      homes.push(home);
      writeFileSync(join(home, "codex"), "", { mode: 0o755 });
      writeFileSync(join(home, "auth.json"), "{}");
      return home;
    };
    const ended = (before: object[] = []) => ({
      code: 1,
      stdout: [
        ...before,
        { type: "turn.failed", error: { message: "Your access token could not be refreshed. Please log out and sign in again." } },
      ].map((event) => `${JSON.stringify(event)}\n`).join(""),
      stderr: "",
      timedOut: false,
    });
    const ON_CODEX: ClaimedTask = {
      ...CLAIMED,
      agent: {
        ...CLAIMED.agent!,
        sequence: [{ key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit", provider: "codex", model: "gpt-x" }],
      },
    };
    const codexRow = (deps: HeartbeatDeps | undefined) => deps?.preflight?.()?.checks.find((check) => check.name === "codex");

    it("takes no Codex task for a while, goes on with Claude Code, and says why on the board", async () => {
      const { api, claims, heartbeatDeps } = await runOneTask(undefined, undefined, {
        codexHome: signedInCodex(),
        codexResult: () => ended(),
        tasks: [ON_CODEX],
        passes: 3,
      });

      expect(api.release).toHaveBeenCalledTimes(1);
      expect(claims).toBeGreaterThan(1);
      expect(capabilities()).toContain("agent-claude");
      expect(capabilities()).not.toContain("agent-codex");
      expect(codexRow(heartbeatDeps)).toMatchObject({ ok: true, warn: true, detail: expect.stringContaining(CODEX_LOGIN_NOT_RENEWED) });
    });

    it("takes no Codex task once a run finds that it does not start inside the sandbox", async () => {
      const started = { code: 0, stdout: "codex-cli\n", stderr: "", timedOut: false };
      const not = { code: 71, stdout: "", stderr: "sandbox-exec: no\n", timedOut: false };
      const { api, claims, heartbeatDeps } = await runOneTask(undefined, undefined, {
        codexHome: signedInCodex(),
        startProbe: { cli: "codex", answer: (nth) => (nth === 0 ? started : not) },
        codexResult: () => not,
        tasks: [ON_CODEX],
        passes: 3,
      });

      expect(api.release).toHaveBeenCalledTimes(1);
      expect(api.release.mock.calls[0]).not.toContainEqual({ refund: false });
      expect(claims).toBeGreaterThan(1);
      expect(capabilities()).not.toContain("agent-codex");
      expect(codexRow(heartbeatDeps)).toMatchObject({ ok: true, warn: true, detail: expect.stringContaining("codex does not start inside this worker's sandbox: sandbox-exec: no. ") });
    });

    it("asks whether it starts before it takes a Codex task again, and takes one once it does", async () => {
      const started = { code: 0, stdout: "codex-cli\n", stderr: "", timedOut: false };
      const not = { code: 71, stdout: "", stderr: "sandbox-exec: no\n", timedOut: false };
      const offered: boolean[] = [];
      const { api } = await runOneTask(undefined, undefined, {
        codexHome: signedInCodex(),
        // At startup, after the run, and as each hold ends
        startProbe: { cli: "codex", answer: (nth) => [started, not, not, started][nth] ?? started },
        codexResult: () => not,
        tasks: [ON_CODEX],
        passes: 4,
        clockJumpOnSleepMs: 16 * 60_000,
        onSleep: () => offered.push(capabilities().includes("agent-codex")),
      });

      expect(offered).toEqual([false, false, true, true]);
      expect(api.release).toHaveBeenCalledTimes(1);
      expect(api.comment).toHaveBeenCalledTimes(1);
    });

    describe("asked again while it does not start", () => {
      const started = { code: 0, stdout: "codex-cli\n", stderr: "", timedOut: false };
      const not = { code: 71, stdout: "", stderr: "sandbox-exec: no\n", timedOut: false };

      // A pass every ten minutes; it started at startup, and then not before `repairedAt`
      async function asked(repairedAt: number, passes: number, opts: object) {
        let minute = 0;
        const asks: number[] = [];
        const offeredAt: number[] = [];
        const { api } = await runOneTask(undefined, undefined, {
          codexHome: signedInCodex(),
          startProbe: { cli: "codex", answer: (nth) => (asks.push(minute), nth === 0 || minute >= repairedAt ? started : not) },
          codexResult: () => not,
          tasks: [ON_CODEX],
          passes,
          clockJumpOnSleepMs: 10 * 60_000,
          onSleep: () => {
            if (capabilities().includes("agent-codex")) offeredAt.push(minute);
            minute += 10;
          },
          ...opts,
        });
        return { asks, offeredAt, api };
      }

      it("is asked when its 15 minutes are up and not on every poll", async () => {
        const { asks, offeredAt } = await asked(Infinity, 6, {});

        expect(asks).toEqual([0, 0, 20, 40]);
        expect(offeredAt).toEqual([]);
      });

      it("is found once repaired, though Claude Code could not run for a part of that time", async () => {
        const limited = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: Math.round(Date.now() / 1000) + 35 * 60 } });
        const { asks, offeredAt, api } = await asked(50, 8, {
          tasks: [ON_CODEX, CLAIMED],
          agentResult: () => ({ code: 1, stdout: `${limited}\n`, stderr: "", timedOut: false }),
        });

        expect(api.release).toHaveBeenCalledTimes(2);
        expect(asks).toEqual([0, 0, 20, 40, 60]);
        expect(offeredAt).toEqual([60, 70]);
      });

      it("is found where it was installed anew, on a machine with nothing but Codex", async () => {
        const [home, elsewhere] = [signedInCodex(), signedInCodex()];
        const offeredAt: number[] = [];
        let minute = 0;
        const opts = {
          unresolvedTools: ["claude"],
          codexHome: home,
          startProbe: { cli: "codex" as const, answer: (nth: number, path: string) => (nth === 0 || path.startsWith(elsewhere) ? started : not) },
          codexResult: () => not,
          tasks: [ON_CODEX],
          passes: 4,
          clockJumpOnSleepMs: 10 * 60_000,
          onSleep: () => {
            if (capabilities().includes("agent-codex")) offeredAt.push(minute);
            minute += 10;
            if (minute !== 10) return;
            rmSync(join(home, "codex"));
            opts.codexHome = elsewhere;
          },
        };
        await runOneTask(undefined, undefined, opts);

        expect(offeredAt).toEqual([20, 30]);
      });
    });

    const LIMIT = { ...ended(), stdout: `${JSON.stringify({ type: "turn.failed", error: { message: "You’ve hit your usage limit." } })}\n` };

    it("does not run into a usage limit again at once: no Codex task is asked for after the first", async () => {
      const offered: boolean[] = [];
      const { api, heartbeatDeps, logError } = await runOneTask(undefined, undefined, {
        codexHome: signedInCodex(),
        codexResult: () => (offered.push(capabilities().includes("agent-codex")), LIMIT),
        tasks: [ON_CODEX],
        passes: 2,
      });

      expect(offered).toEqual([true]);
      expect(api.release).toHaveBeenCalledTimes(1);
      expect(capabilities()).not.toContain("agent-codex");
      expect(codexRow(heartbeatDeps)).toMatchObject({ detail: expect.stringContaining(CODEX_LIMIT_REACHED) });
      expect(logError).toHaveBeenCalledWith(expect.stringContaining(CODEX_LIMIT_REACHED));
    });

    it("holds Codex while this machine has more skills than it can be kept from, and finds them gone when 15 minutes are up", async () => {
      const home = mkdtempSync(join(tmpdir(), "cp-wiring-home-"));
      homes.push(home);
      for (let n = 0; n < 250; n += 1) {
        const skill = join(home, ".agents/skills", `${"x".repeat(200)}${n}`);
        mkdirSync(skill, { recursive: true });
        writeFileSync(join(skill, "SKILL.md"), "");
      }
      vi.stubEnv("HOME", home);
      // The board hands out a Codex task only while this machine says that it takes them
      const tasks: (ClaimedTask | null)[] = [];
      let minute = 0;
      const claimedAt: number[] = [];
      const ranAt: number[] = [];
      try {
        const { api, logError } = await runOneTask(undefined, undefined, {
          codexHome: signedInCodex(),
          codexResult: () => (ranAt.push(minute), LIMIT),
          tasks: tasks as ClaimedTask[],
          onClaim: () => {
            const takes = capabilities().includes("agent-codex") && claimedAt.length < 10;
            if (takes) claimedAt.push(minute);
            tasks.push(takes ? ON_CODEX : null);
          },
          passes: 6,
          clockJumpOnSleepMs: 10 * 60_000,
          onSleep: () => {
            minute += 10;
            if (minute === 30) rmSync(join(home, ".agents"), { recursive: true });
          },
        });

        expect({ claimedAt, ranAt }).toEqual({ claimedAt: [0, 20, 40], ranAt: [40] });
        expect(api.release).toHaveBeenCalledTimes(3);
        expect(logError).toHaveBeenCalledWith(expect.stringMatching(/^taking no task that runs on Codex for up to 15 minutes: codex cannot be kept from the skills on this machine: /));
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("holds Codex for a limit a review ran into", async () => {
      const review = { key: "review", kind: "gate" as const, name: "Reviewed", gateKind: "review", params: { provider: "codex", model: "gpt-x" } };
      const { api, codexRenewals } = await runOneTask(undefined, undefined, {
        codexHome: signedInCodex(),
        codexResult: () => LIMIT,
        deliverable: true,
        tasks: [{ ...CLAIMED, agent: { ...CLAIMED.agent!, sequence: [CLAIMED.agent!.sequence[0], review] } }],
        passes: 2,
      });

      expect(codexRenewals).toBe(1);
      expect(api.release).toHaveBeenCalledTimes(1);
      expect(capabilities()).not.toContain("agent-codex");
    });

    it("says why a machine with nothing but Codex takes no work", async () => {
      const { logError } = await runOneTask(undefined, undefined, {
        unresolvedTools: ["claude"],
        codexHome: signedInCodex(),
        codexResult: () => LIMIT,
        tasks: [ON_CODEX],
        passes: 3,
      });

      expect(logError).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^not claiming any work: .*${CODEX_LIMIT_REACHED}`)));
    });

    it("takes Codex tasks again as soon as somebody signs in", async () => {
      const home = signedInCodex();
      const { heartbeatDeps } = await runOneTask(undefined, undefined, {
        codexHome: home,
        codexResult: () => ended(),
        tasks: [ON_CODEX],
        passes: 3,
        onSleep: () => utimesSync(join(home, "auth.json"), new Date(2000, 1, 1), new Date(2000, 1, 1)),
      });

      expect(capabilities()).toContain("agent-codex");
      expect(codexRow(heartbeatDeps)).not.toHaveProperty("warn");
    });

    it("lets a run through once the time is up", async () => {
      const offered: boolean[] = [];
      await runOneTask(undefined, undefined, {
        codexHome: signedInCodex(),
        codexResult: () => ended(),
        tasks: [ON_CODEX],
        passes: 2,
        clockJumpOnSleepMs: 16 * 60_000,
        onSleep: () => offered.push(capabilities().includes("agent-codex")),
      });

      expect(offered[0]).toBe(true);
    });

    it("gives a task back once for a login that ran out on the way, holding nothing, and then counts it", async () => {
      const working = { type: "item.started", item: { id: "c", type: "command_execution", command: "ls" } };
      const { api, codexRenewals } = await runOneTask(undefined, undefined, {
        codexHome: signedInCodex(),
        codexResult: () => ended([working]),
        tasks: [ON_CODEX, ON_CODEX],
        passes: 3,
      });

      expect(vi.mocked(api.release).mock.calls.map((call) => call[2]?.refund !== false)).toEqual([true, false]);
      expect(capabilities()).toContain("agent-codex");
      expect(codexRenewals).toBe(2);
    });
  });

  // BP-1077. Each attempt is refunded, so a worker still claiming would take the same task on every
  // poll for as long as nobody signs in, a run record each time
  describe("a claude that is not signed in", () => {
    const SIGNED_OUT = { code: 1, stdout: JSON.stringify({ loggedIn: false }), stderr: "", timedOut: false };
    const SIGNED_IN = { code: 0, stdout: JSON.stringify({ loggedIn: true, email: "a@b.c" }), stderr: "", timedOut: false };
    const row = (report: ReturnType<NonNullable<HeartbeatDeps["preflight"]>>) =>
      report?.checks.find((check) => check.name === "claude");

    it("claims nothing, and takes work again once it is signed in, without a restart", async () => {
      const { claims, claimed, logError, log, heartbeatDeps } = await runOneTask(undefined, undefined, {
        // Preflight's answer and the first pass's, then the second pass finds the login
        claudeAuth: (nth) => (nth < 2 ? SIGNED_OUT : SIGNED_IN),
        passes: 3,
      });

      expect(logError).toHaveBeenCalledWith(`not claiming any work: ${CLAUDE_SIGNED_OUT}`);
      expect(log).toHaveBeenCalledWith("claude is signed in again");
      expect(claims).toBeGreaterThan(0);
      expect(claimed).toBe(true);
      expect(row(heartbeatDeps?.preflight?.())).toMatchObject({ ok: true });
      expect(capabilities()).toContain("agent-claude");
    });

    it("shows the operator the reason while it stays that way", async () => {
      const { claims, heartbeatDeps } = await runOneTask(undefined, undefined, {
        claudeAuth: () => SIGNED_OUT,
        passes: 2,
      });

      expect(claims).toBe(0);
      expect(row(heartbeatDeps?.preflight?.())).toEqual({ name: "claude", ok: false, stopsClaims: true, detail: CLAUDE_SIGNED_OUT });
    });

    it("hands the task back unspent and stops claiming when a run finds the session gone", async () => {
      const stdout = JSON.stringify({ type: "result", is_error: true, total_cost_usd: 0, result: "Not logged in · Please run /login" });
      const { api, claims, logError, heartbeatDeps } = await runOneTask(undefined, undefined, {
        // Green at startup; signed out by the time the run has failed
        claudeAuth: (nth) => (nth === 0 ? SIGNED_IN : SIGNED_OUT),
        agentResult: () => ({ code: 1, stdout, stderr: "", timedOut: false }),
        tasks: [CLAIMED, CLAIMED],
        passes: 3,
      });

      expect(claims).toBe(1);
      expect(api.release).toHaveBeenCalledTimes(1);
      expect(api.release.mock.calls[0]).not.toContainEqual({ refund: false });
      expect(api.comment).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.stringContaining(CLAUDE_SIGNED_OUT)
      );
      expect(logError).toHaveBeenCalledWith(`not claiming any work: ${CLAUDE_SIGNED_OUT}`);
      expect(row(heartbeatDeps?.preflight?.())).toMatchObject({ ok: false });
    });

    // BP-1309: what `auth status` and `--version` answer outside the sandbox says nothing of this
    describe("a CLI that does not start inside the sandbox", () => {
      const NOT_STARTING = { code: 71, stdout: "", stderr: "sandbox-exec: execvp() of '/opt/homebrew/bin/claude' failed: No such file or directory\n", timedOut: false };
      const STARTING = { code: 0, stdout: "2.1.358 (Claude Code)\n", stderr: "", timedOut: false };
      const REASON = "claude does not start inside this worker's sandbox: sandbox-exec: execvp() of '/opt/homebrew/bin/claude' failed: No such file or directory (this check keeps ~/.claude and the Keychain shut)";
      const homes: string[] = [];
      afterAll(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));
      const signedInCodex = () => {
        const home = mkdtempSync(join(tmpdir(), "cp-codex-"));
        homes.push(home);
        writeFileSync(join(home, "auth.json"), "{}");
        writeFileSync(join(home, "codex"), "");
        return home;
      };

      it("claims nothing and says why, and takes work once it starts, without a restart", async () => {
        const blocked = await runOneTask(undefined, undefined, { startProbe: { cli: "claude", answer: () => NOT_STARTING }, passes: 2 });

        expect(blocked.claims).toBe(0);
        expect(blocked.logError).toHaveBeenCalledWith(`not claiming any work: ${REASON}`);
        expect(row(blocked.heartbeatDeps?.preflight?.())).toEqual({ name: "claude", ok: false, stopsClaims: true, detail: REASON });

        const fixed = await runOneTask(undefined, undefined, { startProbe: { cli: "claude", answer: (nth) => (nth < 2 ? NOT_STARTING : STARTING) }, passes: 3 });

        expect(fixed.claimed).toBe(true);
        expect(fixed.log).toHaveBeenCalledWith("claude starts inside the sandbox again");
        expect(row(fixed.heartbeatDeps?.preflight?.())).toMatchObject({ ok: true });
      });

      it("still takes the tasks that run on Codex, offered those alone", async () => {
        const { claims, heartbeatDeps } = await runOneTask(undefined, undefined, {
          codexHome: signedInCodex(),
          startProbe: { cli: "claude", answer: () => NOT_STARTING },
          tasks: [],
          passes: 2,
        });

        expect(claims).toBeGreaterThan(0);
        expect(capabilities()).toContain("agent-codex");
        expect(capabilities()).not.toContain("agent-claude");
        expect(row(heartbeatDeps?.preflight?.())).toMatchObject({ ok: true, warn: true, detail: expect.stringContaining(REASON) });
      });

      it("goes on with Claude Code when it is Codex that does not start", async () => {
        const { claims, heartbeatDeps } = await runOneTask(undefined, undefined, {
          codexHome: signedInCodex(),
          startProbe: { cli: "codex", answer: () => NOT_STARTING },
          tasks: [],
          passes: 2,
        });

        expect(claims).toBeGreaterThan(0);
        expect(capabilities()).toContain("agent-claude");
        expect(capabilities()).not.toContain("agent-codex");
        expect(heartbeatDeps?.preflight?.()?.checks.find((check) => check.name === "codex")).toMatchObject({
          ok: true,
          warn: true,
          detail: expect.stringContaining("codex does not start inside this worker's sandbox"),
        });
      });

      it("hands a task back unspent when a run finds it so, and asks for no more until it starts", async () => {
        const starts = { working: true };
        const { api, claims, heartbeatDeps } = await runOneTask(undefined, undefined, {
          startProbe: { cli: "claude", answer: () => (starts.working ? STARTING : NOT_STARTING) },
          agentResult: () => ((starts.working = false), NOT_STARTING),
          tasks: [CLAIMED, CLAIMED],
          passes: 3,
        });

        expect(claims).toBe(1);
        expect(api.release).toHaveBeenCalledTimes(1);
        expect(api.release.mock.calls[0]).not.toContainEqual({ refund: false });
        expect(api.comment).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.stringContaining(REASON));
        expect(row(heartbeatDeps?.preflight?.())).toMatchObject({ ok: false, stopsClaims: true, detail: REASON });
      });

      it("charges an agent that only says so: the CLI starts, whatever the run printed and exited with", async () => {
        const { api, claims, heartbeatDeps } = await runOneTask(undefined, undefined, {
          startProbe: { cli: "claude", answer: () => STARTING },
          agentResult: () => NOT_STARTING,
          tasks: [CLAIMED, CLAIMED],
          passes: 3,
        });

        expect(claims).toBeGreaterThan(1);
        expect(api.release).toHaveBeenCalledTimes(2);
        for (const call of api.release.mock.calls) expect(call).toContainEqual({ refund: false });
        expect(row(heartbeatDeps?.preflight?.())).toMatchObject({ ok: true });
      });
    });

    describe("a login that `auth status` still calls good", () => {
      const REFUSED = {
        code: 1,
        stdout: JSON.stringify({
          type: "result",
          is_error: true,
          total_cost_usd: 0,
          result: "Failed to authenticate: OAuth session expired and could not be refreshed",
        }),
        stderr: "",
        timedOut: false,
      };
      const twoTasks = { claudeAuth: () => SIGNED_IN, agentResult: () => REFUSED, tasks: [CLAIMED, CLAIMED], passes: 4 };
      const AFTER_THE_HOLD = 16 * 60_000;

      it("holds claims though claude says it is signed in, and says why", async () => {
        const { api, heartbeatDeps, logError, log } = await runOneTask(undefined, undefined, twoTasks);

        expect(api.release).toHaveBeenCalledTimes(1);
        expect(logError).toHaveBeenCalledWith(`not claiming any work: ${CLAUDE_LOGIN_REFUSED}`);
        expect(row(heartbeatDeps?.preflight?.())).toMatchObject({ ok: false, stopsClaims: true, detail: CLAUDE_LOGIN_REFUSED });
        expect(log).not.toHaveBeenCalledWith("claude is signed in again");
      });

      it("refunds a login that ran out on the way once per task, and holds nothing for it", async () => {
        const ranOut = JSON.stringify({ ...JSON.parse(REFUSED.stdout), total_cost_usd: 0.01, api_error_status: 401 });
        const { api, heartbeatDeps } = await runOneTask(undefined, undefined, {
          ...twoTasks,
          agentResult: () => ({ ...REFUSED, stdout: ranOut }),
          tasks: [CLAIMED, CLAIMED, { ...CLAIMED, taskId: "t2", runId: "run-of-t2" }],
          passes: 6,
        });

        const refunds = vi.mocked(api.release).mock.calls.map(([, , opts]) => (opts as { refund?: boolean } | undefined)?.refund !== false);
        expect(refunds).toEqual([true, false, true]);
        expect(row(heartbeatDeps?.preflight?.())).toMatchObject({ ok: true });
      });

      it("lets one run through once the hold is up, and takes work again when that run is not refused", async () => {
        let runs = 0;
        const { api, heartbeatDeps } = await runOneTask(undefined, undefined, {
          ...twoTasks,
          agentResult: () => (runs++ === 0 ? REFUSED : undefined),
          clockJumpOnSleepMs: AFTER_THE_HOLD,
        });

        expect(runs).toBe(2);
        expect(api.release).toHaveBeenCalledTimes(1);
        expect(row(heartbeatDeps?.preflight?.())).toMatchObject({ ok: true });
      });

      it("holds again when that run is refused too", async () => {
        const { api, heartbeatDeps } = await runOneTask(undefined, undefined, {
          ...twoTasks,
          tasks: [CLAIMED, CLAIMED, CLAIMED],
          clockJumpOnSleepMs: AFTER_THE_HOLD,
          passes: 2,
        });

        expect(api.release).toHaveBeenCalledTimes(2);
        expect(row(heartbeatDeps?.preflight?.())).toMatchObject({ ok: false, detail: CLAUDE_LOGIN_REFUSED });
      });

      // Preflight's row is green on "could not determine" for a CLI that gives no parseable answer,
      // and a run can still be refused. Waiting for an answer would hold that machine for ever.
      it("lifts the hold whatever `auth status` answers", async () => {
        const NO_ANSWER = { code: 0, stdout: "A new version is available\n", stderr: "", timedOut: false };
        const { api } = await runOneTask(undefined, undefined, {
          claudeAuth: () => NO_ANSWER,
          agentResult: () => REFUSED,
          tasks: [CLAIMED, CLAIMED],
          clockJumpOnSleepMs: AFTER_THE_HOLD,
          passes: 3,
        });

        expect(api.release).toHaveBeenCalledTimes(2);
      });
    });

    describe("a usage limit", () => {
      const limited = (resetsAt?: number) => ({
        code: 1,
        stdout: `${JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt } })}\n`,
        stderr: "",
        timedOut: false,
      });
      const REVIEW_LIMITED = {
        code: 1,
        stdout: JSON.stringify({ type: "result", is_error: true, api_error_status: 429, result: "You've hit your 5-hour limit · resets 9:57pm (Europe/Warsaw)", total_cost_usd: 0 }),
        stderr: "",
        timedOut: false,
      };
      const inMinutes = (minutes: number) => Math.round(Date.now() / 1000) + minutes * 60;
      const queue = { claudeAuth: () => SIGNED_IN, tasks: [CLAIMED, CLAIMED, CLAIMED, CLAIMED] };

      it("is run into once, and then this machine asks for no work and says why", async () => {
        const { api, claims, heartbeatDeps, logError } = await runOneTask(undefined, undefined, {
          ...queue,
          agentResult: () => limited(),
          passes: 3,
        });

        expect(claims).toBe(1);
        expect(api.release).toHaveBeenCalledTimes(1);
        expect(logError).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^not claiming any work: ${CLAUDE_LIMIT_REACHED}`)));
        expect(row(heartbeatDeps?.preflight?.())).toMatchObject({
          ok: false,
          stopsClaims: true,
          detail: expect.stringMatching(new RegExp(`^${CLAUDE_LIMIT_REACHED}.* within 15 minutes`)),
        });
      });

      it("holds Claude for a limit a review ran into", async () => {
        const review = { key: "review", kind: "gate" as const, name: "Reviewed", gateKind: "review", params: { model: "opus" } };
        const { api, claims } = await runOneTask(undefined, undefined, {
          ...queue,
          agentResult: (args) => (args.includes("stream-json") ? undefined : REVIEW_LIMITED),
          deliverable: true,
          tasks: [{ ...CLAIMED, agent: { ...CLAIMED.agent!, sequence: [CLAIMED.agent!.sequence[0], review] } }, CLAIMED],
          passes: 3,
        });

        expect(claims).toBe(1);
        expect(api.release).toHaveBeenCalledTimes(1);
        expect(capabilities()).not.toContain("agent-claude");
      });

      it.each([
        ["until it resets", 30, [[20, 1], [35, 2]]],
        ["for an hour when it resets later than that", 7 * 24 * 60, [[55, 1], [65, 2]]],
        ["for 15 minutes when the reset has passed", -5, [[10, 1], [16, 2]]],
      ])("holds %s", async (_name, resetsIn, seen) => {
        for (const [afterMinutes, runs] of seen) {
          let started = 0;
          await runOneTask(undefined, undefined, {
            ...queue,
            agentResult: () => (started++, limited(inMinutes(resetsIn))),
            clockJumpOnSleepMs: afterMinutes * 60_000,
            passes: 2,
          });

          expect(started, `after ${afterMinutes} minutes`).toBe(runs);
        }
      });

      it("puts the row back as it was once the hold is up and a run works", async () => {
        let runs = 0;
        const { heartbeatDeps } = await runOneTask(undefined, undefined, {
          ...queue,
          agentResult: () => (runs++ === 0 ? limited() : undefined),
          tasks: [CLAIMED, CLAIMED],
          clockJumpOnSleepMs: 16 * 60_000,
          passes: 2,
        });

        expect(runs).toBe(2);
        expect(row(heartbeatDeps?.preflight?.())).toMatchObject({ ok: true });
      });
    });

    it("goes on claiming after a machine fault that was not the session", async () => {
      const { api } = await runOneTask(undefined, undefined, {
        claudeAuth: () => SIGNED_IN,
        agentResult: () => ({ code: 0, stdout: "", stderr: "", timedOut: false, machineFault: "a process survived its step" }),
        tasks: [CLAIMED, CLAIMED],
        passes: 3,
      });

      expect(api.release).toHaveBeenCalledTimes(2);
    });
  });

  // BP-1164: only a build or test gate runs npm, so an agent without one is still claimed for
  it("claims from a project on the npm gates with no npm only for agents with no build or test gate", async () => {
    const { api, logError } = await runOneTask(undefined, undefined, { unresolvedTools: ["npm"], tasks: [] });

    expect(api.claim).toHaveBeenCalled();
    expect(api.claim.mock.calls.every((call) => JSON.stringify(call[4]?.gates) === JSON.stringify(["build", "test-run"]))).toBe(true);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining("not claiming tasks with a build or test gate for project p1"));
    expect(logError).toHaveBeenCalledWith(expect.stringContaining("npm could not be found on this machine"));
  });

  // BP-985
  describe("a project that names its own gate commands", () => {
    const OWN = { project: "p1", remote: REMOTE, policy: { buildCommand: "sh --version", testCommand: "sh --version" } };
    const noPackageFiles = (path: string) => (!path.endsWith("package.json") && !path.endsWith("package-lock.json") && existsSync(path) ? readFileSync(path, "utf8") : null);

    it("is claimed from with no npm on the machine and no package.json in the checkout", async () => {
      const { claims } = await runOneTask(undefined, undefined, { unresolvedTools: ["npm"], assignments: [OWN], readFile: noPackageFiles, path: "/usr/bin:/bin" });

      expect(claims).toBeGreaterThan(0);
    });

    it("is claimed from for agents with no build or test gate when a program its commands name is not on this machine, saying which", async () => {
      const { api, logError } = await runOneTask(undefined, undefined, {
        assignments: [{ ...OWN, policy: { testCommand: "no-such-tool-bp985 run" } }],
        readFile: noPackageFiles,
        path: "/usr/bin:/bin",
        tasks: [],
      });

      expect(api.claim.mock.calls[0][4]?.gates).toEqual(["build", "test-run"]);
      expect(logError).toHaveBeenCalledWith(expect.stringContaining("no-such-tool-bp985 is not on this worker's PATH"));
    });
  });

  // BP-1117, at the join nothing else sees: the fault a run reports is what the next claim steps over
  describe("a settings fault, across polls", () => {
    const GATES = ["protected-paths", "diff-size", "test-presence", "build", "test-run", "review"];
    const heldInClaim = (api: { claim: { mock: { calls: unknown[][] } } }, nth: number) => api.claim.mock.calls[nth][2];

    it("holds the agent from the next claim, and lets go on the poll after the setting is corrected", async () => {
      const policy: Record<string, unknown> = { buildCommand: "sh --version" };
      const { api } = await runOneTask(undefined, policy, {
        tasks: [CLAIMED],
        passes: 3,
        clockJumpOnSleepMs: 60_000,
        readFile: (path) => (!path.endsWith("package.json") && !path.endsWith("package-lock.json") && existsSync(path) ? readFileSync(path, "utf8") : null),
        path: "/usr/bin:/bin",
        onSleep: (_stateDir, sleepIndex) => {
          if (sleepIndex === 1) policy.testCommand = "sh --version";
        },
      });

      expect(api.claim).toHaveBeenCalledTimes(3);
      expect(heldInClaim(api, 0)).toEqual([]);
      expect(heldInClaim(api, 1)).toEqual([{ agentId: "a1", gates: GATES }]);
      expect(heldInClaim(api, 2)).toEqual([]);
      expect(api.setStatus).toHaveBeenCalledWith("p1", "t1", "in_review", { refundAttempt: true });
    });

    it("lets go when the project moves to another repository", async () => {
      const assignments = [{ project: "p1", remote: REMOTE }];
      const { api } = await runOneTask(undefined, { buildCommand: "sh --version" }, {
        repos: [REPO, OTHER_REPO],
        assignments,
        tasks: [CLAIMED],
        passes: 3,
        clockJumpOnSleepMs: 60_000,
        readFile: (path) => (!path.endsWith("package.json") && !path.endsWith("package-lock.json") && existsSync(path) ? readFileSync(path, "utf8") : null),
        path: "/usr/bin:/bin",
        onSleep: (_stateDir, sleepIndex) => {
          if (sleepIndex === 1) assignments[0].remote = OTHER_REMOTE;
        },
      });

      expect(heldInClaim(api, 1)).toEqual([{ agentId: "a1", gates: GATES }]);
      expect(heldInClaim(api, 2)).toEqual([]);
    });

    const faultingRun = {
      readFile: (path: string) => (!path.endsWith("package.json") && !path.endsWith("package-lock.json") && existsSync(path) ? readFileSync(path, "utf8") : null),
      path: "/usr/bin:/bin",
      clockJumpOnSleepMs: 60_000,
    };
    const heldRows = (report: ReturnType<NonNullable<HeartbeatDeps["preflight"]>>) =>
      report?.checks.filter((check) => check.name === "agent held") ?? [];

    it("says on the machine which agent it holds on which project, and why, while the hold stands", async () => {
      const { heartbeatDeps, localConfig } = await runOneTask(undefined, { buildCommand: "sh --version" }, {
        ...faultingRun,
        tasks: [CLAIMED],
        passes: 2,
      });

      const report = heartbeatDeps?.preflight?.();
      expect(heldRows(report)).toEqual([
        {
          name: "agent held",
          ok: true,
          warn: true,
          detail: expect.stringMatching(/^p1: agent "Default" is held, its tasks left in their column until .*until this worker restarts: this project names its own gate commands but no test command/),
        },
      ]);
      // Every other agent's tasks are still claimed, so the machine is not failing
      expect(report?.ok).toBe(true);
      const [project] = localConfig?.().projects ?? [];
      expect(project.blocked).toBe("");
      expect(project.held).toEqual([{ agent: "Default", reason: expect.stringContaining("no test command") }]);
    });

    it("clears the row once the setting is corrected", async () => {
      const policy: Record<string, unknown> = { buildCommand: "sh --version" };
      const { api, heartbeatDeps, localConfig } = await runOneTask(undefined, policy, {
        ...faultingRun,
        tasks: [CLAIMED],
        passes: 3,
        onSleep: (_stateDir, sleepIndex) => {
          if (sleepIndex === 1) policy.testCommand = "sh --version";
        },
      });

      expect(heldInClaim(api, 1)).toEqual([{ agentId: "a1", gates: GATES }]);
      expect(heldRows(heartbeatDeps?.preflight?.())).toEqual([]);
      expect(localConfig?.().projects[0].held).toEqual([]);
    });

    it("clears the row once the board says it no longer holds the agent, with no task of it waiting", async () => {
      const { api, heartbeatDeps, localConfig } = await runOneTask(undefined, { buildCommand: "sh --version" }, {
        ...faultingRun,
        tasks: [CLAIMED],
        boardStillHolds: [],
        passes: 3,
      });

      expect(heldInClaim(api, 1)).toEqual([{ agentId: "a1", gates: GATES }]);
      expect(heldInClaim(api, 2)).toEqual([]);
      expect(heldRows(heartbeatDeps?.preflight?.())).toEqual([]);
      expect(localConfig?.().projects[0].held).toEqual([]);
    });

    it("keeps the row while the board says it still holds the agent", async () => {
      const { heartbeatDeps } = await runOneTask(undefined, { buildCommand: "sh --version" }, {
        ...faultingRun,
        tasks: [CLAIMED],
        boardStillHolds: ["a1"],
        passes: 3,
      });

      expect(heldRows(heartbeatDeps?.preflight?.())).toHaveLength(1);
    });

    // The server hands out a held agent's task only once the agent's gates no longer match the hold
    it("lets go of an agent whose task the server hands out again", async () => {
      const withoutCommandGates = CLAIMED.agent.sequence.filter((entry) => entry.gateKind !== "build" && entry.gateKind !== "test-run");
      const { api, heartbeatDeps } = await runOneTask(undefined, { buildCommand: "sh --version" }, {
        ...faultingRun,
        tasks: [CLAIMED, { ...NEXT_TASK, agent: { ...CLAIMED.agent, sequence: withoutCommandGates } }],
        passes: 3,
      });

      expect(heldInClaim(api, 1)).toEqual([{ agentId: "a1", gates: GATES }]);
      expect(heldInClaim(api, 2)).toEqual([]);
      expect(heldRows(heartbeatDeps?.preflight?.())).toEqual([]);
    });

    it("holds nothing after a run that ended any other way", async () => {
      const { api } = await runOneTask(undefined, undefined, { tasks: [CLAIMED], passes: 2, clockJumpOnSleepMs: 60_000 });

      expect(api.claim.mock.calls.length).toBeGreaterThan(1);
      expect(api.claim.mock.calls.every(([, , held]) => held?.length === 0)).toBe(true);
    });
  });

  it("sends a run's record before it claims from the next project (BP-1266)", async () => {
    const { api } = await runOneTask(undefined, undefined, {
      repos: [REPO, OTHER_REPO],
      assignments: [
        { project: "p1", remote: REMOTE },
        { project: "p2", remote: OTHER_REMOTE },
      ],
    });

    const next = api.claim.mock.calls.findIndex(([project]) => project === "p2");
    expect(api.postRun).toHaveBeenCalledOnce();
    expect(api.postRun.mock.invocationCallOrder[0]).toBeLessThan(api.claim.mock.invocationCallOrder[next]);
  });

  // BP-1295, at the join between what a run finds out and what the next claim steps over
  describe("tests that are red on base, across polls", () => {
    const tested: ClaimedTask = { ...CLAIMED, agent: { ...CLAIMED.agent, sequence: CLAIMED.agent.sequence.filter(({ key }) => key === "implement" || key === "test-run") } };
    const held = { agentId: "a1", gates: ["test-run"] };
    const PASSES: CommandResult = { code: 0, stdout: "", stderr: "", timedOut: false };
    const second: ClaimedTask = { ...tested, taskId: "t2", taskKey: "CP-10" };
    const another: ClaimedTask = { ...tested, taskId: "t3", taskKey: "CP-11", agent: { ...tested.agent, agentId: "a2" } };
    const nothing = null as unknown as ClaimedTask;
    const TWO_REPOSITORIES = {
      repos: [REPO, OTHER_REPO],
      assignments: [{ project: "p1", remote: REMOTE, repositories: [{ id: "r1", name: "api", remote: REMOTE }, { id: "r2", name: "web", remote: OTHER_REMOTE }] }],
    };
    interface Over extends NonNullable<Parameters<typeof runOneTask>[2]> {
      passes: number;
      /** The sleep after which base has moved, and the one after which the tests pass. */
      movesAt?: number;
      greenAt?: number;
      pausedAt?: number;
      /** Part of the path the tests pass in whatever else they do, and one they never fail outside of. */
      greenIn?: string;
      redIn?: string;
      /** Called for each of git's questions to the remote, once base has moved. */
      onRemote?: (command: string) => void;
    }
    const runs = async ({ movesAt, greenAt, pausedAt, greenIn, redIn, onRemote, onSleep, ...over }: Over) => {
      let moved = false;
      let green = false;
      const suites: { signal?: AbortSignal; cwd: string; order: number }[] = [];
      const checkouts = new Map<string, string>();
      const order = vi.fn();
      const ended = await runOneTask(undefined, undefined, {
        tasks: [tested, second],
        deliverable: true,
        clockJumpOnSleepMs: 6 * 60_000,
        ...over,
        onSleep: (stateDir, sleepIndex, pause) => {
          if (sleepIndex === movesAt) moved = true;
          if (sleepIndex === greenAt) green = true;
          if (sleepIndex === pausedAt) pause();
          onSleep?.(stateDir, sleepIndex, pause);
        },
        answerRun: (command, args, cwd = "", signal) => {
          if (args.includes("worktree") && args.includes("add")) checkouts.set(args[args.indexOf("--") + 1], cwd);
          if (moved && (args[0] === "ls-remote" || args[0] === "fetch")) onRemote?.(args[0]);
          if (moved && args[0] === "ls-remote") return { ...PASSES, stdout: `feedface\t${args[args.length - 1]}\n` };
          if (moved && args.includes("rev-parse") && args.some((arg) => arg.startsWith("feedface"))) return { ...PASSES, stdout: "feedface\n" };
          if (command !== SANDBOX_COMMAND || !args.includes("test") || !args.some((arg) => arg.endsWith("/npm"))) return undefined;
          order();
          suites.push({ signal, cwd, order: order.mock.invocationCallOrder.at(-1) ?? 0 });
          const passes = green || (greenIn && cwd.includes(greenIn)) || (redIn && checkouts.get(cwd) !== redIn);
          return passes ? PASSES : { ...PASSES, code: 1, stdout: ` FAIL  ${cwd}/old.test.ts > adds\n` };
        },
      });
      return { ...ended, suites, checkouts, claims: ended.api.claim.mock.calls.map((call) => call[2]) };
    };

    it("leaves the queue running after the first and holds the agent after the second, saying what lets it go", async () => {
      const { api, claims, heartbeatDeps, localConfig } = await runs({ passes: 1 });
      expect(api.setStatus.mock.calls).toEqual([
        ["p1", "t1", "in_review", { refundAttempt: true }],
        ["p1", "t2", "in_review", { refundAttempt: true }],
      ]);
      expect(claims).toEqual([[], [], [held]]);
      expect(heartbeatDeps?.preflight?.()?.checks.find((check) => check.name === "agent held")?.detail).toContain("until the tests pass on main");
      expect(localConfig?.().projects[0].held).toEqual([
        { agent: "Default", reason: expect.stringContaining("already failing on base"), lifts: expect.stringMatching(/once the tests pass on main.*commands or the agent's gates change.*or when the worker restarts/) },
      ]);
    });

    it.each([["one repository", false], ["several repositories", true]])("lets the agent go when the tests pass on a base that moved, in %s", async (_what, several) => {
      const { claims, api } = await runs({ passes: 3, movesAt: 1, greenAt: 1, ...(several ? TWO_REPOSITORIES : {}) });
      if (several) expect(api.comment.mock.calls[0][2]).toContain("This is the api repository");
      expect(claims).toEqual([[], [], [held], [held], []]);
    });

    it("keeps the agent held when they are still red there", async () => {
      const { claims, suites } = await runs({ passes: 3, movesAt: 1 });
      expect(claims).toEqual([[], [], [held], [held], [held]]);
      // Two runs and the base of the first, then base again, which the operator's stop must reach too
      expect(suites.map(({ signal }) => signal instanceof AbortSignal)).toEqual([true, true, true, true]);
    });

    it("lets the agent go when they pass on a base that never moved, and runs no agent to find out", async () => {
      const { claims, api } = await runs({ passes: 4, greenAt: 0 });
      expect(claims).toEqual([[], [], [held], [held], [], []]);
      expect(api.setStatus).toHaveBeenCalledTimes(2);
    });

    it("asks base at once when they pass in another agent's run, and lets the agent go only if they pass there", async () => {
      const tasks = [tested, second, nothing, another];
      const merged = await runs({ passes: 2, greenAt: 0, tasks });
      expect(merged.claims).toEqual([[], [], [held], [held], []]);
      const unmerged = await runs({ passes: 2, greenIn: "CP-11", tasks });
      expect(unmerged.claims).toEqual([[], [], [held], [held], [held]]);
      expect(unmerged.suites.map(({ cwd }) => cwd.includes("CP-11"))).toEqual([false, false, false, true, false]);
      expect(unmerged.logError.mock.calls.flat().filter((line) => /since the tests pass/.test(String(line)))).toEqual([]);
    });

    it("runs them in the checkout of the repository that is red, and not of the first one", async () => {
      const { suites, checkouts, claims } = await runs({ passes: 3, movesAt: 1, redIn: OTHER_REPO, ...TWO_REPOSITORIES });
      expect(claims.at(-1)).toEqual([held]);
      // Both legs of a run and base of the red one, both of the next, and then base again
      expect(suites.map(({ cwd }) => checkouts.get(cwd))).toEqual([REPO, OTHER_REPO, OTHER_REPO, REPO, OTHER_REPO, OTHER_REPO]);
    });

    it.each(["pause", "stop", "shutdown"] as const)("starts no tests on base after a %s that lands while git asks the remote", async (how) => {
      const during = async (command: string) => {
        let halt: () => void = () => {};
        const asked: string[] = [];
        const { suites, logError } = await runs({
          passes: 4,
          movesAt: 1,
          onStart: (halts) => { halt = halts[how]; },
          onRemote: (ran) => { asked.push(ran); if (ran === command) halt(); },
        });
        return { asked: asked[0] === "ls-remote" && asked.includes(command), suites: suites.length, said: logError.mock.calls.flat().some((line) => /ran the tests on/.test(String(line))) };
      };
      // Three are the two runs and the base of the first
      expect(await during("none")).toMatchObject({ suites: 4, said: true });
      expect(await during("ls-remote")).toEqual({ asked: true, suites: 3, said: false });
      expect(await during("fetch")).toEqual({ asked: true, suites: 3, said: false });
    });

    describe("in the pass that also gets a report out which was left", () => {
      const pass = async (then: () => void = () => {}, onStart?: Over["onStart"]) => {
        let offline = true;
        return runs({
          passes: 2,
          movesAt: 0,
          onStart,
          onSleep: () => { offline = false; },
          onComment: (nth) => { if (nth === 0) return; if (offline) throw new Error("offline"); then(); },
        });
      };

      it("asks base after that report and before the next claim", async () => {
        const { api, suites } = await pass();
        expect(suites).toHaveLength(4);
        const onBase = suites[3].order;
        expect(api.comment.mock.calls.at(-1)?.[1]).toBe("t2");
        expect(api.comment.mock.invocationCallOrder.at(-1)).toBeLessThan(onBase);
        const claims = api.claim.mock.invocationCallOrder;
        expect(claims.filter((claim) => claim < onBase)).toHaveLength(3);
        expect(claims.filter((claim) => claim > onBase).length).toBeGreaterThan(0);
      });

      it("asks nothing when a shutdown lands before its turn", async () => {
        let shutdown = (): void => {};
        const { suites, api } = await pass(() => shutdown(), (halts) => { shutdown = halts.shutdown; });
        expect(api.claim).toHaveBeenCalledTimes(3);
        expect(suites).toHaveLength(3);
      });
    });

    it("never asks base between two claims of one pass", async () => {
      const { api, suites } = await runs({
        passes: 2,
        greenIn: "CP-11",
        repos: [REPO, OTHER_REPO],
        assignments: [{ project: "p1", remote: REMOTE }, { project: "p2", remote: OTHER_REMOTE }],
        tasks: [tested, nothing, second, nothing, nothing, nothing, another],
      });
      const [run, onBase] = suites.slice(-2);
      expect([run.cwd.includes("CP-11"), onBase.cwd.includes("CP-11")]).toEqual([true, false]);
      const between = api.claim.mock.calls.filter((_call, n) => {
        const at = api.claim.mock.invocationCallOrder[n];
        return at > run.order && at < onBase.order;
      });
      expect(between.map(([project]) => project)).toEqual(["p2"]);
    });

    it("asks nothing of a project whose checkout cannot pass the gates, or on a machine that claims nothing", async () => {
      let broken = false;
      const unusable = await runs({
        passes: 3,
        movesAt: 1,
        onSleep: (_stateDir, sleepIndex) => { if (sleepIndex === 1) broken = true; },
        readFile: (path) => (path.endsWith("package-lock.json") ? (broken ? null : "{}") : path.endsWith("package.json") ? JSON.stringify({ scripts: { build: "tsc", test: "vitest" } }) : existsSync(path) ? readFileSync(path, "utf8") : null),
      });
      expect(unusable.suites).toHaveLength(3);

      let spawned = 0;
      const REFUSED = JSON.stringify({ type: "result", is_error: true, total_cost_usd: 0, result: "Failed to authenticate: OAuth session expired and could not be refreshed" });
      const signedOut = await runs({
        passes: 3,
        movesAt: 1,
        tasks: [tested, second, nothing, another],
        claudeAuth: () => ({ ...PASSES, stdout: JSON.stringify({ loggedIn: true, email: "a@b.c" }) }),
        agentResult: () => (++spawned > 2 ? { ...PASSES, code: 1, stdout: REFUSED } : undefined),
      });
      expect(signedOut.logError).toHaveBeenCalledWith(expect.stringContaining("not claiming any work"));
      expect(signedOut.suites).toHaveLength(3);
    });

    it("runs nothing on base while the worker is paused", async () => {
      const onRemote = vi.fn();
      const { suites } = await runs({ passes: 5, movesAt: 0, pausedAt: 0, onRemote });
      expect(suites).toHaveLength(3);
      expect(onRemote).not.toHaveBeenCalled();
    });
  });

  it("keeps one project's commands from another's on the same machine", async () => {
    const run = await runOneTask(undefined, undefined, {
      repos: [REPO, OTHER_REPO],
      path: "/usr/bin:/bin",
      assignments: [
        { project: "p1", remote: REMOTE, policy: { testCommand: "no-such-tool-bp985 run" } },
        { project: "p2", remote: OTHER_REMOTE },
      ],
      tasks: [],
    });

    const gatesOff = (project: string) => run.api.claim.mock.calls.filter(([id]) => id === project).map((call) => call[4]?.gates);
    expect(gatesOff("p1").length).toBeGreaterThan(0);
    expect(gatesOff("p1").every((gates) => JSON.stringify(gates) === JSON.stringify(["build", "test-run"]))).toBe(true);
    expect(gatesOff("p2").length).toBeGreaterThan(0);
    expect(gatesOff("p2").every((gates) => gates === undefined)).toBe(true);
  });

  it("reads the npm requirements from the working directory of a project that names one", async () => {
    const { claims } = await runOneTask(undefined, undefined, {
      assignments: [{ project: "p1", remote: REMOTE, policy: { workingDirectory: "apps/web" } }],
      readFile: (path) =>
        !path.includes("apps/web") ? null : path.endsWith("package.json") ? JSON.stringify({ scripts: { build: "tsc", test: "vitest" } }) : "{}",
    });

    expect(claims).toBeGreaterThan(0);
  });

  // BP-733, at the one composition point: each tool path preflight resolved reaches the spawn that
  // uses it. Build, test and review are the gates; push and pull request are delivery.
  describe("the resolved tool paths, through a whole run", () => {
    const THROUGH_EVERY_TOOL: ClaimedTask = {
      ...CLAIMED,
      agent: {
        agentId: "a1",
        name: "Every tool",
        sequence: [
          { key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit" },
          { key: "build", kind: "gate", name: "Builds", gateKind: "build" },
          { key: "test-run", kind: "gate", name: "Tests pass", gateKind: "test-run" },
          { key: "review", kind: "gate", name: "Reviewed", gateKind: "review" },
          { key: "push", kind: "step", name: "Push", deterministic: true },
          { key: "pull-request", kind: "step", name: "Pull request", deterministic: true },
        ],
      },
    };
    const confined = (everyCall: string[][]) =>
      everyCall.filter(([command, ...args]) => command === SANDBOX_COMMAND && !args.includes("/bin/sh") && !isStartProbe(command, args));

    // BP-1239: a run cannot renew the login it uses, so each one, the reviewer's too, starts on a fresh one
    it("renews claude's login, outside the sandbox, right before the step and before the review", async () => {
      const { everyCall } = await runOneTask(undefined, undefined, { tasks: [THROUGH_EVERY_TOOL], deliverable: true });

      const claude = everyCall.filter((argv) => argv.some((arg) => arg.endsWith("/claude")) && !argv.includes("auth") && !argv.includes("--version"));
      expect(claude.map(([command, ...args]) => (isLoginRenewal(command, args) ? "renewal" : command === SANDBOX_COMMAND ? "run" : "unconfined"))).toEqual([
        "renewal",
        "run",
        "renewal",
        "run",
      ]);
    });

    it("hands the build and test gates the npm, and the review gate the claude", async () => {
      const { everyCall } = await runOneTask(undefined, undefined, { tasks: [THROUGH_EVERY_TOOL], deliverable: true });

      const programs = confined(everyCall).map((argv) => argv.find((arg) => /\/(npm|claude)$/.test(arg)));
      expect(programs).toEqual([
        "/opt/homebrew/bin/claude",
        "/opt/homebrew/bin/npm",
        "/opt/homebrew/bin/npm",
        "/opt/homebrew/bin/npm",
        "/opt/homebrew/bin/claude",
      ]);
    });

    // BP-985: from the assignment's policy, through the gates, to what the pull request says
    it("runs a project's own commands in place of npm, and names them in the pull request", async () => {
      const { everyCall } = await runOneTask(undefined, undefined, {
        tasks: [THROUGH_EVERY_TOOL],
        deliverable: true,
        path: "/usr/bin:/bin",
        assignments: [{ project: "p1", remote: REMOTE, policy: { installCommand: "env install", buildCommand: "env build", testCommand: "env check --fast" } }],
        readFile: (path) => (path.endsWith("package.json") || path.endsWith("package-lock.json") ? null : existsSync(path) ? readFileSync(path, "utf8") : null),
      });

      const ran = everyCall.filter(([command]) => command === SANDBOX_COMMAND).map((argv) => argv.slice(-2).join(" "));
      expect(ran).toEqual(expect.arrayContaining(["/usr/bin/env install", "/usr/bin/env build", "check --fast"]));
      expect(ran.join(" ")).not.toContain("npm");
      const created = everyCall.find((argv) => argv.includes("pr") && argv.includes("create")) ?? [];
      const body = created[created.indexOf("--body") + 1];
      expect(body).toContain("`env install`, `env build`");
      expect(body).toContain("`env check --fast`");
    });

    it("hands delivery the gh, which opens the pull request", async () => {
      const { everyCall, pushEnvs } = await runOneTask(undefined, undefined, {
        tasks: [THROUGH_EVERY_TOOL],
        deliverable: true,
      });

      expect(pushEnvs).toHaveLength(1);
      expect(Object.values(pushEnvs[0])).toContain("!'/opt/homebrew/bin/gh' auth git-credential");
      expect(everyCall).toContainEqual(expect.arrayContaining(["/opt/homebrew/bin/gh", "pr", "create"]));
    });

    // BP-1292
    it("replaces a commit an earlier process of this worker recorded, and records the new one", async () => {
      const before = "b".repeat(40);
      const first = await runOneTask(undefined, undefined, { tasks: [THROUGH_EVERY_TOOL], deliverable: true });
      const [entry] = first.pushedCommits();
      expect(entry).toMatchObject({ branch: "cp-9/worker", commits: [{ commit: expect.stringMatching(/^[0-9a-f]{40}$/), base: BASE_SHA }] });
      expect(entry.made).toEqual(entry.commits);

      const { everyCall, pushedCommits } = await runOneTask(undefined, undefined, {
        tasks: [THROUGH_EVERY_TOOL],
        deliverable: true,
        pushedCommits: JSON.stringify([{ ...entry, commits: [{ commit: before, base: BASE_SHA }] }]),
        branchHead: before,
      });

      expect(everyCall).toContainEqual(expect.arrayContaining(["push", `--force-with-lease=refs/heads/cp-9/worker:${before}`]));
      expect(pushedCommits()).toEqual([entry]);
    });

    it.each([
      ["was told remarks on delivered work", { sentBack: true }, undefined, true],
      ["goes on from the work of one that was", { runId: "run-0" }, true, true],
      ["goes on from the work of one that was not", { runId: "run-0" }, false, undefined],
      ["was told none", {}, undefined, undefined],
    ])("marks the commits of a run that %s, and reads what the instruction files import: %s", async (_, over, afterSendBack, expected) => {
      const task = { ...THROUGH_EVERY_TOOL, lastQuestion: { refused: false, text: "Sent back", askedAt: "", answers: [], olderLeftOut: false, ...over } };
      const kept = { taskId: "t1", runId: "run-0", agent: agentHash(task.agent), position: 0, commit: "", pushedCommit: "", prUrl: "", summary: "", checks: [], repaired: [], keptAt: Date.now(), afterSendBack };
      const read: string[] = [];
      const { pushedCommits } = await runOneTask(undefined, undefined, {
        tasks: [task],
        deliverable: true,
        keptWork: JSON.stringify([kept]),
        answerRun: (_command, args) => {
          if (args.includes("cat-file")) read.push("imports");
          const stdout = args.includes("ls-tree") ? `100644 blob ${BASE_SHA}\tCLAUDE.md\0` : args.includes("cat-file") ? `${BASE_SHA} blob 0\n\n` : "";
          return stdout ? { code: 0, stdout, stderr: "", timedOut: false } : undefined;
        },
      });

      const [{ commits, made }] = pushedCommits() as unknown as { commits: { afterSendBack?: true }[]; made: { afterSendBack?: true }[] }[];
      expect([...commits, ...made].map((each) => each.afterSendBack)).toEqual([expected, expected]);
      expect(read.length > 0).toBe(Boolean(expected));
    });

    it("leaves the branch alone when what it holds is in no record", async () => {
      const { everyCall, api } = await runOneTask(undefined, undefined, {
        tasks: [THROUGH_EVERY_TOOL],
        deliverable: true,
        branchHead: "b".repeat(40),
      });

      const leases = everyCall.flat().filter((arg) => arg.startsWith("--force-with-lease"));
      expect(leases).toEqual(["--force-with-lease=refs/heads/cp-9/worker-2:"]);
      expect(everyCall.some((argv) => argv.includes("pr") && argv.includes("create"))).toBe(false);
      expect(api.comment).toHaveBeenCalledWith("p1", "t1", expect.stringContaining("This run's work is on `cp-9/worker-2`, "));
    });

    // The pinned account's token is asked of the same gh, per run — and is what the push carries
    it("pushes with the token the resolved gh gave for the pinned account", async () => {
      const { pushEnvs } = await runOneTask(undefined, undefined, {
        tasks: [THROUGH_EVERY_TOOL],
        deliverable: true,
        stateFiles: { "github.json": JSON.stringify({ account: "owner" }) },
        gh: { token: "gho_owner" },
      });

      expect(pushEnvs).toHaveLength(1);
      expect(pushEnvs[0].GH_TOKEN).toBe("gho_owner");
    });
  });

  it("names claude when preflight found neither, since npm is a project's need and not the machine's", async () => {
    const { claims, logError } = await runOneTask(undefined, undefined, { unresolvedTools: ["claude", "npm"] });

    expect(claims).toBe(0);
    expect(logError).toHaveBeenCalledWith(
      "not claiming any work: claude could not be found on this machine, and no task can run without it or a signed-in Codex"
    );
  });

  // A preflight that could not run resolved no tool at all, so every step would be refused the same
  it("claims nothing at all when preflight could not run", async () => {
    const { claims, logError } = await runOneTask(undefined, undefined, { preflightThrows: true });

    expect(claims).toBe(0);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining("preflight could not run"));
    expect(logError).toHaveBeenCalledWith("not claiming any work: preflight could not run: no shell on this machine");
  });

  // BP-793. Absent tells the server to keep the last report, which on a machine that once passed
  // is green — so the console showed a ready machine that was claiming nothing
  it("reports a failing sandbox row naming why preflight could not run, on every heartbeat", async () => {
    const { heartbeatDeps, reportsBeforePreflight } = await runOneTask(undefined, undefined, {
      preflightThrows: true,
      passes: 2,
    });

    const failing = {
      ok: false,
      account: "",
      checks: [{ name: "sandbox", ok: false, detail: "preflight could not run: no shell on this machine" }],
    };
    expect(reportsBeforePreflight.slice(1)).toEqual([failing, failing]);
    expect(heartbeatDeps?.preflight?.()).toEqual(failing);
  });

  it("replaces the failing row with the real report once a retried preflight runs, and claims", async () => {
    const { heartbeatDeps, reportsBeforePreflight, claimed, log } = await runOneTask(undefined, undefined, {
      preflightThrows: 1,
    });

    expect(reportsBeforePreflight[1]?.checks).toEqual([
      { name: "sandbox", ok: false, detail: "preflight could not run: no shell on this machine" },
    ]);
    const report = heartbeatDeps?.preflight?.();
    expect(report?.checks.find((check) => check.name === "sandbox")).toMatchObject({ ok: true });
    expect(report?.checks.map((check) => check.detail)).not.toContain(
      "preflight could not run: no shell on this machine"
    );
    expect(log).toHaveBeenCalledWith("preflight ran this time; its report replaces the failure");
    expect(claimed).toBe(true);
  });

  // Review of BP-793: a reason that is empty must still count as a failure, or the machine claims
  // with nothing resolved
  it.each([
    ["an empty string", ""],
    ["an Error with no message", new Error("")],
  ])("blocks, reports and retries a preflight rejected with %s", async (_label, rejection) => {
    const { claims, heartbeatDeps, reportsBeforePreflight } = await runOneTask(undefined, undefined, {
      preflightThrows: true,
      preflightRejection: rejection,
      passes: 2,
    });

    expect(claims).toBe(0);
    expect(reportsBeforePreflight.length).toBeGreaterThanOrEqual(2);
    expect(heartbeatDeps?.preflight?.()).toEqual({
      ok: false,
      account: "",
      checks: [{ name: "sandbox", ok: false, detail: "preflight could not run: no reason given" }],
    });
  });

  it("logs a preflight that keeps failing for the same reason once, not on every poll", async () => {
    const { logError } = await runOneTask(undefined, undefined, { preflightThrows: true, passes: 3 });

    expect(
      logError.mock.calls.filter(([line]) => line === "preflight could not run: no shell on this machine")
    ).toHaveLength(1);
  });

  // gh fails delivery through the ordinary, charged path, which ends; blocking on it is not needed
  it("still claims when only gh is missing", async () => {
    const { claims } = await runOneTask(undefined, undefined, { unresolvedTools: ["gh"] });

    expect(claims).toBeGreaterThan(0);
  });

  // The control, on the same harness: without it a wiring mistake that stops every claim would
  // satisfy the assertion above and look like the feature working.
  it("claims as usual on a machine whose sandbox probe answered", async () => {
    const { claims, claimed } = await runOneTask();

    expect(claims).toBeGreaterThan(0);
    expect(claimed).toBe(true);
  });

  // Children run in their own session since the process-group change, so a terminal Ctrl-C reaches
  // only the worker. loop.stop() alone is a flag checked between tasks, which would mean waiting out
  // a run that can last the full task timeout with the agent still working.
  it("aborts the run in flight when the worker is asked to shut down", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "cp-shutdown-"));
    writeFileSync(join(stateDir, "repos.json"), JSON.stringify({ repos: [REPO] }), { mode: 0o600 });
    let sawAbort = false;
    let claims = 0;
    let reachedSleep = false;
    let shutdown = () => {};

    const hangingRunner: Runner = {
      async run(command, args, opts) {
        if (args[0] === "-lc" && args[1]?.startsWith("command -v ")) {
          return { code: 0, stdout: `${toolPathFor(args[1])}\n`, stderr: "", timedOut: false };
        }
        // Preflight asking each resolved tool whether it runs, which is not the agent spawn below
        // even though it is the same absolute path
        if (isStartProbe(command, args) || (!isSandboxProbe(command, args) && isPreflightAsking(command, args))) {
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        }
        if (isSandboxProbe(command, args)) {
          answerSandboxProbe(args);
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        }
        if (command === GIT_PATH && args.includes("GIT_AUTHOR_IDENT")) {
          return {
            code: 0,
            stdout: "The Operator <operator@example.com> 1789000000 +0200\n",
            stderr: "",
            timedOut: false,
          };
        }
        // …and whether anybody chose that address, rather than git guessing it from
        // the hostname — which is what a CI runner's dotted name makes it do (BP-516).
        if (command === GIT_PATH && args.includes("user.email")) {
          return { code: 0, stdout: "operator@example.com\\n", stderr: "", timedOut: false };
        }
        if (command === GIT_PATH && args.includes("worktree") && args.includes("add")) {
          const separator = args.indexOf("--");
          if (separator !== -1 && args[separator + 1]) {
            stubWorktree(args[separator + 1], REPO);
          }
        }
        if (isAgentSpawn(command, args)) {
          shutdown();
          // shutdown aborts synchronously, so the signal is already aborted by the time we look —
          // registering a listener first and only then calling shutdown would wait forever
          if (!opts.signal?.aborted) {
            await new Promise<void>((resolve) => opts.signal?.addEventListener("abort", () => resolve()));
          }
          sawAbort = opts.signal?.aborted === true;
          return { code: 143, stdout: "", stderr: "aborted", timedOut: false };
        }
        if (args[0] === "ls-remote") {
          return { code: 0, stdout: `${REPO}\t${args[args.length - 1]}\n`, stderr: "", timedOut: false };
        }
        return { code: 0, stdout: args.includes("rev-parse") ? REPO : args.includes("get-url") ? REMOTE : "", stderr: "", timedOut: false };
      },
    };

    const worker = createWorker({
      env: { ...ENV, CP_STATE_DIR: stateDir },
      runner: hangingRunner,
      hostname: () => "host-1",
      // reaching this at all means the abort did not end the run — without it the loop spins with
      // nothing to claim and never yields, which starves even the test timeout
      sleep: async () => {
        reachedSleep = true;
        worker.shutdown();
      },
      log: vi.fn(),
      logError: vi.fn(),
      uid: 501,
      realpath: (path) => path,
      stat: () => ({ uid: 501, mode: 0o40700 }),
      // A checkout the gates would accept: since BP-379 the loop declines to claim from one that
      // fails checkRepo, and this test is about aborting a run, not about refusing to start one.
      readFile: (path: string) =>
        path.endsWith("package-lock.json")
          ? "{}"
          : path.endsWith("package.json")
            ? JSON.stringify({ scripts: { build: "tsc", test: "vitest" } })
            : null,
      fetchImpl: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ assignments: [{ project: "p1", remote: REMOTE }] }),
      }) as unknown as typeof fetch,
      createStore: (path) => memoryStore(path.endsWith("worker.json") ? IDENTITY : ""),
      createApi: () =>
        ({
          claim: vi.fn(async () => (claims++ === 0 ? CLAIMED : null)),
          setStatus: vi.fn().mockResolvedValue(undefined),
          comment: vi.fn().mockResolvedValue(undefined),
          release: vi.fn().mockResolvedValue(undefined),
          statusIds: vi.fn().mockResolvedValue({ approved: "todo", review: "in_review", done: "done" }),
          boardColumns: vi.fn().mockResolvedValue([
            { id: "todo", role: "approved" },
            { id: "in_progress", role: "active" },
            { id: "in_review", role: "review" },
            { id: "done", role: "done" },
          ]),
          postEvent: async () => ({ applied: true }),
        }) as unknown as ApiClient,
      startHeartbeat: () => fakeHeartbeat(),
      connectControl: () => ({ close: vi.fn() }),
      startLocalServer: () => ({ ready: Promise.resolve(), close: vi.fn().mockResolvedValue(undefined) }),
    });
    shutdown = () => worker.shutdown();

    try {
      await worker.run();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }

    expect(sawAbort).toBe(true);
    expect(reachedSleep).toBe(false);
  });

  // runTask signals "machine-fault" when the base branch cannot be resolved — the loop is meant to
  // read that off the seam this worker wires them together through and end the pass without
  // sleeping. A wiring bug that drops the disposition (`execute` declared Promise<void> and the
  // pipeline's return value never handed back) type-checks silently, because Promise<void> is
  // assignable to Promise<void | "machine-fault">, and produces a hot loop instead: the worker
  // claims again immediately with no poll interval on an unreachable remote.
  // ls-remote is where resolveFreshBase reads the base branch off the wire; failing it is what
  // turns workspace.create's failure into a transport-kind BaseUnavailableError, i.e. a machine
  // fault. Every other call is the content-free catch-all the rest of this file's runners use to
  // satisfy bindRepository/checkRepo.
  const unreachableRemote: Runner = {
    async run(command, args) {
      // Every tool resolved: a machine missing claude or npm claims nothing at all (BP-733)
      if (args[0] === "-lc" && args[1]?.startsWith("command -v ")) {
        return { code: 0, stdout: `${toolPathFor(args[1])}\n`, stderr: "", timedOut: false };
      }
      // The machine itself is fine here — it is the remote that is unreachable — so its sandbox
      // probe has to succeed, or it would stop claiming for a different reason than the one under
      // test and the counts below would both read zero (BP-349).
      if (isSandboxProbe(command, args)) {
        answerSandboxProbe(args);
        return { code: 0, stdout: "", stderr: "", timedOut: false };
      }
      // The identity is resolved before the base is, so this machine has to be able to answer both
      // of its questions — otherwise the fault under test is not the one that ends the pass (BP-516).
      if (args.includes("GIT_AUTHOR_IDENT")) {
        return {
          code: 0,
          stdout: "The Operator <operator@example.com> 1789000000 +0200\n",
          stderr: "",
          timedOut: false,
        };
      }
      if (args.includes("user.email")) {
        return { code: 0, stdout: "operator@example.com\n", stderr: "", timedOut: false };
      }
      if (args[0] === "ls-remote") {
        return { code: 1, stdout: "", stderr: "unreachable", timedOut: false };
      }
      return {
        code: 0,
        stdout: args.includes("rev-parse") ? REPO : args.includes("get-url") ? REMOTE : "",
        stderr: "",
        timedOut: false,
      };
    },
  };

  async function runAgainstUnreachableRemote(options: { passes: number; endlessQueue?: boolean }) {
    const stateDir = mkdtempSync(join(tmpdir(), "cp-machine-fault-"));
    writeFileSync(join(stateDir, "repos.json"), JSON.stringify({ repos: [REPO] }), { mode: 0o600 });

    const counts = { claims: 0, sleeps: 0 };
    let stop = (): void => {};

    const api = {
      claim: vi.fn(async () => {
        counts.claims++;
        return options.endlessQueue || counts.claims === 1 ? CLAIMED : null;
      }),
      setStatus: vi.fn().mockResolvedValue(undefined),
      comment: vi.fn().mockResolvedValue(undefined),
      release: vi.fn().mockResolvedValue(undefined),
      statusIds: vi.fn().mockResolvedValue({ approved: "todo", review: "in_review", done: "done" }),
      boardColumns: vi.fn().mockResolvedValue([
        { id: "todo", role: "approved" },
        { id: "in_progress", role: "active" },
        { id: "in_review", role: "review" },
        { id: "done", role: "done" },
      ]),
      postEvent: async () => ({ applied: true }),
      postRun: vi.fn().mockResolvedValue(undefined),
    };

    const worker = createWorker({
      env: { ...ENV, CP_STATE_DIR: stateDir },
      runner: unreachableRemote,
      hostname: () => "host-1",
      sleep: async () => {
        counts.sleeps++;
        if (counts.sleeps >= options.passes) stop();
      },
      log: vi.fn(),
      logError: vi.fn(),
      uid: 501,
      realpath: (path) => path,
      stat: () => ({ uid: 501, mode: 0o40700 }),
      readFile: (path: string) =>
        path.endsWith("package-lock.json")
          ? "{}"
          : path.endsWith("package.json")
            ? JSON.stringify({ scripts: { build: "tsc", test: "vitest" } })
            : null,
      fetchImpl: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ assignments: [{ project: "p1", remote: REMOTE }] }),
      }) as unknown as typeof fetch,
      createStore: (path) => memoryStore(path.endsWith("worker.json") ? IDENTITY : ""),
      createApi: () => api as unknown as ApiClient,
      startHeartbeat: () => fakeHeartbeat(),
      connectControl: () => ({ close: vi.fn() }),
      startLocalServer: () => ({ ready: Promise.resolve(), close: vi.fn().mockResolvedValue(undefined) }),
    });
    stop = () => worker.shutdown();

    try {
      await worker.run();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
    return { api, counts };
  }

  it("stops claiming for the cycle, without sleeping mid-pass, when the base branch cannot be resolved", async () => {
    const { counts } = await runAgainstUnreachableRemote({ passes: 1 });

    // A propagated machine-fault ends the pass on the very claim that hit it: one claim, then
    // sleep. The bug this guards claims a fault as ordinary work instead, so the loop skips the
    // sleep and claims again immediately — it would only give up once the queue itself ran dry,
    // claiming a second time (and finding nothing left) before ever sleeping.
    expect(counts.claims).toBe(1);
    expect(counts.sleeps).toBe(1);
  });

  // Three passes over the same unresolvable base, which is what a laptop that lost its wifi does
  // all night. The reporter dedupes a repeated release comment, but it is built per run, so the
  // memory behind that dedupe has to be wired somewhere that outlives one — otherwise every poll
  // writes the card another identical comment and fires another webhook, Slack message and
  // notification with it: ~120 an hour at the default interval.
  it("comments once about a base it cannot resolve, however many passes hit the same fault", async () => {
    const { api, counts } = await runAgainstUnreachableRemote({ passes: 3, endlessQueue: true });

    expect(counts.claims).toBe(3);
    expect(api.release).toHaveBeenCalledTimes(3);
    expect(api.comment).toHaveBeenCalledTimes(1);
    // BP-619: one clause, not two. The wrapper used to restate the fact the inner message
    // already carries — "could not resolve base branch main: could not read refs/heads/main …" —
    // against a two-hundred-character notification budget.
    const comment = api.comment.mock.calls[0][2] as string;
    expect(comment).toMatch(/The worker stopped working on the task: .*could not read refs\/heads\/main from/s);
    expect(comment).not.toContain("could not resolve base branch");
  });

  // The whole run, as the board would see it: the three stage boundaries it got past, the three
  // events its own agent produced, and the three gates it reached before the empty diff was
  // rejected. Nothing is dropped here because every emission is separated by at least one await,
  // which is all dropWhenBusy's single in-flight slot needs to clear.
  it("carries a pipeline stage boundary to the server", async () => {
    const { api, phases } = await runOneTask();

    expect(api.claim).toHaveBeenCalled();
    expect(phases).toEqual([
      "claiming",
      "worktree",
      // the block the run is on, then the three events its own agent produced under it
      "step:implement",
      "agent",
      "agent",
      // protected-paths first: it is what decides whether the agent was allowed to write the files
      // the build and test gates would go on to execute
      "gates:protected-paths",
      "gates:diff-size",
      "gates:test-presence",
    ]);
  });

  // An outcome is durable and reaches the board through reporter.ts and its outbox. Letting one
  // onto this feed posts `phase: undefined` against a live run — the shape the phase field is
  // matched on — and spends the single in-flight slot the next real phase needs.
  it("keeps outcomes off the server's phase feed, which carries stages only", async () => {
    const { posted } = await runOneTask();

    expect(posted.length).toBeGreaterThan(0);
    expect(posted.every((event) => typeof event.phase === "string" && event.phase !== "")).toBe(true);
    expect(posted.map((event) => event.phase)).not.toContain(undefined);
  });

  // The pipeline names "agent" exactly once, at the stage boundary. Every further one was produced
  // by parsing the agent's stdout mid-run, so more than one is proof the stream reached the server.
  it("carries an event off the agent's own stream to the server", async () => {
    const { phases, telemetry } = await runOneTask();

    expect(phases.filter((phase) => phase === "agent").length).toBeGreaterThan(1);
    // and it really is the stream: only a parsed tool_use can produce a tool
    expect(telemetry.recent()).toContainEqual({
      phase: "agent",
      tool: { name: "Edit", target: "src/a.ts" },
    });
  });

  // The whole path in one pass — the server's own policy JSON, through applyPolicy and configFor,
  // into the argv of the process that does the work. This is the join no unit test can see: config
  // knows the policy, executor knows the flag, and until now nothing carried one to the other.
  it("runs the agent on the model the server's policy names", async () => {
    const { claudeArgs } = await runOneTask(undefined, {
      model: "haiku",
      fallbackModel: "opus",
    });

    expect(claudeArgs[claudeArgs.indexOf("--model") + 1]).toBe("haiku");
    expect(claudeArgs[claudeArgs.indexOf("--fallback-model") + 1]).toBe("opus");
  });

  // BP-733. The one composition point: what preflight resolved is what the confined spawn names,
  // rather than `claude` for sandbox-exec to look up on the PATH this worker assembled.
  it("hands the sandbox the agent's path as preflight resolved it", async () => {
    const { everyCall } = await runOneTask();

    const agent = everyCall.find(([command, ...args]) => command === SANDBOX_COMMAND && !args.includes("/bin/sh") && !isStartProbe(command, args));
    expect(agent, "the agent was never handed to the sandbox").toBeDefined();
    expect(agent).toContain("/opt/homebrew/bin/claude");
    expect(agent).not.toContain("claude");
  });

  // The base is fetched with the same credential helper delivery pushes with, so it names gh by the
  // same resolved path — shell-quoted, because git hands it to a shell
  it("names gh by its resolved path in the helper the base is fetched with", async () => {
    const { remoteCalls } = await runOneTask();

    expect(remoteCalls.length).toBeGreaterThan(0);
    for (const call of remoteCalls) {
      expect(Object.values(call.env)).toContain("!'/opt/homebrew/bin/gh' auth git-credential");
    }
  });

  // BP-373. `gh auth switch` is global machine state any terminal can flip, so the identity a run
  // pushes as has to be resolved by name at the start of that run rather than left to whichever
  // account gh happens to have active when delivery reaches the remote.
  it("resolves the pinned github account's token by name before the run", async () => {
    const { everyCall } = await runOneTask(undefined, undefined, {
      stateFiles: { "github.json": JSON.stringify({ account: "owner" }) },
    });

    expect(everyCall).toContainEqual([
      "/opt/homebrew/bin/gh",
      "auth",
      "token",
      "--user",
      "owner",
    ]);
  });

  // BP-779. The pin decides who the commits are by, not the machine's global git config.
  it("commits as the name and address pinned beside the account", async () => {
    const { everyCall } = await runOneTask(undefined, undefined, {
      stateFiles: {
        "github.json": JSON.stringify({ account: "owner", name: "Owner", email: "owner@example.org" }),
      },
    });

    expect(everyCall.some((call) => call.includes("worktree") && call.includes("add"))).toBe(true);
    expect(everyCall.some((call) => call.includes("GIT_AUTHOR_IDENT"))).toBe(false);
  });

  // Review of BP-779: nothing held the identity GitHub names to the commit — a wiring that dropped
  // it fell back to git config and stayed green.
  it("commits as the name and noreply address GitHub gives for the pinned account", async () => {
    const { stagingEnvs, everyCall } = await runOneTask(undefined, undefined, {
      stateFiles: { "github.json": JSON.stringify({ account: "owner" }) },
      gh: { token: "gho_owner", user: JSON.stringify({ login: "owner", id: 42, name: "Owner Name" }) },
    });

    expect(everyCall).toContainEqual([expect.stringMatching(/\/gh$/), "api", "user"]);
    const committing = stagingEnvs.filter((env) => env.GIT_AUTHOR_EMAIL !== undefined);
    expect(committing.length).toBeGreaterThan(0);
    for (const env of committing) {
      expect(env).toMatchObject({
        GIT_AUTHOR_NAME: "Owner Name",
        GIT_AUTHOR_EMAIL: "42+owner@users.noreply.github.com",
        GIT_COMMITTER_EMAIL: "42+owner@users.noreply.github.com",
      });
    }
  });

  // The control: nothing pinned, and the machine's own git config is who the commits are by
  it("commits as the machine's git identity when nothing is pinned", async () => {
    const { stagingEnvs } = await runOneTask();

    const committing = stagingEnvs.filter((env) => env.GIT_AUTHOR_EMAIL !== undefined);
    expect(committing.length).toBeGreaterThan(0);
    expect(committing[0]).toMatchObject({ GIT_AUTHOR_EMAIL: "operator@example.com" });
  });

  // The seam gate-integrity.integration.test.ts cannot reach: that test mirrors what this call site
  // composes rather than calling it, so a createWorkspace(...) that stopped passing
  // remoteFetchEnv(...) would leave it green. The lookup's `git fetch` runs inside the checkout,
  // whose config a previous run's agent can write, and an `[url "ext::<program> %S"] insteadOf =
  // <the pinned URL>` there runs that program holding GH_TOKEN, GITHUB_TOKEN and SSH_AUTH_SOCK —
  // measured. protocol.ext.allow=never is what refuses it, and nothing but hardenedGitConfig() puts
  // it in this environment; a plain { GH_TOKEN, GITHUB_TOKEN } would authenticate just as well and
  // carry none of it.
  it("gives the base lookup the hardened git environment, not merely a token", async () => {
    const { remoteCalls } = await runOneTask();

    // Both halves of the lookup, and named rather than counted: an empty list would satisfy every
    // assertion below it.
    expect(remoteCalls.map((call) => call.args[0])).toEqual(["ls-remote", "fetch"]);
    for (const call of remoteCalls) {
      expect(gitConfigPairs(call.env)).toContainEqual(["protocol.ext.allow", "never"]);
    }
  });

  // Opt-in. Asking gh for "the token" with nothing pinned would hand back the active account's,
  // which is the very thing being pinned away from.
  it("asks gh for no token at all when no account is pinned", async () => {
    const { everyCall } = await runOneTask();

    expect(everyCall.filter((call) => call.includes("token"))).toEqual([]);
  });

  // A pin the keyring cannot answer for must not take the run down with it: delivery falls back to
  // gh's own resolution, and the reason is on the operator's log rather than inside a 403 later.
  it("says so and carries on when the pinned account has no token to give", async () => {
    const { logError } = await runOneTask(undefined, undefined, {
      stateFiles: { "github.json": JSON.stringify({ account: "logged-out-account" }) },
    });

    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining("logged-out-account")
    );
  });

  // Same join as the model test below, one surface further on: the server's policy has to reach the
  // socket the operator's own cockpit reads, or the app shows defaults while the run uses something
  // else. config knows the policy and local-server serves it; nothing carried one to the other.
  // Reporting one "model" would show an operator a value no run is using once two projects on one
  // machine resolve differently, so the socket reports each bound project instead.
  it("serves each project's own resolved policy on the socket, not the startup defaults", async () => {
    const { localConfig } = await runOneTask(undefined, {
      model: "haiku",
      reviewModel: "opus",
      maxDiffLines: 77,
    });

    expect(localConfig?.()).toMatchObject({
      apiUrl: "https://app.example.com",
      workerName: "worker-1",
      projectCount: 1,
      // Asserted against the producer, not only against a fixture: local-server serves this object
      // untransformed, so nothing else would notice the field being dropped or renamed here
      pollIntervalMs: 30_000,
    });
    expect(localConfig?.().projects).toEqual([
      expect.objectContaining({
        project: "p1",
        model: "haiku",
        reviewModel: "opus",
        maxDiffLines: 77,
      }),
    ]);
  });

  // BP-375. The app can only offer to set up a project it has heard of, and assignments carry only
  // the ones already working — so the socket has to carry the other half.
  it("serves the projects it could set up but has no checkout of", async () => {
    const { localConfig } = await runOneTask();

    expect(localConfig?.().offers).toEqual([
      {
        project: "p2",
        key: "SB",
        name: "Sandbox",
        repositoryUrl: "https://github.com/owner/sandbox",
      },
    ]);
  });

  // The cockpit's Connection tab answers "which account did that push act as" from this, so it has
  // to be the live pin rather than the value preflight read when the process started.
  it("serves the pinned github account on the socket, and never a token", async () => {
    const { localConfig } = await runOneTask(undefined, undefined, {
      stateFiles: { "github.json": JSON.stringify({ account: "owner" }) },
    });

    const view = localConfig?.();
    expect(view?.githubAccount).toBe("owner");
    expect(JSON.stringify(view)).not.toMatch(/gho_|ghp_|cpw_/);
  });

  it("puts no credential and no repository path on the socket", async () => {
    const { localConfig } = await runOneTask();

    expect(JSON.stringify(localConfig?.())).not.toMatch(/cp_admin_token|cpw_|\/repos\/demo/);
  });

  it("runs the agent on today's models when the server's policy names none", async () => {
    const { claudeArgs } = await runOneTask();

    expect(claudeArgs[claudeArgs.indexOf("--model") + 1]).toBe("opus");
    expect(claudeArgs[claudeArgs.indexOf("--fallback-model") + 1]).toBe("sonnet");
  });

  it("addresses every event to the task and the run the server itself minted", async () => {
    const { posted } = await runOneTask();

    expect(posted.length).toBeGreaterThan(0);
    for (const event of posted) {
      expect(event.taskId).toBe("t1");
      expect(event.runId).toBe(SERVER_RUN_ID);
    }
  });

  it("sends the server nothing the agent wrote", async () => {
    const { posted, telemetry } = await runOneTask();

    expect(JSON.stringify(posted)).not.toContain(AGENT_SECRET);
    expect(JSON.stringify(posted)).not.toContain("TOKEN=");
    expect(JSON.stringify(telemetry.recent())).not.toContain(AGENT_SECRET);
  });

  it("fills the socket's own view of the run from the same bus", async () => {
    const { telemetry } = await runOneTask();

    const phases = telemetry.recent().map((progress) => progress.phase);
    expect(phases).toContain("claiming");
    expect(phases).toContain("gates:diff-size");
    expect(telemetry.recent().at(-1)).toBeDefined();
  });

  it("sends the run's journal by its own way, for that run and with nothing else of the task (BP-1288)", async () => {
    const { api } = await runOneTask();
    await vi.waitFor(() => expect(api.postJournal.mock.calls.flatMap(([batch]) => batch.entries).at(-1)).toMatchObject({ kind: "check", key: "test-presence", state: "failed" }));

    const batches = api.postJournal.mock.calls.map(([batch]) => batch);
    for (const batch of batches) expect(batch).toEqual({ taskId: "t1", runId: SERVER_RUN_ID, entries: expect.any(Array) });
    const entries = batches.flatMap((batch) => batch.entries);
    expect(entries.map(({ seq }) => seq)).toEqual(entries.map((_, index) => index + 1));
    expect(entries[0]).toMatchObject({ kind: "step", key: "implement", state: "started" });
  });

  it("finishes the run as ever when the board never answers for the journal, or refuses it", async () => {
    for (const postJournal of [() => new Promise<never>(() => {}), () => Promise.reject(new Error("offline"))]) {
      const { api } = await runOneTask(undefined, undefined, { postJournal });
      expect(api.setStatus).toHaveBeenCalledWith("p1", "t1", "in_review");
    }
  });

  it("posts nothing once the run is over, when the worker no longer holds the task", async () => {
    const { posted, telemetry } = await runOneTask();

    const afterTheRun = posted.length;
    telemetry.emit({ phase: "merge" });
    await new Promise((resolve) => setImmediate(resolve));

    expect(afterTheRun).toBeGreaterThan(0);
    expect(posted.length).toBe(afterTheRun);
  });

  // emit() is called synchronously from inside a pipeline stage, so a rejection nobody handles is
  // an unhandledRejection, and Node's default action for one is to end the process. Asserted on the
  // process, because the run finishes either way and only the missing rejection tells them apart.
  it("leaves no unhandled rejection when the server refuses every event", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const refusing: ApiClient["postEvent"] = () =>
      Promise.reject(new Error("403: that run no longer holds this task"));

    process.on("unhandledRejection", record);
    let run;
    try {
      run = await runOneTask(refusing);
      // unhandledRejection is reported at the end of a turn, so give it one
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off("unhandledRejection", record);
    }

    expect(unhandled).toEqual([]);
    expect(run.posted.length).toBeGreaterThan(0);
    // and the run still reached the board with its verdict
    expect(run.api.setStatus).toHaveBeenCalledWith("p1", "t1", "in_review");
  });

  // A task can be taken from a running worker: changeStatus refuses while a run holds it, but a
  // person can override with force, and the server then clears the run from the task. Every phase
  // post after that comes back applied:false — the only sign the worker gets that the rest of this
  // run is tokens spent on work whose result will be refused.
  it("no longer lists a task as waiting once a run has it again (BP-1271)", async () => {
    let listed: () => LocalConfigView | undefined = () => undefined;
    const during: (string[] | undefined)[] = [];
    await runOneTask(undefined, undefined, {
      onChannels: ({ heartbeat, config }) => {
        listed = config;
        heartbeat.onWaiting?.([{ key: CLAIMED.taskKey, title: "Answered" }, { key: "CP-7", title: "Another" }]);
      },
      onAgentStart: () => during.push(listed()?.waiting.map(({ key }) => key)),
    });

    expect(during[0]).toEqual(["CP-7"]);
  });

  // BP-1278
  describe("a run a person stopped from its task", () => {
    const stopFor = (task: ClaimedTask, runId = task.runId) => ({ runId, projectId: task.projectId, taskId: task.taskId, by: "Ann" });
    type Channels = { heartbeat: HeartbeatDeps; control: ControlDeps };

    it.each<[string, (channels: Channels, stop: ReturnType<typeof stopFor>) => void]>([
      ["the heartbeat", ({ heartbeat }, stop) => heartbeat.onStops?.([stop])],
      ["the stream", ({ control }, stop) => control.onStop?.(stop)],
    ])("ends that run alone when %s says so, and runs the next task", async (_channel, tell) => {
      let channels: Channels | undefined;
      const run = await runOneTask(undefined, undefined, {
        tasks: [CLAIMED, { ...NEXT_TASK, runId: "run-next" }],
        onChannels: (wired) => (channels = wired),
        onAgentStart: () => channels && tell(channels, stopFor(CLAIMED)),
      });

      expect(run.api.release.mock.calls).toEqual([["p1", "t1", { stoppedRun: SERVER_RUN_ID }]]);
      expect(run.api.comment).toHaveBeenCalledWith("p1", "t1", expect.stringContaining("The run was stopped by Ann."));
      // The next one reached its own verdict, though the same stop was repeated while it ran
      expect(run.api.setStatus).toHaveBeenCalledWith("p1", NEXT_TASK.taskId, "in_review");
    });

    it("ends it on the answer to a phase report", async () => {
      const run = await runOneTask(async (event) => ({
        applied: true,
        ...(event.phase === "agent" || event.phase.startsWith("step:") ? { stops: [stopFor(CLAIMED)] } : {}),
      }));

      expect(run.api.release).toHaveBeenCalledWith("p1", "t1", { stoppedRun: SERVER_RUN_ID });
      expect(run.phases.some((phase) => phase.startsWith("gates:"))).toBe(false);
    });

    it("keeps a stop that arrives before the run begins, and starts no agent", async () => {
      let channels: Channels | undefined;
      let minted = "";
      const run = await runOneTask(undefined, undefined, {
        echoRunIds: true,
        onChannels: (wired) => (channels = wired),
        onClaim: (runId) => {
          minted ||= runId;
          if (runId === minted) channels?.heartbeat.onStops?.([stopFor(CLAIMED, runId)]);
        },
      });

      expect(run.claimed).toBe(false);
      expect(run.api.release.mock.calls).toEqual([["p1", "t1", { stoppedRun: minted }]]);
    });

    it("can cut short the fetch a worktree begins with, and never what clears one away", async () => {
      const spawned: { args: string[]; signal?: AbortSignal }[] = [];
      await runOneTask(undefined, undefined, { onSpawn: (args, { signal }) => spawned.push({ args, signal }) });

      const fetches = spawned.filter(({ args }) => args.includes("fetch"));
      const worktrees = spawned.filter(({ args }) => args.includes("worktree"));
      expect(fetches.length).toBeGreaterThan(0);
      expect(fetches.every(({ signal }) => signal)).toBe(true);
      expect(worktrees.length).toBeGreaterThan(0);
      expect(worktrees.some(({ signal }) => signal)).toBe(false);
    });

    it("ends a run an earlier process of this worker died with, and says so", async () => {
      const run = await runOneTask(undefined, undefined, {
        tasks: [],
        onChannels: ({ heartbeat }) => heartbeat.onStops?.([stopFor(CLAIMED, "run-of-the-dead")]),
      });

      expect(run.api.release).toHaveBeenCalledWith("p1", "t1", { stoppedRun: "run-of-the-dead" });
      expect(run.api.comment).toHaveBeenCalledWith("p1", "t1", expect.stringMatching(/stopped by Ann.*had restarted/));
    });

    it("ends a run across several repositories too", async () => {
      let channels: Channels | undefined;
      const run = await runOneTask(undefined, undefined, {
        repos: [REPO, OTHER_REPO],
        assignments: [{ project: "p1", remote: REMOTE, repositories: [{ id: "r-demo", name: "demo", remote: REMOTE }, { id: "r-other", name: "other", remote: OTHER_REMOTE }] }],
        onChannels: (wired) => (channels = wired),
        onAgentStart: () => channels?.heartbeat.onStops?.([stopFor(CLAIMED)]),
      });

      expect(run.api.release.mock.calls).toEqual([["p1", "t1", { stoppedRun: SERVER_RUN_ID }]]);
      expect(run.api.comment.mock.calls).toEqual([["p1", "t1", expect.stringMatching(/stopped by Ann\.\s+Nothing had been committed/)]]);
    });

    it("does not say the worker restarted when only the answer to its claim was lost", async () => {
      let channels: Channels | undefined;
      let lost = "";
      const run = await runOneTask(undefined, undefined, {
        tasks: [],
        onChannels: (wired) => (channels = wired),
        onClaim: (runId) => {
          lost = runId;
          throw new Error("socket hang up");
        },
        onSleep: () => channels?.heartbeat.onStops?.([stopFor(CLAIMED, lost)]),
        passes: 2,
      });

      expect(run.api.release).toHaveBeenCalledWith("p1", "t1", expect.objectContaining({ stoppedRun: expect.any(String) }));
      expect(run.api.comment.mock.calls[0][2]).toContain("never reached it");
      expect(run.api.comment.mock.calls[0][2]).not.toContain("restarted");
    });

    it("keeps that lost answer in mind however often the board then refuses a claim", async () => {
      let channels: Channels | undefined;
      let lost = "";
      let polls = 0;
      const run = await runOneTask(undefined, undefined, {
        tasks: [],
        onChannels: (wired) => (channels = wired),
        onClaim: (runId) => {
          if (lost) throw new ClaimRefused("no column to take from");
          lost = runId;
          throw new Error("socket hang up");
        },
        onSleep: () => {
          if (++polls === 55) channels?.heartbeat.onStops?.([stopFor(CLAIMED, lost)]);
        },
        passes: 56,
      });

      expect(run.api.claim.mock.calls.length).toBeGreaterThan(51);
      expect(run.api.comment.mock.calls[0][2]).toContain("never reached it");
    });

    it("tells the person later when the comment on such a run does not get through", async () => {
      const run = await runOneTask(undefined, undefined, {
        tasks: [],
        commentsRefused: 1,
        passes: 2,
        onChannels: ({ heartbeat }) => heartbeat.onStops?.([stopFor(CLAIMED, "run-of-the-dead")]),
      });

      expect(run.api.comment).toHaveBeenCalledTimes(2);
      expect(run.api.comment.mock.calls[1]).toEqual(run.api.comment.mock.calls[0]);
    });

    it("does not wait for another task's report", async () => {
      const other = { kind: "status", projectId: "p1", taskId: "t-other", status: "in_review" };
      const run = await runOneTask(undefined, undefined, {
        tasks: [],
        outbox: JSON.stringify({ op: other, attempts: 0 }) + "\n",
        onChannels: ({ heartbeat }) => heartbeat.onStops?.([stopFor(CLAIMED, "run-of-the-dead")]),
      });

      expect(run.api.release).toHaveBeenCalledWith("p1", "t1", { stoppedRun: "run-of-the-dead" });
    });

    it("leaves that run alone while its own ending may still be in the outbox", async () => {
      const ending = { kind: "status", projectId: "p1", taskId: "t1", status: "in_review" };
      const run = await runOneTask(undefined, undefined, {
        tasks: [],
        outbox: JSON.stringify({ op: ending, attempts: 0 }) + "\n",
        onChannels: ({ heartbeat }) => heartbeat.onStops?.([stopFor(CLAIMED, "run-of-the-dead")]),
      });

      expect(run.api.release).not.toHaveBeenCalled();
      expect(run.api.setStatus).toHaveBeenCalledWith("p1", "t1", "in_review");
    });
  });

  describe("a task taken from the run that holds it", () => {
    it("stops the run when the server says it no longer holds the task", async () => {
      const run = await runOneTask(async (event) => ({ applied: event.phase !== "agent" }));

      // released, not gate-rejected: the run ended where the refusal arrived
      expect(run.api.release).toHaveBeenCalledWith("p1", "t1");
      expect(run.api.setStatus).not.toHaveBeenCalledWith("p1", "t1", "in_review");
      expect(run.phases.some((phase) => phase.startsWith("gates:"))).toBe(false);
      // said once, not once per phase still in flight while the run unwinds
      const lost = run.logError.mock.calls.filter(([message]) =>
        message.includes("no longer has run")
      );
      expect(lost).toHaveLength(1);
    });

    // The server answers applied:false for an overtaken event too, and a post that settles after
    // its own run has ended is indistinguishable from one. Ending the run in flight on it would
    // kill the next task's run — real work, for a refusal that concerns the previous one.
    it("leaves the run in flight alone when the refusal belongs to the run before it", async () => {
      let deliverLate = (): void => {};
      const late = new Promise<{ applied: boolean }>((resolve) => {
        deliverLate = () => resolve({ applied: false });
      });

      const run = await runOneTask(
        async (event) =>
          event.taskId === "t1" && event.phase === "agent" ? late : { applied: true },
        undefined,
        {
          tasks: [CLAIMED, NEXT_TASK],
          // the first task's refusal lands while the second task's run is the one in flight
          onAgentStart: (nth) => {
            if (nth === 2) deliverLate();
          },
        }
      );

      expect(run.api.setStatus).toHaveBeenCalledWith("p1", "t2", "in_review");
      expect(run.api.release).not.toHaveBeenCalled();
      expect(run.logError).not.toHaveBeenCalledWith(expect.stringContaining("no longer has run"));
    });

    it("aborts nothing when the refusal lands with no run in flight at all", async () => {
      let deliverLate = (): void => {};
      const late = new Promise<{ applied: boolean }>((resolve) => {
        deliverLate = () => resolve({ applied: false });
      });

      const run = await runOneTask(async (event) =>
        event.phase === "agent" ? late : { applied: true }
      );

      // the loop has stopped by now, so there is no run for a refusal to be about
      deliverLate();
      await new Promise((resolve) => setImmediate(resolve));

      expect(run.api.setStatus).toHaveBeenCalledWith("p1", "t1", "in_review");
      expect(run.logError).not.toHaveBeenCalledWith(expect.stringContaining("no longer has run"));
    });
  });

  // BP-1067. A project that lists several repositories is bound in all of them or in none.
  describe("a project that lists several repositories", () => {
    const BOTH = [
      { id: "r-demo", name: "demo", remote: REMOTE },
      { id: "r-other", name: "other", remote: OTHER_REMOTE },
    ];
    const several = (repositories = BOTH) => [{ project: "p1", remote: REMOTE, repositories }];

    it("binds every repository and claims the project", async () => {
      const run = await runOneTask(undefined, undefined, { repos: [REPO, OTHER_REPO], assignments: several() });

      expect(run.bindingErrors.join(" ")).toBe("");
      const [project] = run.localConfig?.().projects ?? [];
      expect(project.project).toBe("p1");
      expect(project.blocked).toBe("");
      expect(run.api.claim).toHaveBeenCalled();
    });

    // BP-1292
    it("records what it pushed to each repository apart", async () => {
      const delivering: ClaimedTask = {
        ...CLAIMED,
        agent: {
          agentId: "a1",
          name: "Pushes",
          sequence: [
            { key: "implement", kind: "step", name: "Implement", prompt: "make the change", capability: "edit" },
            { key: "push", kind: "step", name: "Push", deterministic: true },
          ],
        },
      };
      const run = await runOneTask(undefined, undefined, {
        repos: [REPO, OTHER_REPO],
        assignments: several(),
        tasks: [delivering],
        deliverable: true,
      });

      expect(run.pushedCommits().map((entry) => entry.repository)).toEqual(["owner/repo", "owner/other"]);
      for (const entry of run.pushedCommits()) expect(entry.made).toEqual(entry.commits);
    });

    it("binds none of them when one is not on this machine, and names the repository", async () => {
      const run = await runOneTask(undefined, undefined, {
        repos: [REPO],
        assignments: several([BOTH[0], { id: "r-gone", name: "gone", remote: "git@github.com:someone/else.git" }]),
      });

      expect(run.localConfig?.().projects).toEqual([]);
      expect(run.bindingErrors.join(" ")).toMatch(
        /p1: no checkout of git@github\.com:someone\/else\.git on this machine \(repository git@github\.com:someone\/else\.git\)/
      );
    });

    it("refuses two entries that resolve to one checkout", async () => {
      const run = await runOneTask(undefined, undefined, {
        repos: [REPO],
        assignments: several([BOTH[0], { id: "r-twin", name: "twin", remote: REMOTE }]),
      });

      expect(run.localConfig?.().projects).toEqual([]);
    });

    // checkRepo judges each checkout, and one that cannot pass the gates keeps them off the project
    it("keeps the gates off the project when any one checkout fails them, saying which", async () => {
      const run = await runOneTask(undefined, undefined, {
        repos: [REPO, OTHER_REPO],
        assignments: several(),
        readFile: (path) =>
          path.startsWith(OTHER_REPO) && path.endsWith("package.json")
            ? JSON.stringify({ scripts: { test: "vitest" } })
            : path.endsWith("package.json")
              ? JSON.stringify({ scripts: { build: "tsc", test: "vitest" } })
              : path.endsWith("package-lock.json")
                ? "{}"
                : null,
      });

      const refusal = run.logError.mock.calls.map(([line]) => String(line)).find((line) => line.includes("for project p1"));
      expect(refusal).toContain(`${OTHER_REMOTE}:`);
      expect(refusal).not.toContain(`${REMOTE}:`);
      const rows = run.heartbeatDeps?.preflight?.()?.checks.filter((c) => c.name.endsWith(" checkout")) ?? [];
      expect(rows.map((c) => c.name)).toEqual(["other checkout"]);
      expect(rows[0].detail).toMatch(/^no build script\. /);
      expect(run.api.claim.mock.calls[0][4]?.gates).toEqual(["build", "test-run"]);
      // The board is told which project and why, each checkout named by its remote, never its path
      expect(run.gatesRefused.at(-1)).toEqual([{ project: "p1", reason: `${OTHER_REMOTE}: no build script` }]);
    });

    // BP-1101: the gates run npm on whatever node is first on the PATH they are given
    describe("the Node the gates would run on", () => {
      const manifest = (engines?: { node: string }) =>
        JSON.stringify({ scripts: { build: "tsc", test: "vitest" }, ...(engines ? { engines } : {}) });
      const files = (engines?: { node: string }) => (path: string) =>
        path.endsWith("package.json") ? manifest(engines) : path.endsWith("package-lock.json") ? "{}" : null;

      it("claims no agent with a build or test gate from a checkout that needs a newer Node than the gates would have", async () => {
        const run = await runOneTask(undefined, undefined, {
          readFile: files({ node: ">=26" }),
          gateNode: { path: "/nvm/22/bin/node", version: "22.22.1" },
          tasks: [],
        });

        const row = run.heartbeatDeps?.preflight?.()?.checks.find((c) => c.name === "demo checkout");
        expect(row?.detail).toMatch(/demo needs Node >=26.*22\.22\.1 \(\/nvm\/22\/bin\/node\)/);
        expect(row?.detail).not.toContain(REPO);
        expect(run.api.claim.mock.calls[0][4]?.gates).toEqual(["build", "test-run"]);
        // The board is told the checkout by its name, never where it is on this machine
        expect(run.gatesRefused.at(-1)).toEqual([{ project: "p1", reason: expect.stringMatching(/^demo needs Node >=26/) }]);
        expect(JSON.stringify(run.gatesRefused)).not.toContain(REPO);
      });

      it("claims when the node the gates would run on satisfies it", async () => {
        const run = await runOneTask(undefined, undefined, {
          readFile: files({ node: ">=26" }),
          gateNode: { path: "/opt/homebrew/bin/node", version: "26.8.1" },
        });

        expect(run.localConfig?.().projects.map((p) => p.blocked)).toEqual([""]);
        expect(run.claimed).toBe(true);
      });

      it("does not block when the node found does not answer --version, or answers nonsense", async () => {
        for (const answer of [{ code: 1 }, { stdout: "not a version" }, { code: 0, stdout: "" }]) {
          const run = await runOneTask(undefined, undefined, {
            readFile: files({ node: ">=26" }),
            gateNode: { path: "/nvm/22/bin/node", version: "22.22.1", ...answer },
          });

          expect(run.localConfig?.().projects.map((p) => p.blocked)).toEqual([""]);
        }
      });

      it("does not refuse a node newer than the range names, which npm only warns about", async () => {
        const run = await runOneTask(undefined, undefined, {
          readFile: files({ node: "^18 || ^20" }),
          gateNode: { path: "/opt/homebrew/bin/node", version: "26.8.1" },
        });

        expect(run.localConfig?.().projects.map((p) => p.blocked)).toEqual([""]);
      });

      it("asks nothing of a checkout that names no Node", async () => {
        const run = await runOneTask(undefined, undefined, {
          readFile: files(),
          gateNode: { path: "/nvm/22/bin/node", version: "22.22.1" },
        });

        expect(run.localConfig?.().projects.map((p) => p.blocked)).toEqual([""]);
      });
    });

    // BP-1257
    it("records what a run pushed under the board's own id of each repository", async () => {
      const sequence = [
        { key: "implement", kind: "step", name: "Implement", prompt: "p", capability: "edit" },
        { key: "push", kind: "step", name: "Push", deterministic: true },
      ] as ClaimedTask["agent"]["sequence"];
      const run = await runOneTask(undefined, undefined, {
        repos: [REPO, OTHER_REPO],
        assignments: several(),
        deliverable: true,
        tasks: [{ ...CLAIMED, agent: { agentId: "a1", name: "Pushes", sequence } }],
      });

      expect(run.api.postRun.mock.calls[0]?.[1]).toMatchObject({ pushedCommits: [{ repositoryId: "r-demo" }, { repositoryId: "r-other" }] });
    });

    it.each([[true], [undefined]])("reads what the instruction files import only in a run that was told remarks: %s", async (sentBack) => {
      const sequence = [
        { key: "implement", kind: "step", name: "Implement", prompt: "p", capability: "edit" },
        { key: "protected-paths", kind: "gate", name: "Protected files", gateKind: "protected-paths" },
      ] as ClaimedTask["agent"]["sequence"];
      const lastQuestion = { refused: false, text: "Sent back", askedAt: "", answers: [], olderLeftOut: false, sentBack };
      const read: string[] = [];
      await runOneTask(undefined, undefined, {
        repos: [REPO, OTHER_REPO],
        assignments: several(),
        deliverable: true,
        tasks: [{ ...CLAIMED, lastQuestion, agent: { agentId: "a1", name: "Guards", sequence } }],
        answerRun: (_command, args) => {
          if (args.includes("cat-file")) read.push("imports");
          const stdout = args.includes("ls-tree") ? `100644 blob ${BASE_SHA}\tCLAUDE.md\0` : args.includes("cat-file") ? `${BASE_SHA} blob 0\n\n` : "";
          return stdout ? { code: 0, stdout, stderr: "", timedOut: false } : undefined;
        },
      });

      expect(read.length > 0).toBe(Boolean(sentBack));
    });

    it("reaps what an earlier run left in every checkout, not only the primary's", async () => {
      const several = await runOneTask(undefined, undefined, { tasks: [], repos: [REPO, OTHER_REPO], assignments: [{ project: "p1", remote: REMOTE, repositories: BOTH }] });
      const one = await runOneTask(undefined, undefined, { tasks: [] });
      const listings = (calls: string[][]) => calls.filter((c) => c.includes("worktree") && c.includes("list")).length;

      expect(listings(one.everyCall)).toBe(1);
      expect(listings(several.everyCall)).toBe(2);
    });

    it("leaves a project with one repository exactly as it was", async () => {
      const run = await runOneTask(undefined, undefined, {});

      expect(run.localConfig?.().projects.map((p) => p.blocked)).toEqual([""]);
      expect(run.claimed).toBe(true);
    });
  });

  // The invariant the whole change exists to protect, and the one that had no test: an assignment
  // naming a remote this machine does not have must bind nothing and say why.
  describe("the server can never name a directory here", () => {
    it("binds nothing and reports the reason when the remote is not on this machine", async () => {
      const run = await runOneTask(undefined, undefined, {
        assignmentRemote: "git@github.com:someone/else.git",
      });

      expect(run.claimed).toBe(false);
      expect(run.bindingErrors.join(" ")).toMatch(/no checkout of git@github\.com:someone\/else\.git/);
    });

    // The gates run `npm ci` and `npm run build` unconditionally, so a repository without a
    // lockfile or without those scripts fails every task forever. It can only be checked once a
    // repository is bound, so the report has to pick it up on rebind rather than at startup.
    it("adds the bound repository's own shortcomings to the report", async () => {
      const run = await runOneTask(undefined, undefined, {
        readFile: (path) =>
          path.endsWith("package.json") ? JSON.stringify({ scripts: { test: "vitest" } }) : null,
      });

      // One warning named for the checkout, not a failure per file: the machine still claims, and
      // the fleet page prints every row as a sentence (BP-1164)
      const report = run.heartbeatDeps?.preflight?.();
      expect(report?.ok).toBe(true);
      expect(report?.checks.filter((c) => c.name === "package-lock.json" || c.name.endsWith(" script"))).toEqual([
        expect.objectContaining({ name: "test script", ok: true }),
      ]);
      expect(report?.checks.find((c) => c.name === "demo checkout")).toEqual({
        name: "demo checkout",
        ok: true,
        warn: true,
        detail: "no package-lock.json or build script. A task whose agent has a build or test gate is not claimed here",
      });
      expect(run.gatesRefused.at(-1)).toEqual([{ project: "p1", reason: "no package-lock.json or build script" }]);
    });

    it("tells the board no project's gates are refused when the checkout can run them", async () => {
      const run = await runOneTask();

      expect(run.gatesRefused.length).toBeGreaterThan(0);
      expect(run.gatesRefused.at(-1)).toEqual([]);
    });

    // BP-379. Found by running it: MP-75 was claimed from a repository with no lockfile and no
    // test script, an agent worked for sixteen minutes, and the run died at a gate whose reason
    // checkRepo had already reported at binding time.
    it("claims no agent with a build or test gate from a repository its own checks already failed", async () => {
      const run = await runOneTask(undefined, undefined, {
        readFile: (path) =>
          path.endsWith("package.json") ? JSON.stringify({ scripts: { lint: "eslint" } }) : null,
        tasks: [],
      });

      expect(run.api.claim).toHaveBeenCalled();
      expect(run.api.claim.mock.calls[0][4]?.gates).toEqual(["build", "test-run"]);
    });

    it("tells the board nothing about gates for a repository that passes its checks", async () => {
      const run = await runOneTask(undefined, undefined, { tasks: [] });

      expect(run.api.claim.mock.calls[0][4]).toBeUndefined();
    });

    // A board older than BP-1164 ignores the field and hands out an agent with a build gate anyway
    describe("on a board that does not step over the gates", () => {
      const lint = (path: string) => (path.endsWith("package.json") ? JSON.stringify({ scripts: { lint: "eslint" } }) : null);

      it("hands back, refunded, a task whose agent has one, runs nothing, and stops claiming from the project", async () => {
        const run = await runOneTask(undefined, undefined, { readFile: lint, boardIgnoresGates: true, tasks: [CLAIMED, CLAIMED], passes: 3, clockJumpOnSleepMs: 60_000 });

        expect(run.api.release).toHaveBeenCalledTimes(1);
        expect(run.api.release).toHaveBeenCalledWith("p1", CLAIMED.taskId, { refund: true });
        expect(run.claudeArgs).toEqual([]);
        expect(run.api.claim).toHaveBeenCalledTimes(1);
        expect(run.logError).toHaveBeenCalledWith(expect.stringContaining("the board does not step over agents that have one"));
        const [project] = run.localConfig?.().projects ?? [];
        expect(project.blocked).toMatch(/has no package-lock\.json.*the board does not step over agents that have one; upgrade it and restart this worker/);
        expect(project.held).toEqual([]);
      });

      it("still runs a task whose agent has neither gate", async () => {
        const plain = { ...CLAIMED, agent: { ...CLAIMED.agent, sequence: CLAIMED.agent.sequence.filter((entry) => entry.gateKind !== "build" && entry.gateKind !== "test-run") } };

        const run = await runOneTask(undefined, undefined, { readFile: lint, boardIgnoresGates: true, tasks: [plain] });

        expect(run.api.release).not.toHaveBeenCalledWith("p1", CLAIMED.taskId, { refund: true });
        expect(run.claudeArgs.length).toBeGreaterThan(0);
      });

      it("runs such a task once the checkout is fixed, without a restart, rather than handing it back every poll", async () => {
        let fixed = false;
        const read = (path: string) =>
          path.endsWith("package-lock.json")
            ? fixed ? "{}" : null
            : path.endsWith("package.json")
              ? JSON.stringify({ scripts: fixed ? { build: "tsc", test: "vitest" } : { lint: "eslint" } })
              : existsSync(path) ? readFileSync(path, "utf8") : null;

        const run = await runOneTask(undefined, undefined, {
          readFile: read,
          boardIgnoresGates: true,
          tasks: [CLAIMED, CLAIMED],
          passes: 3,
          clockJumpOnSleepMs: 60_000,
          onSleep: () => {
            fixed = true;
          },
        });

        expect(run.api.release).toHaveBeenCalledTimes(1);
        expect(run.claudeArgs.length).toBeGreaterThan(0);
      });

      // The control: the same task, from a board that does step over them, is never handed back
      it("keeps claiming from a board that does", async () => {
        const run = await runOneTask(undefined, undefined, { readFile: lint, tasks: [], passes: 3, clockJumpOnSleepMs: 60_000 });

        expect(run.api.claim.mock.calls.length).toBeGreaterThan(1);
        expect(run.api.release).not.toHaveBeenCalled();
      });
    });

    it("says which project it is refusing, and why, rather than idling silently", async () => {
      const run = await runOneTask(undefined, undefined, {
        readFile: (path) =>
          path.endsWith("package.json") ? JSON.stringify({ scripts: { lint: "eslint" } }) : null,
      });

      expect(run.logError).toHaveBeenCalledWith(
        expect.stringContaining("not claiming tasks with a build or test gate for project p1")
      );
      expect(run.logError).toHaveBeenCalledWith(expect.stringContaining("package-lock.json"));
    });

    // The comment on the loop that writes this line promises it is said once per binding rather
    // than once per poll. It was not: rebind clears `unusable` and re-reports it every refresh, so
    // a machine beside a repository the gates refuse wrote the same line every thirty seconds for
    // weeks — 40 MB of it on the machine this was found on.
    it("says it once while the reason has not changed, not once every refresh", async () => {
      const run = await runOneTask(undefined, undefined, {
        readFile: (path) =>
          path.endsWith("package.json") ? JSON.stringify({ scripts: { lint: "eslint" } }) : null,
        passes: 2,
        clockJumpOnSleepMs: 31_000,
      });

      const refusals = run.logError.mock.calls.filter(
        ([line]) => typeof line === "string" && line.includes("not claiming tasks with a build or test gate for project p1")
      );
      expect(refusals).toHaveLength(1);
    });

    // BP-688. The same class PR #415 fixed for a gate refusal, on the neighbouring site: a
    // repos.json this worker cannot read is asked about again every refresh, and used to be logged
    // every time — the identical every-30s pileup, just from a file read rather than a gate.
    it("says a broken repos.json once while the reason has not changed, not once every refresh", async () => {
      const run = await runOneTask(undefined, undefined, {
        // Written after the harness's own valid repos.json, so this is what repoInventory actually
        // reads: invalid JSON, which fails the same way on every pass.
        stateFiles: { "repos.json": "not json" },
        passes: 2,
        clockJumpOnSleepMs: 31_000,
      });

      const failures = run.logError.mock.calls.filter(
        ([line]) => typeof line === "string" && line.includes("could not read repos.json")
      );
      expect(failures).toHaveLength(1);
    });

    // BP-1073. The server decides a claim from the capabilities of the request itself, and the policy
    // read is one of the requests that has to say them.
    it("says what it can do when it asks the server for its policy", async () => {
      const seen: Record<string, string>[] = [];
      await runOneTask(undefined, undefined, {
        fetchImpl: async (url, init) => {
          if (/\/api\/workers\/[0-9a-f]{24}$/.test(String(url)) && init?.headers) seen.push(init.headers as Record<string, string>);
          throw new Error("fetch failed: ECONNREFUSED");
        },
      });

      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((headers) => headers["X-CP-Capabilities"] === "gate-commands,stop-run,plan-step,continue-pull-request,correct-ci,board-rules,skills,multi-repository,agent-claude")).toBe(true);
    });

    // BP-688. The third site of the same class: a server this worker cannot reach at all (as
    // opposed to one that answers 403) is asked about again every refresh too.
    it("says an unreachable server once while the reason has not changed, not once every refresh", async () => {
      const run = await runOneTask(undefined, undefined, {
        fetchImpl: async () => {
          throw new Error("fetch failed: ECONNREFUSED");
        },
        passes: 2,
        clockJumpOnSleepMs: 31_000,
      });

      const failures = run.logError.mock.calls.filter(
        ([line]) =>
          typeof line === "string" && line.includes("could not refresh worker policy")
      );
      expect(failures).toHaveLength(1);
    });

    // BP-688 review. The dedupe's other half, unverified until now: a reason that comes back after
    // recovering has to be said again, not swallowed forever because it happens to match the last
    // one this process ever logged. Mutating repos.json mid-run is the only way to see it, since
    // recovering means the read has to actually start succeeding.
    it("says a broken repos.json again after it recovers and breaks the same way", async () => {
      const run = await runOneTask(undefined, undefined, {
        stateFiles: { "repos.json": "not json" },
        passes: 3,
        clockJumpOnSleepMs: 31_000,
        onSleep: (stateDir, sleepIndex) => {
          const path = join(stateDir, "repos.json");
          if (sleepIndex === 0) writeFileSync(path, JSON.stringify({ repos: [REPO] }), { mode: 0o600 });
          if (sleepIndex === 1) writeFileSync(path, "not json", { mode: 0o600 });
        },
      });

      const failures = run.logError.mock.calls.filter(
        ([line]) => typeof line === "string" && line.includes("could not read repos.json")
      );
      expect(failures).toHaveLength(2);
    });

    // BP-776. repos.json is this machine's own file, so a server that refuses the GET must not
    // freeze what the heartbeat reports: a checkout granted mid-run reaches the next refresh.
    it("re-reads repos.json on every refresh even while the server refuses the GET", async () => {
      const run = await runOneTask(undefined, undefined, {
        fetchImpl: async () => ({ ok: false, status: 403 }) as unknown as Response,
        stateFiles: { "repos.json": "not json" },
        passes: 2,
        clockJumpOnSleepMs: 31_000,
        onSleep: (stateDir, sleepIndex) => {
          if (sleepIndex === 0) {
            writeFileSync(join(stateDir, "repos.json"), JSON.stringify({ repos: [REPO] }), {
              mode: 0o600,
            });
          }
        },
      });

      expect(run.heartbeatDeps?.repos?.()).toEqual([expect.objectContaining({ path: REPO })]);
    });

    // The same half, for the neighbouring site: a server that comes back and then goes away again
    // with the identical message must not go silent the second time.
    it("says an unreachable server again after it recovers and fails the same way", async () => {
      let call = 0;
      const run = await runOneTask(undefined, undefined, {
        fetchImpl: async () => {
          call += 1;
          if (call === 2) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ assignments: [] }),
            } as unknown as Response;
          }
          throw new Error("fetch failed: ECONNREFUSED");
        },
        passes: 3,
        clockJumpOnSleepMs: 31_000,
      });

      const failures = run.logError.mock.calls.filter(
        ([line]) =>
          typeof line === "string" && line.includes("could not refresh worker policy")
      );
      expect(failures).toHaveLength(2);
    });

    // Review of the test above: it only exercised the reset on the full-success path
    // (decisionsAsOf/lastPolicyRefreshError inside the try block), never the one added to the
    // !response.ok branch — a 403 answers the fetch (the server IS reachable), which is exactly
    // when a stale "could not refresh worker policy" must not go on silencing a genuine one.
    it("says an unreachable server again after a 403 in between, not only after a 200", async () => {
      let call = 0;
      const run = await runOneTask(undefined, undefined, {
        fetchImpl: async () => {
          call += 1;
          if (call === 2) {
            return { ok: false, status: 403 } as unknown as Response;
          }
          throw new Error("fetch failed: ECONNREFUSED");
        },
        passes: 3,
        clockJumpOnSleepMs: 31_000,
      });

      const failures = run.logError.mock.calls.filter(
        ([line]) =>
          typeof line === "string" && line.includes("could not refresh worker policy")
      );
      expect(failures).toHaveLength(2);
    });

    // `blocked` answers "why is this machine sitting on a project and doing nothing", and a checkout
    // that cannot run the gates no longer stops the project (BP-1164)
    it("does not call the project blocked on the socket, since it is still claimed from, and says which agents it skips and why", async () => {
      const run = await runOneTask(undefined, undefined, {
        readFile: (path) =>
          path.endsWith("package.json") ? JSON.stringify({ scripts: { lint: "eslint" } }) : null,
      });

      const [project] = run.localConfig?.().projects ?? [];
      expect(project.blocked).toBe("");
      expect(project.held).toEqual([
        {
          agent: "Every agent with a build or test gate",
          reason: expect.stringContaining("has no package-lock.json"),
          lifts: expect.stringContaining("once the checkout is fixed"),
        },
      ]);
    });

    it("says nothing of the gates on the socket for a checkout that passes", async () => {
      const run = await runOneTask(undefined, undefined, {});

      expect(run.localConfig?.().projects[0].held).toEqual([]);
    });

    /**
     * BP-504. The same key, planted after the checkout was bound — minutes pass between binding one
     * and claiming against it, and the agent of an earlier run is what writes it. The run refuses
     * before `git worktree add` checks anything out, and the project is then quarantined, because
     * refusing alone leaves the loop claiming the same clone on the next pass for ever.
     */
    /**
     * BP-517. The same key, seen at binding time, where an operator is watching and nothing has
     * been claimed. Before this, `bindRepository` judged the checkout by a list of its own that
     * could not see the worktree scope and did not judge `include.path`, so a checkout carrying
     * either bound cleanly and was refused by the run instead — which since BP-504 quarantines the
     * project and every sibling bound to the same path until the worker is restarted.
     */
    it("refuses to bind a checkout whose config carries a key git would run", async () => {
      const run = await runOneTask(undefined, undefined, {
        scopedConfig: scopedConfigListZ("filter.z.smudge=touch /tmp/pwned", "worktree"),
      });

      expect(run.api.claim).not.toHaveBeenCalled();
      expect(run.bindingErrors.join(" ")).toContain("filter.z.smudge");
      expect(
        run.everyCall.some((call) => call.join(" ").includes("worktree add")),
        "the worktree was created anyway"
      ).toBe(false);
    });

    describe("a checkout carrying a key git would run on checkout", () => {
      const PLANTED = scopedConfigListZ("filter.z.smudge=touch /tmp/pwned", "worktree");

      it("does not claim for that project again on the next pass", async () => {
        const run = await runOneTask(undefined, undefined, {
          scopedConfig: PLANTED,
          plantAfterBind: true,
          tasks: [CLAIMED, CLAIMED],
          passes: 2,
        });

        expect(run.api.claim).toHaveBeenCalledTimes(1);
      });

      // The control, and the reason the assertion above is about quarantine rather than about the
      // loop merely backing off: with nothing planted, the same budget claims again. Counted as
      // "more than once" rather than exactly twice — a pass that claimed something does not sleep
      // before the next one, so the sleep budget is not the pass count.
      it("keeps claiming over the same budget when nothing is planted", async () => {
        const run = await runOneTask(undefined, undefined, {
          tasks: [CLAIMED, CLAIMED],
          passes: 2,
        });

        expect(run.api.claim.mock.calls.length).toBeGreaterThan(1);
      });

      /**
       * The rebind is what would undo this, and it is why the map is not cleared there the way
       * `unusable` is: that one is recomputed from a static check, while this one records that
       * something planted an executable key in a checkout this machine binds. A re-scan reading
       * clean thirty seconds later is exactly what re-planting produces.
       */
      it("stays quarantined across a rebind", async () => {
        const run = await runOneTask(undefined, undefined, {
          scopedConfig: PLANTED,
          plantAfterBind: true,
          tasks: [CLAIMED, CLAIMED],
          passes: 2,
          // Past MIN_REFRESH_INTERVAL_MS, so a later pass genuinely re-binds rather than returning
          // from the throttle
          clockJumpOnSleepMs: 60_000,
        });

        // Asserted, not assumed. Without this the test is green whether or not a rebind ever
        // happened — "no rebind" and "a rebind that preserved the quarantine" look identical from
        // the claim count — so raising the throttle constant, or changing the sleep budget, would
        // silently turn it into a copy of the test above.
        expect(run.rebinds, "no rebind happened, so this proves nothing").toBeGreaterThan(1);
        expect(run.api.claim).toHaveBeenCalledTimes(1);
      });

      // The control for the one above: the same two passes and the same clock jump, with nothing
      // planted, keep claiming — so that assertion is about the quarantine surviving and not about
      // a rebind that never happened.
      it("re-binds and keeps claiming over that same jump when nothing is planted", async () => {
        const run = await runOneTask(undefined, undefined, {
          tasks: [CLAIMED, CLAIMED],
          passes: 2,
          clockJumpOnSleepMs: 60_000,
        });

        expect(run.rebinds).toBeGreaterThan(1);
        expect(run.api.claim.mock.calls.length).toBeGreaterThan(1);
      });

      it("never checks anything out of the poisoned clone", async () => {
        const run = await runOneTask(undefined, undefined, { scopedConfig: PLANTED, plantAfterBind: true });

        expect(
          run.everyCall.some((call) => call.join(" ").includes("worktree add")),
          "the worktree was created anyway"
        ).toBe(false);
      });

      /**
       * The quarantine is keyed on the CHECKOUT, and this is why: `rebind` resolves a project's
       * repository by remote, so several projects can share one path — and the poison is in that
       * path's config, not in any project. Keyed per project, each sibling paid its own claim, its
       * own refusal and its own window against a clone the machine already knew about.
       */
      it("covers every project bound to the same checkout, not only the one that hit it", async () => {
        const run = await runOneTask(undefined, undefined, {
          scopedConfig: PLANTED,
          plantAfterBind: true,
          assignments: [
            { project: "p1", remote: REMOTE },
            { project: "p2", remote: REMOTE },
          ],
        });

        const blocked = run.localConfig?.().projects ?? [];
        expect(blocked).toHaveLength(2);
        for (const project of blocked) {
          expect(project.blocked, `project ${project.project} was left claimable`).toContain(
            "filter.z.smudge"
          );
        }
      });

      /**
       * And it is only the poisoned checkout. Every test above proves the quarantine reaches far
       * enough — siblings on the same path, a second poisoned path — and none of them proved it
       * stops there: quarantining every bound checkout on the machine the moment one is poisoned
       * left the whole suite green. A machine with two repositories would go silent on both, and
       * the second one is not compromised.
       */
      it("leaves a clean checkout on the same machine claimable", async () => {
        const run = await runOneTask(undefined, undefined, {
          repos: [REPO, OTHER_REPO],
          assignments: [
            { project: "p1", remote: REMOTE },
            { project: "p2", remote: OTHER_REMOTE },
          ],
          scopedConfig: { [REPO]: PLANTED },
          plantAfterBind: true,
          tasks: [CLAIMED, { ...CLAIMED, projectId: "p2", taskId: "t2" }],
          passes: 2,
        });

        const projects = run.localConfig?.().projects ?? [];
        expect(projects.find((project) => project.project === "p1")?.blocked).toContain(
          "filter.z.smudge"
        );
        expect(
          projects.find((project) => project.project === "p2")?.blocked,
          "the clean checkout was quarantined along with the poisoned one"
        ).toBe("");
        // And not only on the screen: it is still claimed for.
        expect(run.api.claim.mock.calls.map((call) => call[0])).toContain("p2");
      });

      // And it is per checkout rather than per machine: a second poisoned repository is quarantined
      // on its own, so "the first one wins" cannot pass for this.
      it("quarantines a second poisoned checkout too", async () => {
        const run = await runOneTask(undefined, undefined, {
          repos: [REPO, OTHER_REPO],
          assignments: [
            { project: "p1", remote: REMOTE },
            { project: "p2", remote: OTHER_REMOTE },
          ],
          scopedConfig: { [REPO]: PLANTED, [OTHER_REPO]: PLANTED },
          plantAfterBind: true,
          tasks: [CLAIMED, { ...CLAIMED, projectId: "p2", taskId: "t2" }],
          passes: 2,
        });

        const blocked = run.localConfig?.().projects ?? [];
        expect(blocked).toHaveLength(2);
        for (const project of blocked) {
          expect(project.blocked, `project ${project.project} was left claimable`).toContain(
            "filter.z.smudge"
          );
        }
      });

      /**
       * The console is where a person looks, and until this the answer lived only on the worker's
       * own stderr: the report read `ready`, `bindingError` was empty, and the project simply
       * stopped being claimed. The sibling map — projects whose checkout fails the gates — has
       * reported itself through this list since BP-379.
       */
      it("reports itself as a failed check, so the console says the machine stopped on purpose", async () => {
        const run = await runOneTask(undefined, undefined, { scopedConfig: PLANTED, plantAfterBind: true });

        const report = run.heartbeatDeps?.preflight?.();
        expect(report?.ok).toBe(false);
        const check = report?.checks.find((c) => c.name === "checkout quarantined");
        expect(check?.detail).toContain("filter.z.smudge");
        expect(check?.detail).toContain(REPO);
        expect(check?.detail, "the report does not say how to recover").toContain("restart");
      });

      // The control for the one above: a healthy machine does not report a quarantine it has not
      // made — otherwise the assertion is about a check that is always there.
      it("reports no such check when nothing is planted", async () => {
        const run = await runOneTask(undefined, undefined, {});

        const report = run.heartbeatDeps?.preflight?.();
        expect(report?.checks.some((c) => c.name === "checkout quarantined")).toBe(false);
      });

      it("says on the socket why the project is not being worked on", async () => {
        const run = await runOneTask(undefined, undefined, {
          scopedConfig: PLANTED,
          plantAfterBind: true,
        });

        const blocked = run.localConfig?.().projects[0].blocked;
        expect(blocked).toContain("filter.z.smudge");
        // The whole sentence, not the bare finding. This field sits in the menubar next to the
        // gates' detail sentences and the board's own refusal, where `filter.z.smudge (worktree)`
        // on its own says neither that the machine stopped on purpose nor what to do about it.
        expect(blocked).toContain(REPO);
        expect(blocked, "the way out is not on the screen a person is looking at").toContain(
          "restart"
        );
      });

      /**
       * The board's own refusal (BP-512) is the third reason `blocked` can carry, and unlike the
       * gate one it really can sit next to a quarantine. Not on the project that hit the poison —
       * a successful claim clears its refusal before the run starts — but on a SIBLING bound to
       * the same checkout: `p2`'s board refuses, then `p1`'s run poisons the checkout they share,
       * and `p2` is dropped from the pass before its board is ever asked again. Its refusal is
       * frozen at whatever the board last said, while the checkout is the thing an operator has to
       * go and fix, so that is what the cockpit shows.
       */
      it("shows the quarantine over a sibling's older board refusal, which outlives it", async () => {
        const run = await runOneTask(undefined, undefined, {
          scopedConfig: PLANTED,
          plantAfterBind: true,
          // p2 first: a machine fault ends the pass, so p1 has to be claimed after p2 has been
          // refused, or the refusal is never recorded and this passes for the wrong reason.
          assignments: [
            { project: "p2", remote: REMOTE },
            { project: "p1", remote: REMOTE },
          ],
          claimRefusal: { p2: "This board has no column meaning In progress, so nothing moves." },
        });

        const p2 = run.localConfig?.().projects.find((project) => project.project === "p2");
        expect(p2?.blocked, "nothing was chosen between: no reason was recorded").not.toBe("");
        expect(p2?.blocked).toContain("filter.z.smudge");
      });

      // The control: the same two projects and the same refusal, with nothing planted. Without it
      // a refusal that named a project no assignment carries would leave the assertion above
      // passing for the ordinary reason that the quarantine was the only reason set.
      it("shows the board's refusal when that is all there is", async () => {
        const run = await runOneTask(undefined, undefined, {
          assignments: [
            { project: "p2", remote: REMOTE },
            { project: "p1", remote: REMOTE },
          ],
          claimRefusal: { p2: "This board has no column meaning In progress, so nothing moves." },
        });

        const projects = run.localConfig?.().projects ?? [];
        expect(projects.find((project) => project.project === "p2")?.blocked).toBe(
          "This board has no column meaning In progress, so nothing moves."
        );
        expect(
          projects.find((project) => project.project === "p1")?.blocked,
          "the sibling was blocked too, so the refusal above is not the only thing at work"
        ).toBe("");
      });

      /**
       * Once per checkout, not once per pass: an operator reading stderr for the reason a machine
       * went quiet should find one line, not a line every poll interval for as long as the worker
       * runs.
       *
       * What makes it so is the `assignments()` filter, NOT `quarantineProject`'s own early
       * return — measured: removing that guard leaves this green, because a quarantined checkout
       * is never claimed for again, so the function is never reached a second time. The guard is
       * defensive against a caller that does not exist yet. This test pins the property an
       * operator sees; it deliberately does not pin which of the two produces it, because either
       * one alone is enough and a test that named one would be a test of the wrong thing.
       */
      it("says it once, however many passes go by", async () => {
        const run = await runOneTask(undefined, undefined, {
          scopedConfig: PLANTED,
          plantAfterBind: true,
          tasks: [CLAIMED, CLAIMED],
          passes: 3,
          clockJumpOnSleepMs: 60_000,
        });

        const quarantineLines = run.logError.mock.calls
          .map((call) => String(call[0]))
          .filter((line) => line.startsWith("quarantining "));
        expect(run.rebinds, "no rebind happened, so this proves nothing").toBeGreaterThan(1);
        expect(quarantineLines).toHaveLength(1);
      });

      it("says it in the worker's own log too, with the finding and what an operator has to do", async () => {
        const run = await runOneTask(undefined, undefined, {
          scopedConfig: PLANTED,
          plantAfterBind: true,
        });

        const said = run.logError.mock.calls.map((call) => String(call[0]));
        const line = said.find((message) => message.startsWith("quarantining "));
        // One line carrying all three: which checkout, what is in it, and the way out. Asserted on
        // the same string rather than across three calls — a reader gets one line, not a set.
        expect(line, `no quarantine line among ${JSON.stringify(said)}`).toBeDefined();
        expect(line).toContain(REPO);
        expect(line).toContain("filter.z.smudge");
        // The way out, in whatever words the repair took: "remove the key" for a planted one,
        // "set user.name and user.email" for a config that names no identity (BP-516).
        expect(line).toContain("restart this worker");
      });

      /**
       * The task is not the one at fault, and nothing ever resets execution.attempts.
       *
       * "release was called" is not the assertion: `reporter.requeued` releases too, with
       * `{ refund: false }`, which is exactly the charging this must not do. So the absence of that
       * option is what says the attempt came back.
       */
      it("hands the task back rather than charging it for the machine's compromise", async () => {
        const run = await runOneTask(undefined, undefined, {
          scopedConfig: PLANTED,
          plantAfterBind: true,
        });

        expect(run.api.release).toHaveBeenCalled();
        expect(run.api.release).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ refund: false })
        );
      });
    });

    it("claims as before from a repository that has what the gates need", async () => {
      const run = await runOneTask(undefined, undefined, {
        readFile: (path) =>
          path.endsWith("package.json")
            ? JSON.stringify({ scripts: { build: "tsc", test: "vitest" } })
            : "{}",
      });

      expect(run.claimed).toBe(true);
      expect(run.localConfig?.().projects[0].blocked).toBe("");
    });

    // BP-377. The Policy pane's only way to know what a bound project is called, rather than the
    // id it always had.
    it("says on the socket what a bound project is called", async () => {
      const run = await runOneTask(undefined, undefined, {
        extraAssignmentFields: { key: "TP", name: "Test Project" },
      });

      expect(run.localConfig?.().projects[0].key).toBe("TP");
      expect(run.localConfig?.().projects[0].name).toBe("Test Project");
    });

    // A server older than BP-377 sends neither — the pane falls back to the id itself, but the
    // socket has to hand it an empty string rather than `undefined` breaking the app's decode.
    it("falls back to empty strings when the server names no key or name", async () => {
      const run = await runOneTask();

      expect(run.localConfig?.().projects[0].key).toBe("");
      expect(run.localConfig?.().projects[0].name).toBe("");
    });

    // The other answer to the same question (BP-512): a checkout that is fine, on a board that
    // refuses to claim at all. The cockpit has to show the board's reason in the same place.
    it("says on the socket why the board itself refused the claim", async () => {
      const run = await runOneTask(undefined, undefined, {
        claimRefusal: "This board has no column meaning In progress, so nothing moves.",
      });

      expect(run.claimed).toBe(false);
      expect(run.localConfig?.().projects[0].blocked).toBe(
        "This board has no column meaning In progress, so nothing moves."
      );
      expect(run.logError).toHaveBeenCalledWith(
        expect.stringContaining("not claiming for project p1: This board has no column meaning")
      );
    });

    it("says nothing about a bound repository that has what the gates need", async () => {
      const run = await runOneTask(undefined, undefined, {
        readFile: (path) =>
          path.endsWith("package.json")
            ? JSON.stringify({ scripts: { build: "tsc", test: "vitest" } })
            : "{}",
      });

      const report = run.heartbeatDeps?.preflight?.();
      const repoNames = ["package-lock.json", "build script", "test script"];
      expect(report?.checks.filter((c) => repoNames.includes(c.name) && !c.ok)).toEqual([]);
    });

    // A server that sends a path alongside the remote must not get one used
    it("ignores a path the server sends alongside the remote", async () => {
      const run = await runOneTask(undefined, undefined, {
        extraAssignmentFields: { proposedPath: "/etc", path: "/etc" },
      });

      expect(run.workspacePaths.some((arg) => arg.startsWith("/etc"))).toBe(false);
    });
  });
});

// The check is only worth having if what it resolves actually reaches the child. Resolving
// `claude` through a login shell and then spawning a child whose PATH cannot see it is the exact
// failure mode this task exists to close: preflight green, every task failing.
describe("preflight's place in the wiring", () => {
  const RESOLVED = {
    git: "/opt/homebrew/bin/git",
    npm: "/opt/homebrew/bin/npm",
    claude: "/Users/me/.local/bin/claude",
    gh: "/opt/homebrew/bin/gh",
  };

  const PASSING: PreflightReport = {
    ok: true,
    agents: ["claude"],
    account: "someone@example.com",
    checks: [{ name: "git", ok: true, detail: RESOLVED.git }],
    paths: RESOLVED,
    githubAccounts: [{ login: "octocat", active: true }],
    githubAccount: "octocat",
    githubPinned: false,
  };

  function preflightHarness(overrides: Partial<WorkerDeps> = {}) {
    const setPath = vi.fn();
    return {
      setPath,
      ...harness({
        env: { ...ENV, PATH: "/usr/bin:/bin" },
        runPreflight: vi.fn().mockResolvedValue(PASSING),
        setPath,
        ...overrides,
      }),
    };
  }

  it("puts the directories the tools were resolved in onto the PATH every child inherits", async () => {
    const { worker, setPath } = preflightHarness();

    const running = worker.run();
    worker.shutdown();
    await running;

    expect(setPath).toHaveBeenCalledWith("/opt/homebrew/bin:/Users/me/.local/bin:/usr/bin:/bin");
  });

  it("leaves the PATH alone when every tool is already reachable from it", async () => {
    const { worker, setPath } = preflightHarness({
      env: { ...ENV, PATH: "/opt/homebrew/bin:/Users/me/.local/bin" },
    });

    const running = worker.run();
    worker.shutdown();
    await running;

    expect(setPath).not.toHaveBeenCalled();
  });

  it("reports nothing before preflight has run, rather than reporting a machine as broken", () => {
    const { seen } = preflightHarness();

    expect(seen.heartbeat?.preflight?.()).toBeUndefined();
  });

  it("reports the verdict and the claude account on the heartbeat", async () => {
    const { worker, seen } = preflightHarness();

    const running = worker.run();
    worker.shutdown();
    await running;

    expect(seen.heartbeat?.preflight?.()).toMatchObject({
      ok: true,
      account: "someone@example.com",
    });
  });

  it("keeps the worker running when preflight itself blows up", async () => {
    const { worker, logError, seen } = preflightHarness({
      runPreflight: vi.fn().mockRejectedValue(new Error("no shell on this machine")),
    });

    const running = worker.run();
    worker.shutdown();
    await expect(running).resolves.toBeUndefined();

    expect(logError).toHaveBeenCalledWith(expect.stringContaining("preflight could not run"));
    expect(seen.heartbeat?.preflight?.()).toMatchObject({
      ok: false,
      checks: [{ name: "sandbox", ok: false, detail: "preflight could not run: no shell on this machine" }],
    });
  });
});

// BP-762 review. Both joins are one line each in createWorker, and without them a restart silently
// stops restoring the halt, and a new registration never relabels it
describe("the halt kept across a restart, in the wiring", () => {
  const ID = "6a7c686f70ed274cf658b1b3";

  function stores(files: Record<string, string>) {
    const made = new Map<string, Store>();
    return {
      made,
      createStore: (path: string) => {
        const name = path.split("/").pop() ?? path;
        const store = memoryStore(files[name] ?? "");
        made.set(name, store);
        return store;
      },
    };
  }

  it("restores a halt saved under this machine's record, and reports it on the heartbeat", () => {
    const { createStore } = stores({
      "worker.json": IDENTITY,
      "halt.json": JSON.stringify({ paused: true, by: "machine", command: "pause", boardIssuedAt: null, workerId: ID }),
    });

    const { seen } = harness({ createStore });

    expect(seen.heartbeat?.halt?.()).toEqual({ paused: true, by: "machine", command: "pause" });
  });

  it("makes a board halt the machine's once a registration has stored another record", () => {
    const { createStore, made } = stores({
      "worker.json": IDENTITY,
      "halt.json": JSON.stringify({ paused: true, by: "board", command: "stop", boardIssuedAt: null, workerId: ID }),
    });
    const { seen } = harness({ createStore });

    made
      .get("worker.json")
      ?.write(JSON.stringify({ workerId: "6a7c686f70ed274cf658b1b4", credential: "cpw_y", heartbeatMs: 60_000 }));
    seen.heartbeat?.onRegistered?.();

    expect(seen.heartbeat?.halt?.()).toEqual({ paused: true, by: "machine", command: "stop" });
  });
});
