/**
 * What this worker can do, said to the server on every request in `X-CP-Capabilities` so that a
 * project is handed to it only when it can run it. A capability is named here once it is true for the
 * whole path, never before: a worker that said it before its run could do it would claim projects it
 * would then run wrongly.
 */
export const MULTI_REPOSITORY = "multi-repository";

/** Runs a project's own gate commands (BP-985). A worker without it would run npm and report that as the project's check. */
export const GATE_COMMANDS = "gate-commands";

/** Ends one run when the board asks, and goes on to the next task (BP-1278). */
export const STOP_RUN = "stop-run";

/** Stops at a Plan step and leaves the plan for a person to approve (BP-1276). A worker without it would read the step as read-only and go on. */
export const PLAN_STEP = "plan-step";

/** Goes on from an open pull request that was sent back, and adds commits to it (BP-1269). A worker without it would start from base and replace them. */
export const CONTINUE_PULL_REQUEST = "continue-pull-request";

/** Follows CI of what it delivered, and corrects what failed there (BP-1274). A worker without it would not know what to correct. */
export const CORRECT_CI = "correct-ci";

/** Gives the board's rules to every step that writes and to the reviewer (BP-1277). */
export const BOARD_RULES = "board-rules";

/** Gives every step the skills people chose for the agent in the library (BP-1263). */
export const SKILLS = "skills";

/**
 * Whether this worker says it can run several repositories of one project: `runTaskInRepositories`
 * exists, is exercised against real git by `pipeline-several.integration.test.ts` and, in CI, by a
 * real worker carrying a task through two repositories (e2e/smoke/worker.smoke.ts). It turns false
 * only to take the capability back, in which case the server stops handing such a project to this
 * worker.
 */
export const SAYS_IT_RUNS_SEVERAL_REPOSITORIES = true;

export const CAPABILITIES_HEADER = "X-CP-Capabilities";

// The coding CLIs preflight found usable, named `agent-<id>` to the server (BP-987). Empty until the
// first preflight has answered, so a machine says nothing about what it has not yet looked for.
let reportedAgents: string[] = [];

// Whether a CLI preflight found is still there to run. Preflight runs once, and a machine whose
// operator signs out of Codex afterwards would otherwise go on being offered its tasks and handing
// each one back, for ever, behind the same task (BP-987).
let stillUsable: (agent: string) => boolean = () => true;

/**
 * Called with preflight's answer; the server then offers this machine tasks whose agent runs on these.
 * `usable` is asked on every request, so a CLI that has gone since stops being claimed.
 */
export function reportAgents(agents: readonly string[], usable: (agent: string) => boolean = () => true): void {
  reportedAgents = [...agents];
  stillUsable = usable;
}

export function capabilities(
  says: boolean = SAYS_IT_RUNS_SEVERAL_REPOSITORIES,
  agents: readonly string[] = reportedAgents
): string[] {
  return [GATE_COMMANDS, STOP_RUN, PLAN_STEP, CONTINUE_PULL_REQUEST, CORRECT_CI, BOARD_RULES, SKILLS, ...(says ? [MULTI_REPOSITORY] : []), ...agents.filter((agent) => stillUsable(agent)).map((agent) => `agent-${agent}`)];
}

/** Spread into the headers of every request to the server, next to `X-CP-Protocol` */
export function capabilityHeaders(
  says: boolean = SAYS_IT_RUNS_SEVERAL_REPOSITORIES,
  agents: readonly string[] = reportedAgents
): Record<string, string> {
  const named = capabilities(says, agents);
  return named.length > 0 ? { [CAPABILITIES_HEADER]: named.join(",") } : {};
}
