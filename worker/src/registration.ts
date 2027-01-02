import { capabilityHeaders } from "./capabilities.js";
import { RepoInventory } from "./config.js";
import { CommandHandlers, HaltReport, isWorkerCommand } from "./commands.js";
import { PreflightCheck } from "./preflight.js";
import { parseStops, RunStop } from "./run-stops.js";
import { parseWaiting, WaitingTask } from "./waiting.js";

export const PROTOCOL_VERSION = 1;

export interface Identity {
  workerId: string;
  credential: string;
}

export interface Store {
  read(): string;
  write(text: string, opts?: { mode?: number }): void;
}

export interface ReportedPreflight {
  ok: boolean;
  account: string;
  checks: PreflightCheck[];
}

export interface RegistrationInfo {
  name: string;
  host: string;
  platform: string;
  version: string;
}

export interface HeartbeatDeps {
  apiBaseUrl: string;
  enrolmentToken: string;
  // Undefined means "could not tell", which is not the same as an empty list
  repos?: () => RepoInventory[] | undefined;
  // Whether this machine can actually do the work. Undefined until it has been established, and
  // omitted from the body then, so a worker that has not run it yet does not report itself broken.
  // Resolved binary paths stay local: the server has no use for a path on someone's laptop.
  preflight?: () => ReportedPreflight | undefined;
  // Removed after a successful registration: the token is already spent server-side, and leaving a
  // dead secret on a disk the agent can read is pointless risk.
  forgetEnrolmentToken?: () => void;
  enrolmentTokenFile?: string;
  enrolmentTokenError?: string;
  registration: RegistrationInfo;
  store: Store;
  // The command channel that survives SSE loss and a restart, so this is the durable one
  handlers: CommandHandlers;
  // Runs of this machine that somebody stopped from their task, on every answer until they have ended
  onStops?: (stops: RunStop[]) => void;
  // The whole list on every answer; an unreachable server leaves the last one standing
  onWaiting?: (waiting: WaitingTask[]) => void;
  // Called once a registration has stored a new identity
  onRegistered?: () => void;
  // Whether the loop is paused and who paused it. The board cannot see a pause made on the machine
  // any other way.
  halt?: () => HaltReport;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
}

export interface Heartbeat {
  tick(): Promise<void>;
  stop(): void;
  onAbort(cb: () => void): void;
  ack(command: string): void;
  // Surfaced on every heartbeat, so a project this worker cannot bind to shows the reason in
  // /settings/workers without needing its own endpoint. An empty string clears a previously-reported
  // error once the operator fixes it — bindingError is always sent, never merely omitted.
  reportBindingError(message: string): void;
  // Also always sent: an empty list clears what the board knew once the checkout is fixed
  reportGatesRefused(refused: GatesRefused[]): void;
}

/** A project whose checkout here cannot run the build and test gates, and why (BP-1165) */
export interface GatesRefused {
  project: string;
  reason: string;
}

interface StoredIdentity extends Identity {
  heartbeatMs: number;
}

// Only a bootstrap retry, never the steady-state heartbeat interval — that one always comes from
// a real registration response, so it can't drift from the server's staleness window
const REGISTER_RETRY_MS = 30_000;

// The server mints this as a Mongo ObjectId, and repos.ts interpolates it into a filesystem path —
// `join` normalises "..", so a workerId of "../../../../Users/owner/Library/LaunchAgents" relocated
// the worktree root outside the repos.json allowlist, which is the worker's whole containment
// story. Checked on both sides of the disk: whoever controls the API answers the registration, and
// the identity file itself sits under a state directory the agent's own HOME reaches.
const WORKER_ID = /^[a-f0-9]{24}$/;

export function isWorkerId(value: unknown): value is string {
  return typeof value === "string" && WORKER_ID.test(value);
}

function parseIdentity(text: string): Identity | null {
  try {
    const parsed = JSON.parse(text) as Partial<Identity> | null;
    if (
      parsed &&
      isWorkerId(parsed.workerId) &&
      typeof parsed.credential === "string" &&
      parsed.credential
    ) {
      return { workerId: parsed.workerId, credential: parsed.credential };
    }
  } catch {
    // empty, missing, or malformed file — same as never registered
  }
  return null;
}

function parseHeartbeatMs(text: string): number | null {
  try {
    const parsed = JSON.parse(text) as { heartbeatMs?: unknown };
    return typeof parsed.heartbeatMs === "number" && parsed.heartbeatMs > 0 ? parsed.heartbeatMs : null;
  } catch {
    return null;
  }
}

// fetch reports every network failure as the same "fetch failed"; what failed is its cause, and a
// host with two addresses fails with an AggregateError that says nothing but its code
function describeFailure(error: unknown): string {
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (!cause) return String(error);
  const text = String(cause);
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" && !text.includes(code)
    ? `${String(error)} (${code}: ${text})`
    : `${String(error)} (${text})`;
}

export function loadIdentity(store: Pick<Store, "read">): Identity | null {
  return parseIdentity(store.read());
}

