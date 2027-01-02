import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isJournalCommand, isJournalPath, JOURNAL_BATCH, MAX_JOURNAL_ENTRIES, MAX_JOURNAL_PATH } from "./journal-shapes.js";
import { printable } from "./quote.js";
import { scrub } from "./scrub.js";
import type { StepOutcome } from "./steps.js";
import type { StreamEvent } from "./stream.js";
import type { GateResult } from "./types.js";
import { hitUsageLimit } from "./usage-limit.js";

export type StepState = "started" | "done" | "failed" | "stopped" | "asked" | "timed-out" | "unfinished";
export type CheckState = "started" | "passed" | "failed" | "stopped" | "unfinished";

/** Everything the board can be told about what a run does, short of what it says already elsewhere. */
export type JournalEntry =
  | { kind: "step"; key: string; state: StepState; repair?: true }
  | { kind: "check"; key: string; state: CheckState; repositoryId?: string }
  | { kind: "file"; state: "read" | "written"; path?: string; outside?: true; repositoryId?: string }
  | { kind: "command"; command?: string }
  | { kind: "limit" };

export type SentEntry = JournalEntry & { seq: number; age: number };

export interface JournalBatch {
  taskId: string;
  runId: string;
  entries: SentEntry[];
}

/** A worktree the agent works in, and the board's id for its repository where the project has several. */
export interface JournalTree {
  path: string;
  repositoryId?: string;
}

export interface RunJournal {
  step(key: string, trees: JournalTree[], run: () => Promise<StepOutcome>, repair?: boolean): Promise<StepOutcome>;
  check(key: string, run: () => Promise<GateResult>, repositoryId?: string): Promise<GateResult>;
  event(event: StreamEvent): void;
  end(): void;
}

export const NO_JOURNAL: RunJournal = { step: (_key, _trees, run) => run(), check: (_key, run) => run(), event() {}, end() {} };

// What is left is for the steps and checks that follow, so a run that touched a great many files still says how it went
const ACTIVITY_LIMIT = MAX_JOURNAL_ENTRIES - 200;
const MAX_WAITING_CALLS = 200;

const READS = new Set(["Read"]);
const WRITES = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

function pathOf(input: unknown): string | undefined {
  const { file_path: file, notebook_path: notebook } = (input ?? {}) as Record<string, unknown>;
  const path = typeof file === "string" ? file : notebook;
  return typeof path === "string" && path ? path : undefined;
}

// Two ways to write one place: a temporary folder on a Mac is a link
function rootsOf(path: string): string[] {
  try {
    return [...new Set([path, realpathSync(path)])];
  } catch {
    return [path];
  }
}

function shownPath(path: string): string | undefined {
  const clean = scrub(printable(path).replace(/\s+/g, " ")).split("/").map(scrub).join("/");
  const cut = clean.length > MAX_JOURNAL_PATH ? `…${clean.slice(-(MAX_JOURNAL_PATH - 1)).replace(/^[\udc00-\udfff]/, "")}` : clean;
  return isJournalPath(cut) ? cut : undefined;
}

/** Where a file is inside the worktree that holds it, or nothing but that it is in none. Null where no such file exists. */
export function placeOf(path: string, trees: JournalTree[]): { path?: string; outside?: true; repositoryId?: string } | null {
  if (!trees.length) return null;
  const absolute = resolve(trees[0].path, path);
  for (const tree of trees) {
    for (const root of rootsOf(tree.path)) {
      const inside = relative(root, absolute);
      if (!inside || inside === ".." || inside.startsWith("../") || isAbsolute(inside)) continue;
      // Anything can be written where a path belongs; only what is on the disk is a path
      try {
        lstatSync(join(root, inside));
      } catch {
        return null;
      }
      const shown = shownPath(inside);
      return { ...(shown ? { path: shown } : {}), ...(tree.repositoryId ? { repositoryId: tree.repositoryId } : {}) };
    }
  }
  return { outside: true };
}

// What a shell splits on, and no other space: those stay inside a value
const BLANKS = /^[ \t\n]*/;
const ENDS_A_WORD = /[ \t\n;|&<>()]/;

