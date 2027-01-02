import { randomUUID } from "crypto";
import { ApiClient, ClaimRefused, HeldAgent } from "./api.js";
import type { RunDisposition } from "./pipeline.js";
import { ClaimedTask } from "./types.js";

export interface LoopDeps {
  pollIntervalMs: () => number;
  // The project ids currently claimable, read fresh on every pass — a worker may serve more than
  // one project, and an admin can add or remove an assignment while this loop is already running
  assignments: () => string[];
  api: ApiClient;
  // "machine-fault" says the run failed for a reason that has nothing to do with the task and will
  // repeat on the next one — an unreachable remote, say. Claiming onward would walk the whole
  // approved queue through a failure none of those tasks caused, so the pass ends and the worker
  // waits out its poll interval instead. "settings-fault" is the same for a project's own commands,
  // and "session-fault" for a claude with no login. "start-unavailable" is the one that ends nothing.
  execute: (task: ClaimedTask) => Promise<RunDisposition>;
  // What a project's own commands stopped this machine running, read before each claim so that a
  // corrected setting is claimable on the next poll
  heldAgents?: (projectId: string) => HeldAgent[];
  // The signal is aborted by stop(); a sleep that ignores it delays every shutdown by up to a full
  // poll interval, which at the default 30 s outlasts launchd's 20 s exit timeout
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  // Undelivered reports go out before new work is claimed: a stranded task from the last cycle
  // matters more than starting another one
  drain?: () => Promise<void>;
  // What a run left in the outbox, sent as it ends: the rest of the pass can be another board's run,
  // and a question has to reach the server before the person's answer to it does
  report?: () => Promise<void>;
  /**
   * Why this machine must not take work at all, or empty when it may (BP-349).
   *
   * A machine-wide fact, unlike `unclaimable`, which is the board's answer for one project. The
   * executor refuses an unconfinable step on its own and that refusal stays where it is — this is
   * not what stops an agent running unconfined, it is what stops the worker taking tasks it is
   * going to hand straight back. Without it, such a machine claims one task per poll for ever:
   * every one released with its attempt refunded, but off the queue for the pass, with a comment
   * on the board and a run record behind it.
   *
   * **The invariant this rests on:** every machine-wide reason a step can be refused is also one
   * preflight can see at boot, and a fault raised during a run does not feed back into it, the one
   * exception being a claude with no login (below) — so a refusal that is machine-wide *and* only
   * discoverable at run time
   * would leave the per-pass `break` below as the only brake, which is the exact behaviour this
   * exists to prevent. Add such a refusal and preflight has to learn it in the same change.
   *
   * What holds it up is that preflight asks `confine()` itself rather than re-deciding: its
   * sandbox probe builds a real spawn and returns the refusal verbatim, so a machine-wide refusal
   * cannot exist in one and not the other. `preflight.test.ts` pins the platform case. The refusals
   * left over are the ones naming a path the caller supplies — a worktree `realpathSync` cannot
   * resolve, or an empty writable list — and those are per-call by construction, not machine-wide.
   *
   * A run-time fault is deliberately **not** latched into this gate (BP-609). The faults that reach
   * it include transients — an unreachable remote, git under load — and latching one would turn a
   * network blip into an outage nothing on the machine can lift, which is the reasoning pipeline.ts
   * already carries for an unreadable git config. The per-pass `break` is the brake for those; this
   * gate is for what a machine is, not for what one run met. A run that found claude with no login is
   * the exception (BP-1077): it repeats on every task, a login can end at any time, and `auth status`
   * cannot see every way it ends. That hold expires whatever `auth status` says, so nothing here is an
   * outage nobody can end. A CLI that stopped starting in the sandbox (BP-1309) is the other one, and it
   * is asked again on every poll.
   */
  claimBlocked?: () => string;
  log?: (message: string) => void;
}

export interface Loop {
  start(): Promise<void>;
  stop(): void;
  pause(): void;
  resume(): void;
  paused(): boolean;
  /** Why the board refused this project's last claim, or empty when it did not. */
  unclaimable(projectId: string): string;
}