export function startHeartbeat(deps: HeartbeatDeps): Heartbeat {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const log = deps.log ?? ((message: string) => console.error(message));
  const abortCallbacks: Array<() => void> = [];
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cached: StoredIdentity | null = null;
  let acked: string | undefined;
  let bindingError = "";
  let gatesRefused: GatesRefused[] = [];
  let lastUnreachableReason = "";

  async function register(): Promise<StoredIdentity | null> {
    if (!deps.enrolmentToken) {
      log(
        deps.enrolmentTokenError
          ? `no identity on disk, and the enrolment token cannot be used: ${deps.enrolmentTokenError}. ` +
              "Fix the file, then restart the worker."
          : deps.enrolmentTokenFile
          ? `no identity on disk and CP_ENROLMENT_TOKEN_FILE (${deps.enrolmentTokenFile}) is missing ` +
              "or empty: mint a token under Settings -> Machines -> Connect a machine, write it " +
              "there, chmod 600, then restart the worker."
          : "no identity on disk and no CP_ENROLMENT_TOKEN: mint one under Settings -> Machines -> " +
              "Connect a machine, point CP_ENROLMENT_TOKEN_FILE at it and restart the worker. The " +
              "first registration spends it, and the worker deletes the file itself."
      );
      return null;
    }
    try {
      const response = await fetchImpl(`${deps.apiBaseUrl}/api/workers/register`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${deps.enrolmentToken}`,
          "Content-Type": "application/json",
          "X-CP-Protocol": String(PROTOCOL_VERSION),
          ...capabilityHeaders(),
        },
        body: JSON.stringify(deps.registration),
      });
      if (!response.ok) {
        const reason = await response
          .json()
          .then((body: { error?: unknown }) => (typeof body?.error === "string" ? body.error : ""))
          .catch(() => "");
        log(`worker registration failed: ${response.status}${reason ? ` (${reason})` : ""}`);
        return null;
      }
      const body = (await response.json()) as {
        workerId?: unknown;
        credential?: unknown;
        heartbeatMs?: unknown;
      };
      if (
        typeof body.credential !== "string" ||
        typeof body.heartbeatMs !== "number" ||
        !isWorkerId(body.workerId)
      ) {
        log("worker registration returned a malformed response");
        return null;
      }
      const identity: StoredIdentity = {
        workerId: body.workerId,
        credential: body.credential,
        heartbeatMs: body.heartbeatMs,
      };
      // Identity first: losing the credential would strand this worker with a spent token and no
      // way to register again. Only once it is safely on disk is the enrolment token removed.
      deps.store.write(JSON.stringify(identity), { mode: 0o600 });
      try {
        deps.forgetEnrolmentToken?.();
      } catch (error) {
        log(`could not remove the spent enrolment token: ${String(error)}`);
      }
      deps.onRegistered?.();
      return identity;
    } catch (error) {
      log(`worker registration failed: ${String(error)}`);
      return null;
    }
  }

  async function ensureIdentity(): Promise<StoredIdentity | null> {
    if (cached) return cached;
    const text = deps.store.read();
    const identity = parseIdentity(text);
    if (identity) {
      cached = { ...identity, heartbeatMs: parseHeartbeatMs(text) ?? REGISTER_RETRY_MS };
      return cached;
    }
    cached = await register();
    return cached;
  }

  function scheduleNext(delayMs: number): void {
    if (stopped) return;
    timer = setTimeout(() => void tick(), delayMs);
    timer.unref();
  }

  async function tick(): Promise<void> {
    if (stopped) return;
    const identity = await ensureIdentity();
    if (!identity) {
      scheduleNext(REGISTER_RETRY_MS);
      return;
    }

    const reported = deps.repos?.();
    const preflight = deps.preflight?.();
    const halt = deps.halt?.();

    try {
      const response = await fetchImpl(`${deps.apiBaseUrl}/api/workers/${identity.workerId}/heartbeat`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${identity.credential}`,
          "Content-Type": "application/json",
          "X-Worker-Id": identity.workerId,
          "X-CP-Protocol": String(PROTOCOL_VERSION),
          ...capabilityHeaders(),
        },
        body: JSON.stringify({
          version: deps.registration.version,
          bindingError,
          gatesRefused,
          // What this machine has on disk. The server matches projects against these remotes and
          // answers with assignments; it never sends a path back. Omitted entirely when the
          // inventory could not be read, so the server keeps what it already knows rather than
          // being told this machine suddenly has nothing.
          ...(reported === undefined ? {} : { repos: reported }),
          ...(preflight === undefined ? {} : { preflight }),
          ...(halt === undefined ? {} : { halt }),
          ...(acked !== undefined ? { acked } : {}),
        }),
      });
      if (lastUnreachableReason) log("heartbeat reached the server again");
      lastUnreachableReason = "";

      if (response.status === 401 || response.status === 403) deps.onWaiting?.([]);
      if (response.status === 403) {
        for (const cb of abortCallbacks) cb();
      } else if (response.status === 401) {
        // The credential no longer authenticates (e.g. the worker was deleted server-side) — drop
        // it so the next tick registers afresh instead of retrying the same dead credential forever
        cached = null;
        deps.store.write("", { mode: 0o600 });
      } else if (response.ok) {
        const body = (await response.json().catch(() => null)) as {
          command?: unknown;
          commandIssuedAt?: unknown;
          stops?: unknown;
          waiting?: unknown;
        } | null;
        if (body) deps.onWaiting?.(parseWaiting(body.waiting));
        const stops = parseStops(body?.stops);
        if (stops.length > 0) deps.onStops?.(stops);
        if (body && isWorkerCommand(body.command)) {
          deps.handlers[body.command](
            typeof body.commandIssuedAt === "string" ? body.commandIssuedAt : undefined
          );
        }
      }
    } catch (error) {
      // Keyed on the failure, not its cause: a flapping resolver alternates causes every beat
      const reason = String(error);
      if (reason !== lastUnreachableReason) {
        log(`heartbeat could not reach the server: ${describeFailure(error)}`);
        lastUnreachableReason = reason;
      }
    }

    scheduleNext(identity.heartbeatMs);
  }

  return {
    tick,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    onAbort(cb) {
      abortCallbacks.push(cb);
    },
    ack(command) {
      acked = command;
    },
    reportBindingError(message) {
      bindingError = message;
    },
    reportGatesRefused(refused) {
      gatesRefused = refused;
    },
  };
}
