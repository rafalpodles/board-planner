import { gateKindsOf, Undecided } from "./base-tests.js";
import type { GateCommands } from "./gates/gate-commands.js";
import type { BaseHold } from "./settings-hold.js";

const LOOK_EVERY_MS = 5 * 60_000;
const FIRST_AGAIN_MS = 10 * 60_000;
const LONGEST_AGAIN_MS = 60 * 60_000;

export interface HeldOnBase {
  projectId: string;
  base: BaseHold;
  commands: GateCommands;
}

/** What a run on base came to, and of which commit, where it got as far as one. */
export interface RanOnBase {
  sha?: string;
  answer: "green" | "red" | Undecided;
}

interface Watched {
  sha: string;
  lookAt: number;
  againAt: number;
  wait: number;
  waitingSince: number;
}

export interface BaseWatch {
  look(signal: AbortSignal): Promise<void>;
  /** The suite passed somewhere, so whether base still fails is worth asking on the next look. */
  askSoon(remote: string, commands: GateCommands): void;
}

const suiteOf = (remote: string, commands: GateCommands) => JSON.stringify([remote, commands]);

/**
 * Runs the tests on base again while they hold an agent: when the branch has moved, and at growing
 * intervals when it has not, since what was wrong may be outside the commit. It costs no agent's run.
 * Whoever holds the agent hears of a green one from the tests themselves.
 */
export function createBaseWatch(
  deps: {
    held: () => HeldOnBase[];
    headOf: (projectId: string, remote: string) => Promise<string>;
    runOnBase: (projectId: string, base: BaseHold, signal: AbortSignal) => Promise<RanOnBase>;
    log: (message: string) => void;
  },
  now: () => number = () => Date.now(),
): BaseWatch {
  const watched = new Map<string, Watched>();
  const soon = new Set<string>();
  // One for all of them: the worker claims nothing while they run, whichever repository's they are
  let notBefore = 0;

  async function runAgain(state: Watched, { projectId, base }: HeldOnBase, moved: boolean, signal: AbortSignal): Promise<void> {
    const started = now();
    let ran: RanOnBase | null = null;
    try {
      ran = await deps.runOnBase(projectId, base, signal);
    } finally {
      state.waitingSince = now();
      notBefore = now() + (now() - started);
      if (typeof ran?.answer === "object" && ran.answer.reason === "stopped") {
        state.againAt = state.lookAt = 0;
      } else {
        // A commit that gave no answer is asked again on the next look, not as one that is known to be red
        const first = typeof ran?.answer === "string" ? FIRST_AGAIN_MS : LOOK_EVERY_MS;
        state.wait = moved ? first : Math.min(state.wait * 2, LONGEST_AGAIN_MS);
        state.againAt = started + state.wait;
        state.lookAt = now() + LOOK_EVERY_MS;
        if (ran?.sha) state.sha = ran.sha;
      }
    }
  }

  return {
    askSoon(remote, commands) {
      soon.add(suiteOf(remote, commands));
    },

    async look(signal) {
      const held = new Map(deps.held().map((hold) => [JSON.stringify([hold.projectId, hold.base.remote, gateKindsOf(hold.base.entries)]), hold]));
      for (const key of watched.keys()) if (!held.has(key)) watched.delete(key);
      const states = [...held].map(([key, hold]) => {
        const state = watched.get(key) ?? { sha: hold.base.sha, lookAt: 0, againAt: now() + FIRST_AGAIN_MS, wait: FIRST_AGAIN_MS, waitingSince: now() };
        watched.set(key, state);
        if (soon.has(suiteOf(hold.base.remote, hold.commands))) state.againAt = state.lookAt = 0;
        return { hold, state };
      });
      soon.clear();

      for (const { hold, state } of states.sort((a, b) => a.state.waitingSince - b.state.waitingSince)) {
        if (signal.aborted || now() < notBefore) return;
        if (now() < state.lookAt) continue;
        state.lookAt = now() + LOOK_EVERY_MS;
        const asked = now();
        try {
          const moved = (await deps.headOf(hold.projectId, hold.base.remote)) !== state.sha;
          if (!moved && now() < state.againAt) continue;
          await runAgain(state, hold, moved, signal);
          return;
        } catch (error) {
          // A remote that does not answer is waited for as long as a claim would be
          notBefore = Math.max(notBefore, now() + (now() - asked));
          state.waitingSince = now();
          deps.log(`project ${hold.projectId}: could not look whether the tests pass on ${hold.base.branch} again: ${String(error)}`);
        }
      }
    },
  };
}
