import type { SuiteFailure } from "./gates/suite-failure.js";
import { FaultyLink, PlacedLink, TreeLink } from "./links.js";
import { RecordedDir } from "./sandbox.js";
import type { Skill } from "./skills.js";

/**
 * One position in the agent the claim resolved. The prompt and the parameter values travel; a tool
 * list never does — `capability` is a name this side maps to a list of its own, so a server cannot
 * widen what a step may do.
 */
export interface SnapshotEntry {
  key: string;
  kind: "step" | "gate";
  name: string;
  /** step only */
  prompt?: string;
  capability?: "read-only" | "edit" | "plan";
  /** the coding CLI the step runs on; absent is Claude Code, as it was before BP-987 */
  provider?: string;
  model?: string;
  fallbackModel?: string;
  deterministic?: boolean;
  /** gate only */
  gateKind?: string;
  params?: Record<string, string>;
}

export interface AgentSnapshot {
  agentId: string;
  name: string;
  sequence: SnapshotEntry[];
  /** Chosen for the agent in the library, as they were at the claim. Every step that runs a model gets them, and the reviewer none. */
  skills?: Skill[];
  /** Failed CI on a pull request it delivered goes back to it. Absent from a server before BP-1274. */
  followUp?: boolean;
}

/** A check that failed on a commit this worker delivered. */
export interface FailedCheck {
  name: string;
  url: string | null;
  /** Of a GitHub Actions job, whose log can be read */
  job: number | null;
}

/** A comment written in the app by somebody who may edit the task. */
export interface Answer {
  author: string;
  username: string;
  body: string;
  /** ISO time, or empty where the server sent none this worker can read */
  writtenAt: string;
  /** Comments on the pull request this person picked as changes to make. Anybody may have written one. */
  picked?: PickedComment[];
}

export interface PickedComment {
  author: string;
  bot: boolean;
  /** `path:line`, or empty for one on the whole pull request */
  place: string;
  resolved: boolean;
  outdated: boolean;
  text: string;
  writtenAt: string;
}

/** What last stopped this task for a person, and the comments people wrote since, oldest first. */
export interface LastQuestion {
  /** A gate refused the change; otherwise the agent itself stopped and asked. */
  refused: boolean;
  text: string;
  /** ISO time, or empty where the server sent none this worker can read */
  askedAt: string;
  /** Somebody answered it on the task who may not edit the task any more, so the answer is not among these */
  answerNoLongerCounts?: boolean;
  answers: Answer[];
  olderLeftOut: boolean;
  /** The stop was a plan to approve, which the reviewer is not told of */
  isPlan?: boolean;
  /** The run that stopped. Absent on a server from before BP-1268. */
  runId?: string;
  /** Its machine kept what it had done, for the next run to go on from. */
  workKept?: boolean;
  /** Nobody asked: delivered work was sent back to be corrected, and the answer says what to change. */
  sentBack?: boolean;
}

/** A task linked to the claimed one, by a kind read from the claimed one. */
export interface LinkedTask {
  key: string;
  kind: string;
  /** Null for a task of another board, which is its key and nothing else */
  title: string | null;
  status: string;
}

/** What the board holds around a task, as far as the machine's owner may read it. */
export interface TaskContext {
  fields: { name: string; value: string }[];
  epic: { key: string; title: string; status: string; description: string; descriptionCut: boolean } | null;
  links: LinkedTask[];
}

/** An uploaded file the task names, which may be a picture. */
export interface NamedFile {
  fileId: string;
  from: "description" | "criteria" | "comment";
  /** Of a comment only */
  author?: string;
  /** ISO time, of a comment only */
  writtenAt?: string;
}

/** The newest plan an agent wrote for the task, as the board judged it against the task's text when it was claimed. */
export interface TaskPlan {
  /** Names the text the task had then; sent back with a plan written for it */
  basis: string;
  /** `at` is empty where the board sent no moment */
  approved: { text: string; remarks: string; by: string; username: string; at: string } | null;
  /** One that cannot be carried out, for the next plan to start from */
  previous: { text: string; why: "rejected" | "outdated" | "finished" | "unanswered"; remarks: string; by: string } | null;
}

