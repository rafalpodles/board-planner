/**
 * What a worker says it can do, on every request next to `X-CP-Protocol`. The server decides a claim
 * from the header of the claiming request itself, never from what an earlier heartbeat stored: a
 * worker binary that was downgraded must not keep a capability it no longer has. Self-asserted like
 * the checkouts it reports, so it can only narrow what the machine's owner already reaches.
 */
export const CAPABILITIES_HEADER = "x-cp-capabilities";

/** One run holds a worktree per repository of the project, so a project may list several */
export const MULTI_REPOSITORY = "multi-repository";

/** Runs a project's own gate commands. One without it would run npm and report that as the project's check */
export const GATE_COMMANDS = "gate-commands";

/** Ends one run when the board asks, and goes on to the next task (BP-1278) */
export const STOP_RUN = "stop-run";

/** Stops at a Plan step for a person to approve the plan. One without it reads the step as Read Only and goes on */
export const PLAN_STEP = "plan-step";

/** Hands a run the skills its claim came with. One without it is sent none, runs all the same, and its record says so */
export const SKILLS = "skills";

/** Tells a run and its reviewer the board's rules its claim came with. One without it is treated as one without `skills` */
export const BOARD_RULES = "board-rules";

/** Corrects a pull request that was sent back. One without it would start from base and replace its commits */
export const CONTINUE_PULL_REQUEST = "continue-pull-request";

/** Corrects what failed CI sent back, which names jobs and no remarks (BP-1274) */
export const CORRECT_CI = "correct-ci";

const MAX_CAPABILITIES = 16;
const CAPABILITY = /^[a-z][a-z0-9-]{0,63}$/;

export function capabilitiesOf(request: Request): string[] {
  const header = request.headers.get(CAPABILITIES_HEADER) ?? "";
  const named = header
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter((value) => CAPABILITY.test(value));
  return [...new Set(named)].slice(0, MAX_CAPABILITIES);
}