function wordAt(text: string, from: number): { word: string; end: number; plain: boolean } {
  let word = "";
  let plain = true;
  let at = from;
  for (; at < text.length && !ENDS_A_WORD.test(text[at]); at += 1) {
    const char = text[at];
    if (char === '"' || char === "'") {
      const close = text.indexOf(char, at + 1);
      if (close === -1) return { word: "", end: text.length, plain: false };
      if (/[\\$`]/.test(text.slice(at, close))) plain = false;
      word += text.slice(at + 1, close);
      at = close;
      continue;
    }
    if (char === "\\" || char === "$" || char === "`") plain = false;
    word += char;
  }
  return { word, end: at, plain };
}

/** The program a command line starts, without its folder; nothing where that cannot be told for sure. */
export function programOf(command: string): string | undefined {
  const text = command.replace(BLANKS, "");
  for (let at = 0; at < text.length; ) {
    const { word, end, plain } = wordAt(text, at);
    if (!plain || !word) return undefined;
    if (/^[A-Za-z_]\w*\+?=/.test(word)) {
      // After `TOKEN= ` or `TOKEN="" ` the next word may be the value, put there by mistake
      if (!/[ \t\n]/.test(text[end] ?? "") || word.endsWith("=")) return undefined;
      at = end + BLANKS.exec(text.slice(end))![0].length;
      continue;
    }
    if (/[:=@]/.test(word)) return undefined;
    const name = word.split("/").pop();
    return isJournalCommand(name) && scrub(name) === name ? name : undefined;
  }
  return undefined;
}

const STEP_STATES: Record<StepOutcome["kind"], StepState> = {
  ok: "done",
  asked: "asked",
  blocked: "unfinished",
  timeout: "timed-out",
  usage_limit: "unfinished",
  machine_fault: "unfinished",
  tampered: "unfinished",
  error: "failed",
};

function checkState(verdict: GateResult): CheckState {
  if (verdict.ok) return "passed";
  return verdict.machineFault || verdict.tampered || verdict.outOfTime || hitUsageLimit(verdict) ? "unfinished" : "failed";
}

interface Sink {
  add(entry: JournalEntry): void;
  end(): void;
}

/** Turns what a run does into entries. Nothing it does can fail the run or make it wait. */
export function createRunJournal(sink: Sink, signal?: AbortSignal): RunJournal {
  let trees: JournalTree[] = [];
  let count = 0;
  let limited = false;
  let last = "";
  let waiting = new Map<string, { state: "read" | "written"; path: string }>();

  const quietly = (work: () => void): void => {
    try {
      work();
    } catch {
      // A journal nobody can write is not the run's problem
    }
  };

  function add(entry: JournalEntry): void {
    const activity = entry.kind === "file" || entry.kind === "command";
    if (count >= MAX_JOURNAL_ENTRIES || (activity && limited)) return;
    // A file read in several pieces is read once
    const same = JSON.stringify(entry);
    if (entry.kind === "file" && same === last) return;
    last = same;
    limited ||= activity && count >= ACTIVITY_LIMIT;
    count += 1;
    sink.add(activity && limited ? { kind: "limit" } : entry);
  }

  function used(block: Record<string, unknown>): void {
    const { id, name, input } = block;
    if (typeof name !== "string") return;
    if (name === "Bash") {
      const line = (input as { command?: unknown } | undefined)?.command;
      if (typeof line !== "string") return;
      const command = programOf(line);
      return add({ kind: "command", ...(command ? { command } : {}) });
    }
    const state = READS.has(name) ? "read" : WRITES.has(name) ? "written" : undefined;
    const path = pathOf(input);
    if (!state || path === undefined || typeof id !== "string") return;
    waiting.set(id, { state, path });
    if (waiting.size > MAX_WAITING_CALLS) waiting.delete(waiting.keys().next().value as string);
  }

  function answered(block: Record<string, unknown>): void {
    const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
    const call = waiting.get(id);
    waiting.delete(id);
    if (!call || block.is_error === true) return;
    const place = placeOf(call.path, trees);
    if (place) add({ kind: "file", state: call.state, ...place });
  }

  return {
    async step(key, inTrees, run, repair = false) {
      const say = (state: StepState) => quietly(() => add({ kind: "step", key, state, ...(repair ? { repair: true } : {}) }));
      trees = inTrees;
      waiting = new Map();
      say("started");
      try {
        const outcome = await run();
        say(outcome.kind !== "ok" && signal?.aborted ? "stopped" : STEP_STATES[outcome.kind]);
        return outcome;
      } catch (error) {
        say(signal?.aborted ? "stopped" : "failed");
        throw error;
      }
    },

    async check(key, run, repositoryId) {
      const say = (state: CheckState) => quietly(() => add({ kind: "check", key, state, ...(repositoryId ? { repositoryId } : {}) }));
      say("started");
      try {
        const verdict = await run();
        say(!verdict.ok && signal?.aborted ? "stopped" : checkState(verdict));
        return verdict;
      } catch (error) {
        say(signal?.aborted ? "stopped" : "unfinished");
        throw error;
      }
    },

    event(event) {
      if (event.type !== "assistant" && event.type !== "user") return;
      quietly(() => {
        const content = (event as { message?: { content?: unknown } }).message?.content;
        if (!Array.isArray(content)) return;
        for (const block of content as unknown[]) {
          if (typeof block !== "object" || block === null) continue;
          const { type } = block as { type?: unknown };
          if (event.type === "assistant" && type === "tool_use") used(block as Record<string, unknown>);
          if (event.type === "user" && type === "tool_result") answered(block as Record<string, unknown>);
        }
      });
    },

    end: () => quietly(() => sink.end()),
  };
}

export type PostJournal = (batch: JournalBatch, signal: AbortSignal) => Promise<{ full: boolean }>;

const SEND_EVERY_MS = 3_000;
const SEND_TIMEOUT_MS = 15_000;
const MAX_WAIT_MS = 60_000;
const GIVE_UP_AFTER_END_MS = 10 * 60_000;
const RUNS_KEPT = 3;
// The board has no such route, or will not take this run's journal however often it is asked
const REFUSED_FOR_GOOD = new Set([400, 401, 403, 404, 405, 413]);

export interface Journals {
  begin(run: { taskId: string; runId: string }, signal?: AbortSignal): RunJournal;
}

/**
 * Carries what a run did to the board, apart from everything the run itself needs: in order, a batch at a
 * time, and again after a lost connection. Kept in memory alone, so what had not gone when this process
 * stops is lost.
 */
export function createJournals(post: PostJournal, now: () => number = Date.now): Journals {
  const sending: { drop(): void }[] = [];

  function createSender(run: { taskId: string; runId: string }): Sink & { drop(): void } {
    let buffer: (JournalEntry & { seq: number; at: number })[] = [];
    let seq = 0;
    let off = false;
    let inFlight = false;
    let failures = 0;
    let endedAt: number | null = null;
    let timer: NodeJS.Timeout | undefined;
    const sender = { add, end, drop };

    function drop(): void {
      off = true;
      buffer = [];
      clearTimeout(timer);
      const place = sending.indexOf(sender);
      if (place >= 0) sending.splice(place, 1);
    }

    function plan(wait: number): void {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void send();
      }, wait);
      timer.unref?.();
    }

    async function send(): Promise<void> {
      if (off || buffer.length === 0) return;
      inFlight = true;
      const batch = buffer.slice(0, JOURNAL_BATCH);
      try {
        const entries = batch.map(({ at, ...entry }) => ({ ...entry, age: Math.max(0, now() - at) }));
        const { full } = await post({ ...run, entries }, AbortSignal.timeout(SEND_TIMEOUT_MS));
        failures = 0;
        buffer = buffer.slice(batch.length);
        if (full) return drop();
      } catch (error) {
        failures += 1;
        if (REFUSED_FOR_GOOD.has((error as { status?: number }).status ?? 0)) return drop();
        if (endedAt !== null && now() - endedAt > GIVE_UP_AFTER_END_MS) return drop();
      } finally {
        inFlight = false;
      }
      if (buffer.length > 0) plan(waitNow());
      else if (endedAt !== null) drop();
    }

    function waitNow(): number {
      if (failures) return Math.min(SEND_EVERY_MS * 2 ** (failures - 1), MAX_WAIT_MS);
      return buffer.length >= JOURNAL_BATCH || endedAt !== null ? 0 : SEND_EVERY_MS;
    }

    function add(entry: JournalEntry): void {
      if (off) return;
      seq += 1;
      buffer.push({ ...entry, seq, at: now() });
      if (!inFlight && !timer) plan(seq === 1 ? 0 : SEND_EVERY_MS);
    }

    function end(): void {
      if (off) return;
      endedAt = now();
      if (inFlight || failures) return;
      if (buffer.length === 0) drop();
      else plan(0);
    }

    return sender;
  }

  return {
    begin({ taskId, runId }, signal) {
      const sender = createSender({ taskId, runId });
      sending.push(sender);
      if (sending.length > RUNS_KEPT) sending[0].drop();
      return createRunJournal(sender, signal);
    },
  };
}
