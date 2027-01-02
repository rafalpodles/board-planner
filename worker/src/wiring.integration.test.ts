import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { agentArgs, answerSandboxProbe, isAgentSpawn, isSandboxProbe } from "./__fixtures__/agent-spawn.js";
import { createServer, IncomingMessage, request as httpRequest, Server, ServerResponse } from "http";
import { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { beforeAll, describe, expect, it } from "vitest";
import { CommandResult, Runner, RunOpts } from "./exec.js";
import { createWorker } from "./wiring.js";
import { stubWorktree } from "./__fixtures__/stub-worktree.js";

// Everything in wiring.test.ts replaces the api client with an object literal, so the loop it
// proves is the wiring agreeing with a mock. Here the client is the real one from api.ts, talking
// over a real socket to a server that answers the way src/app/api/workers/[workerId]/events does —
// applied:false when the run recorded on the task is no longer the one sending. Real: api.ts,
// telemetry.ts, registration.ts, control.ts, local-server.ts, outbox.ts, the pipeline and every
// module it drives, and the identity on disk. Stubbed: the Runner — no git, npm, gh or claude
// process is ever spawned — and the board itself, which is a hand-written HTTP surface rather than
// Next and Mongo.

const PROJECT_ID = "6512f0a1b2c3d4e5f6a70001";
const TASK_ID = "6512f0a1b2c3d4e5f6a70002";
const WORKER_ID = "6512f0a1b2c3d4e5f6a70003";
const SERVER_RUN_ID = "run-minted-by-the-board";
const ENROLMENT_TOKEN = "cpe_single_use_enrolment";
const MINTED_CREDENTIAL = "cpw_minted_by_the_board";
// A real directory, not a name. Since BP-349 the agent is confined to its worktree and seatbelt is
// given the resolved path, so a worktree that exists only in the stub's answers cannot be confined
// to — the run would fail for that rather than for the reason each test is about. The worktree root
// the worker derives sits beside this, so one temp root covers both.
const REPO_ROOT = mkdtempSync(join(tmpdir(), "cp-int-repo-"));
const REPO = join(REPO_ROOT, "demo");
const REMOTE = "git@github.com:owner/repo.git";
const TOOL_DIR = "/opt/cp-integration-bin";
// What the `-lc "command -v git"` branch below resolves git to; every check further down has to
// match this rather than the bare name, the same way production reads the resolved path back
// instead of finding git by name on PATH (BP-641).
const GIT_PATH = `${TOOL_DIR}/git`;
const BASE_SHA = "cafef00d";

// What the board resolves the project's default agent into, and sends whole on the claim
const CLAIMED_AGENT = {
  agentId: "6512f0a1b2c3d4e5f6a70003",
  name: "Default",
  sequence: [
    { key: "implement", kind: "step", name: "Implement", prompt: "do it", capability: "edit" },
    { key: "protected-paths", kind: "gate", name: "Protected files", gateKind: "protected-paths" },
    { key: "diff-size", kind: "gate", name: "Size", gateKind: "diff-size" },
    { key: "test-presence", kind: "gate", name: "Test written", gateKind: "test-presence" },
    { key: "push", kind: "step", name: "Push", deterministic: true },
    { key: "pull-request", kind: "step", name: "Pull request", deterministic: true },
  ],
};

const SEEDED_COLUMNS = [
  { id: "todo", role: "approved", order: 1, triggersPmReview: false },
  { id: "in_progress", role: "active", order: 2, triggersPmReview: false },
  { id: "needs_human_review", role: "review", order: 3, triggersPmReview: true },
  { id: "done", role: "done", order: 4, triggersPmReview: false },
];

interface RecordedEvent {
  taskId: string;
  runId: string;
  phase: string;
  seq: number;
  applied: boolean;
}

const OBJECT_ID = /^[0-9a-f]{24}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

// src/lib/task-service.ts phaseFrom, so a phase this worker sends that the real route would refuse
// is refused here too instead of quietly counting as delivered
function phaseFrom(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const phase = value.trim();
  if (!phase || phase.length > 120 || CONTROL_CHARS.test(phase)) return null;
  return phase;
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const PICTURE = Buffer.from("\x89PNG\r\n\x1a\nwhat the person saw", "latin1");
const PICTURE_FILE = "6512f0a1b2c3d4e5f6a70010";

function startBoard(claimExtras: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const picturesAsked: string[] = [];
  const events: RecordedEvent[] = [];
  const heartbeats: Array<Record<string, unknown>> = [];
  const comments: string[] = [];
  const statuses: string[] = [];
  const moves: Record<string, unknown>[] = [];
  const runs: Record<string, unknown>[] = [];
  const unauthorized: string[] = [];
  const malformed: string[] = [];
  const streams = new Set<ServerResponse>();

  let registered = false;
  let claimed = false;
  // The task's execution subdocument, the only server state the refusal turns on
  const execution = {
    attempts: 1,
    workerId: "",
    runId: "",
    phase: "",
    phaseSeq: undefined as number | undefined,
  };

  function json(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
  }

  // src/lib/task-service.ts recordTaskPhase: matched on the run, not on the credential, and guarded
  // against an event overtaken by a later one
  function record(taskId: string, runId: string, seq: number, phase: string): boolean {
    const applied =
      taskId === TASK_ID &&
      execution.workerId === WORKER_ID &&
      execution.runId === runId &&
      (execution.phaseSeq === undefined || execution.phaseSeq < seq);
    if (applied) {
      execution.phase = phase;
      execution.phaseSeq = seq;
    }
    return applied;
  }

  const server: Server = createServer((request, response) => {
    void (async () => {
      const path = (request.url ?? "").split("?")[0];
      const method = request.method ?? "";
      const body = await readBody(request);
      calls.push(`${method} ${path}`);

      if (method === "POST" && path === "/api/workers/register") {
        if (request.headers.authorization !== `Bearer ${ENROLMENT_TOKEN}`) {
          unauthorized.push(`${method} ${path}`);
          json(response, 401, { error: "unauthorized" });
          return;
        }
        registered = true;
        json(response, 200, {
          workerId: WORKER_ID,
          credential: MINTED_CREDENTIAL,
          heartbeatMs: 600_000,
        });
        return;
      }

      // Everything else travels on the credential registration minted, and names this worker in
      // both the header and — where there is one — the path
      if (
        request.headers.authorization !== `Bearer ${MINTED_CREDENTIAL}` ||
        request.headers["x-worker-id"] !== WORKER_ID ||
        request.headers["x-cp-protocol"] !== "1" ||
        (path.startsWith("/api/workers/") && !path.startsWith(`/api/workers/${WORKER_ID}`))
      ) {
        unauthorized.push(`${method} ${path}`);
        json(response, 401, { error: "unauthorized" });
        return;
      }

      if (method === "POST" && path === `/api/workers/${WORKER_ID}/heartbeat`) {
        heartbeats.push(body);
        json(response, 200, {});
        return;
      }

      if (method === "GET" && path === `/api/workers/${WORKER_ID}`) {
        json(response, 200, { assignments: [{ project: PROJECT_ID, remote: REMOTE }] });
        return;
      }

      if (method === "GET" && path === `/api/workers/${WORKER_ID}/stream`) {
        response.writeHead(200, { "Content-Type": "text/event-stream", Connection: "keep-alive" });
        response.flushHeaders();
        streams.add(response);
        response.on("close", () => streams.delete(response));
        return;
      }

      if (method === "POST" && path === `/api/workers/${WORKER_ID}/events`) {
        const { taskId, runId, seq } = body;
        const phase = phaseFrom(body.phase);
        if (
          typeof taskId !== "string" ||
          !OBJECT_ID.test(taskId) ||
          typeof runId !== "string" ||
          !runId.trim() ||
          !Number.isSafeInteger(seq) ||
          (seq as number) <= 0 ||
          !phase
        ) {
          malformed.push(JSON.stringify(body));
          json(response, 400, { error: "malformed event" });
          return;
        }
        const applied = record(taskId, runId, seq as number, phase);
        events.push({ taskId, runId, phase, seq: seq as number, applied });
        json(response, 200, { applied });
        return;
      }

      if (method === "GET" && path === `/api/projects/${PROJECT_ID}`) {
        json(response, 200, { key: "CP", columns: SEEDED_COLUMNS });
        return;
      }

      if (method === "POST" && path === `/api/projects/${PROJECT_ID}/tasks/claim`) {
        if (claimed) {
          response.writeHead(204).end();
          return;
        }
        claimed = true;
        // The board mints the run and stores it; the id the worker proposed is not the one every
        // later event is authorized against
        execution.workerId = WORKER_ID;
        execution.runId = SERVER_RUN_ID;
        execution.phaseSeq = undefined;
        json(response, 200, {
          _id: TASK_ID,
          project: PROJECT_ID,
          taskNumber: 9,
          title: "Add a thing",
          description: "body",
          checklist: [{ text: "it works" }],
          execution: { attempts: execution.attempts, runId: execution.runId },
          agent: CLAIMED_AGENT,
          ...claimExtras,
        });
        return;
      }

      if (method === "GET" && path.startsWith(`/api/projects/${PROJECT_ID}/tasks/${TASK_ID}/pictures/`)) {
        picturesAsked.push(request.url ?? "");
        if (path.endsWith(PICTURE_FILE)) response.writeHead(200, { "Content-Type": "image/png" }).end(PICTURE);
        else json(response, 404, { error: "File not found" });
        return;
      }

      if (path.startsWith(`/api/projects/${PROJECT_ID}/tasks/${TASK_ID}/`)) {
        if (path.endsWith("/release")) {
          execution.workerId = "";
          execution.runId = "";
        }
        if (path.endsWith("/comments")) comments.push(String(body.body ?? ""));
        if (path.endsWith("/status")) {
          statuses.push(String(body.status ?? ""));
          moves.push(body);
        }
        json(response, 200, {});
        return;
      }

      if (path === `/api/projects/${PROJECT_ID}/runs`) {
        runs.push(body);
        json(response, 201, {});
        return;
      }

      json(response, 404, { error: "not found" });
    })();
  });

  return {
    async listen(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    // A person dragging the card out of the active column with force. changeStatus clears the run
    // from the task, and that is the whole of what the worker gets told.
    takeTheTask(): void {
      execution.runId = "";
      execution.phase = "";
      execution.phaseSeq = undefined;
    },
    async close(): Promise<void> {
      for (const stream of streams) stream.end();
      streams.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
    calls,
    picturesAsked,
    events,
    heartbeats,
    comments,
    statuses,
    moves,
    runs,
    unauthorized,
    malformed,
    isRegistered: () => registered,
  };
}

interface CockpitStatus {
  paused: boolean;
  current: { phase?: string } | null;
  recent: Array<{ phase?: string }>;
}

function readCockpit(socketPath: string): Promise<CockpitStatus> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ socketPath, path: "/status", method: "GET" }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as CockpitStatus);
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    });
    request.on("error", reject);
    request.end();
  });
}