export interface ClaimedTask {
  taskId: string;
  projectId: string;
  taskKey: string;
  taskNumber: number;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  attempts: number;
  // The prior gate rejection's own reason, empty when the last thing that happened to this task
  // was not a rejection. The coding step's prompt always carries it; the reviewer sees it only under
  // a person's answer to it, and is otherwise blind to there having been a retry at all (BP-289).
  previousRejectionReason: string;
  /** Null on a server from before BP-1266, and where nothing stopped the task. Reaches the reviewer only once answered, as above. */
  lastQuestion: LastQuestion | null;
  /** The stops before that one which people answered, oldest first; empty from a server before BP-1314 */
  answeredBefore: LastQuestion[];
  /** Null on a server from before BP-1275, where the owner may not read the board, and where reading it failed. The coding step's prompt only: the reviewer never gets it. */
  taskContext: TaskContext | null;
  /** Null on a server from before BP-1287, and where reading it failed. `more`: the task names files that are not listed. */
  namedFiles: { files: NamedFile[]; more: boolean } | null;
  /** Null unless the agent has a Plan step or a person approved a plan for the task. The model steps' prompts only; of it the reviewer gets the remarks of an approval. */
  plan: TaskPlan | null;
  /** What people of the board want of everything an agent writes, each on one line. Empty on a server from before BP-1277. Every step that writes or plans gets them, and the reviewer. */
  boardRules: string[];
  /** The open pull request this run adds commits to. Null for a run from base, and on a server from before BP-1269. Its address is empty where the worker could not read it. */
  /** `accepted`: the commits of this task a person accepted, in which an instruction file may differ from base. */
  /** `round`: failed CI sent it back and not a person. The run starts from that commit or not at all. */
  sentBack: { pullRequest: string; accepted?: string[]; round?: { head: string; failed: FailedCheck[] } } | null;
  /** This worker's own finding, never the board's: the run goes on from work of one that was told remarks. */
  goesOnFromSentBack?: true;
  // Resolved by the server at claim time and sent whole, not by reference: the agent can be edited
  // or deleted while this run holds the task, and a run has to mean what it meant when it started.
  agent: AgentSnapshot;
  // The run recorded on the task itself, read back from the claim response. Every phase event is
  // authorized against it, so a locally invented value would simply be dropped by the server.
  runId: string;
}

/** What a step asks a person. Every field is what the person is shown, and what the next run reads. */
export interface AgentQuestion {
  text: string;
  reason: string;
  options: string[];
  /** One of `options`, or empty */
  recommended: string;
}

export interface ExecutionResult {
  /** `not_caused` is offered only to a repair: what was refused is not this change's doing. */
  status: "completed" | "blocked" | "needs_answer" | "not_caused";
  summary: string;
  filesChanged: string[];
  testsAdded: string[];
  blockedReason: string;
  /** As the model wrote it; `questionIn` is what reads it */
  question?: unknown;
  /** A Plan step's, as the model wrote it; `planToApprove` is what reads it */
  plan?: unknown;
}

export type RunOutcome =
  | { kind: "result"; result: ExecutionResult }
  | { kind: "usage_limit" }
  | { kind: "timeout" }
  // Not the task's failure and not the agent's: this machine cannot run the step at all, and will
  // fail the next task identically. Separate from "error" because the two are accounted for
  // differently — see the released/machine-fault path in pipeline.ts.
  | { kind: "machine_fault"; message: string }
  // The worktree recorded at creation is no longer that directory, found at the confinement itself
  | { kind: "tampered"; finding: string }
  | { kind: "error"; message: string };