export function createLoop(deps: LoopDeps): Loop {
  const log = deps.log ?? ((message: string) => console.error(message));
  const stopping = new AbortController();
  let running = true;
  let pausedState = false;
  let lastBlocked = "";
  // The assignment whose run reported the last fault. assignments() is stable in order, so
  // without this a project that faults on every pass keeps the head of the list and no assignment
  // behind it is ever claimed for again — starvation for as long as the fault lasts, not for one
  // pass. Starting the next pass after that project puts it last instead.
  let faultedLast: string | null = null;
  // Boards that refused the last claim outright, by the reason the server gave. Kept so the reason
  // is logged once rather than every poll, and so the menubar can show it (BP-512).
  const refused = new Map<string, string>();

  function passOrder(assignments: string[]): string[] {
    const at = faultedLast === null ? -1 : assignments.indexOf(faultedLast);
    if (at < 0) return assignments;
    return [...assignments.slice(at + 1), ...assignments.slice(0, at + 1)];
  }

  async function reportRun(): Promise<void> {
    // A stopping worker keeps them for its next start, or an unreachable board would hold up the exit
    if (!running) return;
    await deps.report?.().catch((error) => log(`could not report the run: ${String(error)}`));
  }

  return {
    async start() {
      while (running) {
        let claimedAny = false;
        let ranLast: string | null = null;
        let faulted = false;

        if (deps.drain) {
          try {
            await deps.drain();
          } catch (error) {
            log(`worker cycle failed: ${String(error)}`);
          }
        }

        // After drain(), never before it: the outbox still has to empty and decisions still have to
        // settle on a machine that cannot claim. Said once per reason rather than once per poll.
        const blocked = deps.claimBlocked?.() ?? "";
        if (blocked && blocked !== lastBlocked) log(`not claiming any work: ${blocked}`);
        lastBlocked = blocked;

        if (!pausedState && !blocked) {
          // Every assignment gets its own attempt and its own try/catch: a project that cannot be
          // claimed from, or a task that blows up, must not cost a sibling project its turn in this
          // pass — that would starve whichever assignment comes last in the list. A fault is the
          // one thing that does end the pass: a broken machine fails every claim after it. passOrder
          // is what keeps that from starving a sibling across passes.
          for (const projectId of passOrder(deps.assignments())) {
            if (!running) return;
            // A run earlier in this pass can have found out that nothing more can run here. Its board goes
            // last in the next pass, as after a fault, or it would take every first run there is
            if (ranLast && deps.claimBlocked?.()) {
              faultedLast = ranLast;
              break;
            }
            try {
              const task = await deps.api.claim(projectId, randomUUID(), deps.heldAgents?.(projectId));
              if (refused.delete(projectId)) log(`project ${projectId} can be claimed from again`);
              if (task) {
                ranLast = projectId;
                const disposition = await deps.execute(task).finally(reportRun);
                if (disposition && disposition !== "start-unavailable") {
                  // The board gets a comment on the task; the operator watching this log got
                  // nothing at all, which is the wrong way round for a fault that is not the task's
                  // (BP-349 review). The reason itself is on the board — a run's fault is not a
                  // string this loop holds — so this says which task carried it.
                  log(`${disposition === "settings-fault" ? "settings" : "machine"} fault on ${task.taskKey}; not claiming again this pass`);
                  faulted = true;
                  faultedLast = projectId;
                  break;
                }
                claimedAny = true;
              }
            } catch (error) {
              if (error instanceof ClaimRefused) {
                // The board is what is broken, not this worker, and it stays broken until somebody
                // edits its columns — so said once per reason, not once per poll
                if (refused.get(projectId) !== error.message) {
                  refused.set(projectId, error.message);
                  log(`not claiming for project ${projectId}: ${error.message}`);
                }
              } else {
                // runTask reports its own failures to the board, so anything reaching here is the
                // worker itself breaking — the next pass is the only recovery available
                log(`worker cycle failed for ${projectId}: ${String(error)}`);
              }
            }
          }
        }

        if (!running) return;
        // A fault outranks work done earlier in the pass, which ends here whatever else
        // succeeded before it.
        if (claimedAny && !faulted) continue;
        await deps.sleep(deps.pollIntervalMs(), stopping.signal);
      }
    },

    stop() {
      running = false;
      stopping.abort();
    },

    pause() {
      pausedState = true;
    },

    resume() {
      pausedState = false;
    },

    paused() {
      return pausedState;
    },

    unclaimable(projectId) {
      return refused.get(projectId) ?? "";
    },
  };
}