const RESULT_PAYLOAD = {
  status: "completed",
  summary: "did it",
  filesChanged: ["src/a.ts"],
  testsAdded: [],
  blockedReason: "",
};

const TOOL_USE_LINE = `${JSON.stringify({
  type: "assistant",
  message: {
    role: "assistant",
    content: [{ type: "tool_use", id: "toolu_1", name: "Edit", input: { file_path: "src/a.ts" } }],
  },
})}\n`;

const OPENING = `${JSON.stringify({ type: "system", subtype: "init" })}\n${TOOL_USE_LINE}`;

const resultLine = (payload: unknown) =>
  `${JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 3,
    total_cost_usd: 0.42,
    result: JSON.stringify(payload),
  })}\n`;

// 17 bytes, a tick apart, the way a real pipe flushes
function pipeFlushes(text: string): string[] {
  const parts: string[] = [];
  for (let index = 0; index < text.length; index += 17) parts.push(text.slice(index, index + 17));
  return parts;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// How long the agent goes on talking after the board has taken the task. Bounded so that a worker
// which never stops finishes its run and fails these tests on the outcome, rather than hanging.
const AGENT_TALK_LIMIT = 80;

function ok(stdout = ""): CommandResult {
  return { code: 0, stdout, stderr: "", timedOut: false };
}

interface RunReport {
  board: ReturnType<typeof startBoard>;
  errors: string[];
  sawAbort: boolean;
  agentTalked: number;
  prompts: string[];
  pictures: { path: string; bytes: Buffer }[];
  cockpit: CockpitStatus | null;
  cockpitError: string;
  pathRepairs: string[];
}

async function runWorkerAgainstTheBoard(opts: { takeTheTask: boolean; claim?: Record<string, unknown>; result?: unknown }): Promise<RunReport> {
  const stateDir = mkdtempSync(join(tmpdir(), "cp-int-"));
  writeFileSync(join(stateDir, "repos.json"), JSON.stringify({ repos: [REPO] }), { mode: 0o600 });

  const board = startBoard(opts.claim);
  const apiBaseUrl = await board.listen();

  const errors: string[] = [];
  const pathRepairs: string[] = [];
  let sawAbort = false;
  let agentTalked = 0;
  const prompts: string[] = [];
  const pictures: RunReport["pictures"] = [];
  let cockpit: CockpitStatus | null = null;
  let cockpitError = "";

  async function agent(agentOpts: RunOpts): Promise<CommandResult> {
    const written: string[] = [];
    const say = (chunk: string): void => {
      written.push(chunk);
      agentOpts.onStdout?.(chunk);
    };

    for (const part of pipeFlushes(OPENING)) {
      say(part);
      await tick();
    }

    // What the operator's own cockpit can see while the run is live, read over the real socket
    await readCockpit(join(stateDir, "worker.sock")).then(
      (status) => {
        cockpit = status;
      },
      (error: unknown) => {
        cockpitError = String(error);
      }
    );

    if (opts.takeTheTask) board.takeTheTask();

    for (let i = 0; i < AGENT_TALK_LIMIT && !agentOpts.signal?.aborted; i += 1) {
      say(TOOL_USE_LINE);
      agentTalked += 1;
      await delay(2);
    }

    if (agentOpts.signal?.aborted) {
      sawAbort = true;
      return { code: 143, stdout: written.join(""), stderr: "terminated", timedOut: false };
    }

    say(resultLine(opts.result ?? RESULT_PAYLOAD));
    return ok(written.join(""));
  }

  const runner: Runner = {
    async run(command, args, runOpts) {
      // preflight resolving a tool through a login shell, then running it
      if (args[0] === "-lc") return ok(`${TOOL_DIR}/${(args[1] ?? "").split(" ").pop() ?? ""}`);
      if (args[0] === "--version") return ok("1.0.0");
      if (args[0] === "auth" && args[1] === "status") {
        return ok(
          args.includes("--json")
            ? JSON.stringify({
                loggedIn: true,
                authMethod: "session",
                email: "worker@example.com",
                subscriptionType: "max",
              })
            : ""
        );
      }
      // git is stubbed here, so the directory `git worktree add` would have made is made here —
      // the agent cannot be confined to a worktree that does not exist (BP-349).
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
      if (command === GIT_PATH && args.includes("worktree") && args.includes("add")) {
        const separator = args.indexOf("--");
        if (separator !== -1 && args[separator + 1]) stubWorktree(args[separator + 1], REPO);
      }
      // Order is not load-bearing — the probe's argv carries no "claude" element, so isAgentSpawn
      // cannot match it either way round. It sits here because that is the order they happen in.
      if (isSandboxProbe(command, args)) {
        answerSandboxProbe(args);
        return ok();
      }
      if (isAgentSpawn(command, args)) {
        const asked = agentArgs(command, args);
        prompts.push(asked[asked.lastIndexOf("-p") + 1]);
        for (const [, path] of prompts[prompts.length - 1].matchAll(/^- \/api\/uploads\/.*: (\/.*)$/gm)) pictures.push({ path, bytes: readFileSync(path) });
        return agent(runOpts);
      }
      if (args[0] === "ls-remote") return ok(`${BASE_SHA}\t${args[args.length - 1]}\n`);
      // workspace.ts verifies the fetched sha with `rev-parse --verify <sha>^{commit}` before
      // trusting it as the base; collectDiff then refuses anything that is not an object id, so
      // this has to answer with one rather than the toplevel path every other rev-parse call gets
      if (args.includes("--verify")) return ok(`${BASE_SHA}\n`);
      // bindRepository insists the path is its own toplevel; the inventory needs the remote
      if (args.includes("rev-parse")) return ok(REPO);
      if (args.includes("get-url")) return ok(REMOTE);
      return ok();
    },
  };

  let stop = (): void => {};
  const worker = createWorker({
    env: {
      CP_API_URL: apiBaseUrl,
      CP_WORKER_NAME: "integration-worker",
      CP_ENROLMENT_TOKEN: ENROLMENT_TOKEN,
      CP_STATE_DIR: stateDir,
      HOME: stateDir,
    },
    runner,
    // the loop only sleeps once it has nothing left to claim, which is one pass after the run
    sleep: async () => stop(),
    log: () => {},
    logError: (message) => errors.push(message),
    // the bound repository is fictional, so its ownership and its manifest are the two things this
    // machine cannot answer for itself
    uid: 501,
    realpath: (path) => path,
    stat: () => ({ uid: 501, mode: 0o40700 }),
    readFile: (path) =>
      path.endsWith("package.json")
        ? JSON.stringify({ scripts: { build: "tsc", test: "vitest" } })
        : path.endsWith("package-lock.json")
          ? "{}"
          : null,
    // the real one would rewrite this process's own PATH
    setPath: (value) => pathRepairs.push(value),
  });
  stop = () => worker.shutdown();

  try {
    await worker.run();
  } finally {
    await board.close();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(REPO_ROOT, { recursive: true, force: true });
  }

  return { board, errors, sawAbort, agentTalked, prompts, pictures, cockpit, cockpitError, pathRepairs };
}

describe("a task taken from a live run, over a real HTTP surface", () => {
  let report: RunReport;

  beforeAll(async () => {
    report = await runWorkerAgainstTheBoard({ takeTheTask: true });
  }, 30_000);

  // Preconditions, asserted rather than assumed: everything below is about a run that only exists
  // because this machine enrolled, reported what it has, was given an assignment and bound it.
  it("registers, reports this machine, binds and claims", () => {
    expect(report.board.isRegistered()).toBe(true);
    expect(report.board.heartbeats).toHaveLength(1);
    expect(report.board.heartbeats[0]).toMatchObject({
      bindingError: "",
      repos: [{ remote: REMOTE, path: REPO }],
      preflight: { ok: true },
    });
    expect(report.pathRepairs.join(":")).toContain(TOOL_DIR);
    expect(report.board.calls).toContain(`POST /api/projects/${PROJECT_ID}/tasks/claim`);
    expect(report.board.events.length).toBeGreaterThan(0);
  });

  // The refusal has to be the server's own rule firing, not a request it could not read. Both lists
  // are empty or the applied:false under test never meant what the test says it means.
  it("is refused for the reason the board refuses, not for a malformed or unauthorized request", () => {
    expect(report.board.unauthorized).toEqual([]);
    expect(report.board.malformed).toEqual([]);
    expect(report.board.events.some((event) => event.applied)).toBe(true);
    expect(report.board.events.some((event) => !event.applied)).toBe(true);
  });

  it("addresses every event to the run the board minted, in a strictly rising sequence", () => {
    const seqs = report.board.events.map((event) => event.seq);

    expect([...new Set(report.board.events.map((event) => event.runId))]).toEqual([SERVER_RUN_ID]);
    expect([...new Set(report.board.events.map((event) => event.taskId))]).toEqual([TASK_ID]);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("stops the agent rather than spending the rest of the run on work the board will refuse", () => {
    expect(report.sawAbort).toBe(true);
    expect(report.agentTalked).toBeLessThan(AGENT_TALK_LIMIT);
  });

  // Released, not gate-rejected: the run ended where the refusal arrived, so the branch was never
  // judged and the task carries no verdict. The phase feed is lossy by design — dropWhenBusy keeps
  // one post in flight — so what the run did is read off the writes that are not allowed to be lost.
  it("returns the task to the queue and reports no verdict on it", () => {
    expect(report.board.calls).toContain(
      `POST /api/projects/${PROJECT_ID}/tasks/${TASK_ID}/release`
    );
    expect(report.board.statuses).toEqual([]);
    expect(report.board.comments).toEqual(["Returned to the queue: the run was stopped"]);
  });

  it("says once which run the board no longer has", () => {
    const said = report.errors.filter((message) => message.includes("no longer has run"));

    expect(said).toHaveLength(1);
    expect(said[0]).toContain(SERVER_RUN_ID);
    expect(said[0]).toContain(TASK_ID);
  });

  // The second sink, on the socket the menubar app reads, fed from the same bus as the events above
  it("shows the operator's own socket the run that was in flight", () => {
    expect(report.cockpitError).toBe("");
    expect(report.cockpit?.current?.phase).toBe("agent");
    expect(report.cockpit?.recent.map((progress) => progress.phase)).toContain("claiming");
  });
});

// Without this the suite could not tell "the worker stopped because the board took the task" from
// "the worker stops". Same worker, same board, same agent — only the card is left alone.
describe("the same run when the board leaves the task on it", () => {
  let report: RunReport;

  beforeAll(async () => {
    report = await runWorkerAgainstTheBoard({ takeTheTask: false });
  }, 30_000);

  it("runs to its own verdict and never mentions a lost run", () => {
    expect(report.sawAbort).toBe(false);
    expect(report.agentTalked).toBe(AGENT_TALK_LIMIT);
    expect(report.errors.filter((message) => message.includes("no longer has run"))).toEqual([]);
  });

  it("reaches the gates and moves the task on", () => {
    expect(report.board.events.every((event) => event.applied)).toBe(true);
    expect(report.board.statuses).toEqual(["needs_human_review"]);
    expect(report.board.comments.join("")).toContain("blocked the merge at the **test-presence**");
  });
});

describe("a task an earlier run stopped on, answered by a person (BP-1266)", () => {
  let report: RunReport;
  // No process has this id: the pictures of a worker that was killed
  const abandoned = join(tmpdir(), `cp-pictures-2147483646-${process.pid}`);

  beforeAll(async () => {
    mkdirSync(abandoned);
    writeFileSync(join(abandoned, "picture-1.png"), PICTURE, { mode: 0o400 });
    report = await runWorkerAgainstTheBoard({
      takeTheTask: false,
      claim: {
        lastQuestion: {
          outcome: "blocked",
          text: "Which database?",
          askedAt: "2027-01-01T10:00:00.000Z",
          comments: [{ author: "Anna Nowak", username: "anna", body: "Postgres, please", createdAt: "2027-01-01T11:00:00.000Z" }],
          olderLeftOut: false,
        },
        taskContext: {
          fields: [{ name: "Size", value: "M" }],
          epic: { key: "CP-10", title: "Invoices", status: "Planned", description: "Why invoices matter.", descriptionCut: false },
          links: [{ kind: "blocked_by", key: "CP-7", title: "Choose a database", status: "Done" }],
        },
        namedFiles: { files: [{ fileId: PICTURE_FILE, from: "description" }, { fileId: "6512f0a1b2c3d4e5f6a70011", from: "description" }], more: false },
      },
      result: { ...RESULT_PAYLOAD, status: "blocked", filesChanged: [], blockedReason: "Which version of Postgres?" },
    });
  }, 30_000);

  it("gives the agent the question, the answer and who wrote it", () => {
    expect(report.prompts).toHaveLength(1);
    expect(report.prompts[0]).toContain("Which database?");
    expect(report.prompts[0]).toContain('"Anna Nowak" (username "anna")');
    expect(report.prompts[0]).toContain("Postgres, please");
  });

  it("gives it the epic, the linked task and the field, and tells the board how much that was (BP-1275)", () => {
    expect(report.prompts[0]).toContain("Why invoices matter.");
    expect(report.prompts[0]).toContain('blocked by CP-7: "Choose a database"');
    expect(report.prompts[0]).toContain('"Size": "M"');
    expect(report.board.runs).toMatchObject([{ outcome: "blocked", taskContext: { epic: true, links: 1, fields: 1, cut: false, characters: expect.any(Number) } }]);
  });

  it("removes at its start the pictures that a killed worker left (BP-1287)", () => {
    expect(existsSync(abandoned)).toBe(false);
  });

  it("gives it the picture the task names for as long as the step runs, asked for under the run the board minted (BP-1287)", () => {
    expect(report.board.picturesAsked[0]).toBe(`/api/projects/${PROJECT_ID}/tasks/${TASK_ID}/pictures/${PICTURE_FILE}?runId=${SERVER_RUN_ID}`);
    expect(report.pictures).toEqual([{ path: expect.stringMatching(/picture-1\.png$/), bytes: PICTURE }]);
    expect(report.pictures[0].path.startsWith(REPO_ROOT)).toBe(false);
    expect(existsSync(report.pictures[0].path)).toBe(false);
    expect(report.prompts[0]).toContain("/api/uploads/6512f0a1b2c3d4e5f6a70011 (from the description): the worker could not get it from the board");
  });

  it("tells the board that the run ended with a question of its own", () => {
    expect(report.board.comments.join("")).toContain("Which version of Postgres?");
    expect(report.board.moves).toEqual([{ status: "needs_human_review", endedWithQuestion: true }]);
  });
});