export interface DiffStats {
  changedLines: number;
  changedFiles: string[];
  patch: string;
  truncated: boolean;
  /**
   * The symlinks the change adds, rewrites or sends elsewhere by way of another, with what they point at. `--numstat` renders a
   * symlink as one added line in a file of that name, indistinguishable from an ordinary one-line
   * file — measured — so a gate reading `changedFiles` alone cannot see that the change added a
   * door out of the checkout (BP-509).
   */
  symlinks: TreeLink[];
  /** The links that lead out of the checkout, or nowhere that can be worked out, because of the change. */
  faultyLinks: FaultyLink[];
  /** The links the change leaves as they were: what it edits may be read through one (BP-1305). */
  unchangedLinks: PlacedLink[];
  /** The changed files that an instruction file pulls in with `@`, which no rule about names can tell. Null where they could not all be followed, and absent in a run that was told no remarks. */
  instructionImports?: string[] | null;
  /**
   * The changed files whose contents the patch does NOT carry, whatever the reason.
   *
   * Read off `--numstat`'s `-` for both counts, which is git saying "I am not going to show you
   * this one" — and that is the only signal that catches every way it happens. Measured on git
   * 2.50.1, three of them, none reached by `--no-ext-diff` or `--no-textconv`:
   *
   * - a bare `-diff` attribute, which needs no driver and no config at all;
   * - `diff=<name>` plus `[diff "<name>"] binary = true`, where the attribute reads as an ordinary
   *   driver name and only the config says what it does;
   * - a file git simply calls binary — a raw NUL inside a JavaScript block comment is enough, and
   *   nothing is planted anywhere.
   *
   * A genuinely binary asset lands here too, which is honest rather than a false positive: the
   * patch really does not show what changed in it.
   *
   * And one that `--numstat` does NOT catch, read from the file mode instead: a gitlink. Bumping a
   * submodule pointer measures `1  1` and prints two object ids, which is the whole of what a
   * reader is shown for a change that can carry anything at all — and it needs no `.gitmodules`
   * edit, so the protected path does not fire either.
   *
   * Whoever renders this patch as "the change" is rendering something with holes, and only they
   * can decide what that is worth (BP-381).
   */
  suppressedDiffs: string[];
  /**
   * The submodule pointers this change moves, which are a subset of `suppressedDiffs` and the one
   * subset no reader can judge at all.
   *
   * A bare `-diff` or a binary file at least declares itself: the patch says `Binary files … differ`
   * and the file list still names it. A gitlink measures `1  1` and prints two object ids, so
   * `diff-size` sees an ordinary two-line change, `protected-paths` sees a path nothing matches —
   * bumping a pointer needs no `.gitmodules` edit — and what the pointer now names can be anything
   * at all, in a repository none of these gates ever fetch (BP-603).
   */
  gitlinks: string[];
  // The commit the diff was taken against, resolved once to an object id rather than left as the
  // ref `HEAD`. The review gate checks this out to read the change, so "what the reviewer saw" and
  // "what the gates judged" are the same commit by construction (BP-404).
  headSha: string;
}

export interface GateContext {
  worktreePath: string;
  /** What a gate that confines anything confines to, rather than `worktreePath` resolved again (BP-804). */
  worktreeDir: RecordedDir;
  /** The `HOME` a project's own commands share across the run, beside the worktree and removed with it (BP-985). */
  gateHome: RecordedDir;
  /** The clone's `.git`, which a project's own commands may read so that git works in a linked worktree. */
  checkoutGitDir: string;
  task: ClaimedTask;
  result: ExecutionResult;
  diff: DiffStats;
  signal?: AbortSignal;
  /** Told once per model call the gate made; undefined when the call named no price */
  onCost?: (usd: number | undefined) => void;
}

export interface GateResult {
  ok: boolean;
  reason: string;
  /** What the gate ran, for the pull request to name when it passed (BP-780). */
  commands?: string[];
  /**
   * The gate did not judge the change — it could not run on this machine, and will not run for the
   * next task either. A refusal, reported as one, would blame the change for the machine and push
   * its branch; this routes it to the released path instead, with the attempt refunded.
   */
  machineFault?: boolean;
  /** The worktree was replaced under the gate, which is the run's doing and not the machine's (BP-804). */
  tampered?: string;
  /** Set only where the suite itself ran to its end and failed: never for an install, a timeout or a missing program. */
  suite?: SuiteFailure;
  /** The change caused this and another edit may settle it. Absent is no: a gate that does not know must not start a repair. */
  repairable?: boolean;
  /** It was stopped by its time limit, and judged nothing. */
  outOfTime?: boolean;
  /** What a failed command printed, for the step that repairs it. */
  printed?: PrintedOutput;
}

/** Cleaned of secrets and of what does not print, and cut to its end. */
export interface PrintedText {
  text: string;
  cut: boolean;
}

/** Apart, because warnings on one stream crowd out the failure on the other. */
export interface PrintedOutput {
  stdout: PrintedText;
  stderr: PrintedText;
  /** The whole of it without times, process ids and order, so that one failure can be told from another. */
  fingerprint: string;
}

export interface PassedCheck {
  name: string;
  commands: string[];
  durationMs: number;
}

/**
 * A gate's verdict on one commit. A gate this machine could not run gave none. `files-changed` is a
 * pass over files that could not be shown to be the commit's, which says nothing of the commit.
 */
export interface JudgedCheck extends PassedCheck {
  result: "passed" | "refused" | "files-changed";
  commit: string;
}

export interface Gate {
  name: string;
  run(context: GateContext): Promise<GateResult>;
}
