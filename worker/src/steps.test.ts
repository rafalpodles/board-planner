import { describe, it, expect, vi } from "vitest";
import { BranchTakenError, RefusedRefError, UnansweredPushError, type MergeOutcome } from "./delivery.js";
import { TamperedCheckoutError } from "./commit.js";
import { StoppedByPerson } from "./run-stops.js";
import { REPAIR_PROMPT } from "./repair.js";
import { runStep, StepContext } from "./steps.js";
import { ClaimedTask, ExecutionResult, JudgedCheck, SnapshotEntry } from "./types.js";
import { claimedTask } from "./__fixtures__/task.js";

const base = { key: "implement", kind: "step" as const, name: "Implement" };

const completed: ExecutionResult = {
  status: "completed",
  summary: "did it",
  filesChanged: [],
  testsAdded: [],
  blockedReason: "",
};

const passed = (name: string, commit: string): JudgedCheck => ({ name, result: "passed", commit, commands: [`npm run ${name}`], durationMs: 5 });

function ctx(over: Partial<StepContext> = {}) {
  const state = over.state ?? {
    committed: false,
    uncommittedWork: false,
    commits: [],
    pushed: false,
    pushedCommit: "",
    prUrl: "",
    merged: false,
    mergeQueued: false,
    summary: "",
    checks: [],
    lastResult: completed,
  };
  const baseSha = over.baseSha ?? "base";
  // Mirrors an untampered checkout: the range holds exactly state.commits, and HEAD is their
  // newest — or baseSha itself when this run made none. Individual tests override `runner` when
  // they need to exercise the guard's refusal path.
  const runner = {
    run: vi.fn(async (_command: string, args: string[]) => {
      if (args.includes("rev-list")) {
        const stdout = state.commits.length ? [...state.commits].reverse().join("\n") + "\n" : "";
        return { code: 0, stdout, stderr: "", timedOut: false };
      }
      const head = state.commits[state.commits.length - 1] ?? baseSha;
      return { code: 0, stdout: `${head}\n`, stderr: "", timedOut: false };
    }),
  };
  const context = {
    worktreePath: "/wt",
    worktreeDir: { path: "/private/wt", dev: 1, ino: 2 },
    branch: "cp-1/x",
    task: { taskKey: "CP-1", title: "t", description: "", acceptanceCriteria: [] },
    executor: { execute: vi.fn(async () => ({ kind: "result", result: completed })) },
    delivery: {
      push: vi.fn(async () => {}),
      openPr: vi.fn(async () => "https://x/pull/7"),
      merge: vi.fn(async (): Promise<MergeOutcome> => "merged"),
    },
    commit: vi.fn(async () => "sha1"),
    tampering: vi.fn(async () => null),
    refusedAtPush: vi.fn(async (): Promise<string | null> => null),
    refusedAtMerge: vi.fn(async (): Promise<string | null> => null),
    state,
    timeoutMs: 1000,
    onEvent: vi.fn(),
    baseSha,
    continuedFrom: over.continuedFrom ?? null,
    runner,
    // Not the literal "git" — see commit.test.ts's gitPath comment (BP-641 review).
    gitPath: "/opt/homebrew/bin/git",
    ...over,
  } as unknown as StepContext;
  return context as StepContext & {
    executor: { execute: ReturnType<typeof vi.fn> };
    delivery: { push: ReturnType<typeof vi.fn>; openPr: ReturnType<typeof vi.fn>; merge: ReturnType<typeof vi.fn> };
    commit: ReturnType<typeof vi.fn>;
  };
}

function entry(over: Partial<SnapshotEntry>): SnapshotEntry {
  return { ...base, ...over };
}

describe("runStep — a model step", () => {
  it("runs it and commits what it wrote", async () => {
    const c = ctx();
    const outcome = await runStep(entry({ capability: "edit", prompt: "do it" }), c);

    expect(outcome).toEqual({ kind: "ok" });
    expect(c.commit).toHaveBeenCalled();
  });

  // BP-1278
  it("commits nothing of a step a person stopped, though the agent still ended with a result", async () => {
    const stop = new AbortController();
    const c = ctx({ signal: stop.signal });
    c.executor.execute.mockImplementation(async () => {
      stop.abort(new StoppedByPerson("Ann Lee"));
      return { kind: "result", result: completed };
    });

    const outcome = await runStep(entry({ capability: "edit" }), c);

    expect(outcome).toEqual({ kind: "error", message: "the run was stopped during this step" });
    expect(c.commit).not.toHaveBeenCalled();
    expect(c.state.uncommittedWork).toBe(false);
  });

  // BP-804: a read-only step is confined too, and a replaced worktree would be its writable path
  it.each(["edit", "read-only"] as const)("refuses a %s step over a tampered checkout without spawning it", async (capability) => {
    const c = ctx({ tampering: vi.fn(async () => "its directory /private/wt replaced by a symlink") });

    const outcome = await runStep(entry({ capability }), c);

    expect(outcome).toEqual({
      kind: "tampered",
      finding: "its directory /private/wt replaced by a symlink",
      message: "refusing to run Implement: the checkout now has its directory /private/wt replaced by a symlink",
    });
    expect(c.executor.execute).not.toHaveBeenCalled();
    expect(c.commit).not.toHaveBeenCalled();
  });

  it("reports a worktree the executor found replaced as tampering, not as a machine fault", async () => {
    const c = ctx();
    c.executor.execute.mockResolvedValue({ kind: "tampered", finding: "its directory /private/wt replaced by a symlink" });

    const outcome = await runStep(entry({ capability: "edit" }), c);

    expect(outcome).toEqual({
      kind: "tampered",
      finding: "its directory /private/wt replaced by a symlink",
      message: "refusing to run Implement: the checkout now has its directory /private/wt replaced by a symlink",
    });
    expect(c.commit).not.toHaveBeenCalled();
  });

  it("hands the executor the directory recorded at creation", async () => {
    const c = ctx();
    await runStep(entry({ capability: "edit" }), c);

    expect(c.executor.execute.mock.calls[0][0]).toMatchObject({ worktreeDir: { path: "/private/wt", dev: 1, ino: 2 } });
  });

  it("does not commit after a read-only step, which cannot have written anything", async () => {
    const c = ctx();
    await runStep(entry({ key: "analyse", capability: "read-only" }), c);

    expect(c.commit).not.toHaveBeenCalled();
  });

  it("gives the model the block's prompt, model and capability", async () => {
    const c = ctx();
    await runStep(
      entry({ capability: "edit", prompt: "do it", model: "sonnet", fallbackModel: "haiku" }),
      c
    );

    expect(c.executor.execute.mock.calls[0][0].brief).toMatchObject({
      prompt: "do it",
      capability: "edit",
      model: "sonnet",
      fallbackModel: "haiku",
      timeoutMs: 1000,
    });
  });

  // BP-987
  it("tells the executor which coding CLI the step runs on, and nothing when the snapshot names none", async () => {
    const onCodex = ctx();
    await runStep(entry({ capability: "edit", provider: "codex", model: "gpt-5" }), onCodex);
    const old = ctx();
    await runStep(entry({ capability: "edit" }), old);

    expect(onCodex.executor.execute.mock.calls[0][0].brief).toMatchObject({ provider: "codex", model: "gpt-5" });
    expect(old.executor.execute.mock.calls[0][0].brief.provider).toBeUndefined();
  });

  // Telemetry is how the board shows a run is alive and the only place cost is measured; a step
  // that drops it makes a forty-minute agent look like a hung one
  it("forwards the event stream, so tool use still reaches the board", async () => {
    const c = ctx();
    await runStep(entry({ capability: "edit" }), c);

    expect(c.executor.execute.mock.calls[0][0].onEvent).toBeTypeOf("function");
  });

  it("runs a repair on the worker's own prompt, with what was refused, and is told every check of the agent follows", async () => {
    const sequence = [{ key: "a", kind: "gate", name: "A", gateKind: "diff-size" }, entry({ capability: "edit" }), { key: "b", kind: "gate", name: "B", gateKind: "review" }];
    const c = ctx({ refused: "the refusal", position: 1, task: { taskKey: "CP-1", agent: { sequence } } as unknown as StepContext["task"] });

    await runStep(entry({ capability: "edit", prompt: "do it", model: "m", provider: "codex" }), c);

    expect(c.executor.execute.mock.calls[0][0].brief).toMatchObject({ prompt: REPAIR_PROMPT, refused: "the refusal", model: "m", provider: "codex", laterChecks: ["diff-size", "review"] });
    expect(c.commit).toHaveBeenCalledWith("CP-1: implement");
  });

  it("keeps the result of the step a repair follows, and adds to its summary", async () => {
    const first = { ...completed, filesChanged: ["a.ts"] };
    const c = ctx({ refused: "the refusal" });
    c.state.summary = "Added the thing.";
    c.state.lastResult = first;

    await runStep(entry({ capability: "edit" }), c);

    expect(c.state.lastResult).toBe(first);
    expect(c.state.summary).toBe("Added the thing.\n\ndid it");
  });

  it("takes the answer that the change did not cause it from a repair alone", async () => {
    const answer = { kind: "result", result: { ...completed, status: "not_caused", blockedReason: "the service is down" } };
    const repair = ctx({ refused: "the refusal" });
    repair.executor.execute.mockResolvedValue(answer);
    expect(await runStep(entry({ capability: "edit" }), repair)).toEqual({ kind: "blocked", reason: "the service is down", notCaused: true });

    const ordinary = ctx();
    ordinary.executor.execute.mockResolvedValue(answer);
    expect(await runStep(entry({ capability: "edit" }), ordinary)).toEqual({ kind: "blocked", reason: "the service is down" });
    expect(ordinary.commit).not.toHaveBeenCalled();
  });

  it("carries a blocked result out rather than treating it as success", async () => {
    const c = ctx({
      executor: {
        execute: vi.fn(async () => ({
          kind: "result",
          result: { ...completed, status: "blocked", blockedReason: "unclear" },
        })),
      } as never,
    });

    expect(await runStep(entry({ capability: "edit" }), c)).toEqual({
      kind: "blocked",
      reason: "unclear",
    });
  });

  it("carries a question out with the step that asked it", async () => {
    const question = { text: "Which database?", reason: "", options: [], recommended: "" };
    const c = ctx({
      position: 2,
      executor: { execute: vi.fn(async () => ({ kind: "result", result: { ...completed, status: "needs_answer", question } })) } as never,
    });

    expect(await runStep(entry({ key: "implement", name: "Implement", capability: "edit" }), c)).toEqual({
      kind: "asked",
      question: { ...question, optionsLeftOut: 0, step: "implement", stepName: "Implement", stepIndex: 2 },
    });
    expect(c.commit).not.toHaveBeenCalled();
  });

  describe("that plans (BP-1276)", () => {
    const plan = { basis: "a".repeat(64), approved: null, previous: null };
    const approved = { text: "1. Change a.ts", remarks: "", by: "Anna", username: "anna", at: "2027-01-02T10:00:00Z" };
    const planning = (standing: ClaimedTask["plan"], result: object) =>
      ctx({
        position: 0,
        task: claimedTask({ plan: standing }),
        executor: { execute: vi.fn(async () => ({ kind: "result", result: { ...completed, ...result } })) } as never,
      });
    const PLAN = { key: "plan-for-approval", name: "Plan", capability: "plan" } as const;

    it("stops the run with the plan, and commits nothing", async () => {
      const c = planning(plan, { plan: "1. Change a.ts" });

      expect(await runStep(entry(PLAN), c)).toMatchObject({ kind: "asked", question: { kind: "plan", text: "1. Change a.ts", basis: plan.basis, step: "plan-for-approval", stepIndex: 0 } });
      expect(c.commit).not.toHaveBeenCalled();
    });

    it("goes on without asking the model anything once a person approved the plan", async () => {
      const c = planning({ ...plan, approved }, { plan: "another" });

      expect(await runStep(entry(PLAN), c)).toEqual({ kind: "ok" });
      expect(c.executor.execute).not.toHaveBeenCalled();
    });

    it("asks again where the board says nothing of a plan", async () => {
      expect(await runStep(entry(PLAN), planning(null, { plan: "1. Change a.ts" }))).toMatchObject({ kind: "asked", question: { kind: "plan" } });
    });

    it("may ask a question instead, which is then a question", async () => {
      const outcome = await runStep(entry(PLAN), planning(plan, { status: "needs_answer", question: { text: "Which database?" }, plan: "" }));
      expect(outcome).toMatchObject({ kind: "asked", question: { text: "Which database?" } });
      expect(outcome).not.toHaveProperty("question.kind");
    });

    it("fails on an empty plan, rather than go on to write without one", async () => {
      expect(await runStep(entry(PLAN), planning(plan, {}))).toEqual({ kind: "error", message: "the step ended without a plan" });
    });
  });

  it("passes a usage limit and a timeout straight through", async () => {
    for (const kind of ["usage_limit", "timeout"] as const) {
      const c = ctx({ executor: { execute: vi.fn(async () => ({ kind })) } as never });
      expect(await runStep(entry({ capability: "edit" }), c)).toEqual({ kind });
    }
  });

  // The comment on that try/catch says letting it throw would destroy the only copy of the work,
  // and nothing exercised it: the commit spy in this file could not reject
  it("turns a failed commit into the step's own error rather than letting it throw", async () => {
    const c = ctx({
      commit: vi.fn(async () => {
        throw new Error("git commit failed: pre-commit hook");
      }),
    });

    const outcome = await runStep(entry({ capability: "edit" }), c);

    expect(outcome).toEqual({ kind: "error", message: expect.stringContaining("pre-commit hook") });
    expect(c.state.committed).toBe(false);
  });

  // What the pipeline reads to keep the worktree: whichever call threw, the agent's work is in the
  // tree and in no history, and the `finally` is the only thing between it and `remove --force`
  // (BP-506).
  it("records that work was written which no commit captured", async () => {
    const c = ctx({
      commit: vi.fn(async () => {
        throw new Error("git add failed: pathspec");
      }),
    });

    await runStep(entry({ capability: "edit" }), c);

    expect(c.state.uncommittedWork).toBe(true);
  });

  it("leaves that flag alone when the commit went through", async () => {
    const c = ctx();

    await runStep(entry({ capability: "edit" }), c);

    expect(c.state.uncommittedWork).toBe(false);
  });

  // The refusal is its own outcome rather than an error carrying a sentence: the pipeline parks the
  // task and keeps the tree as evidence, where an error from a model step is requeued.
  it("tells a tampered checkout from a git failure", async () => {
    const c = ctx({
      commit: vi.fn(async () => {
        throw new TamperedCheckoutError("filter.z.clean (local)");
      }),
    });

    const outcome = await runStep(entry({ capability: "edit" }), c);

    expect(outcome).toEqual({
      kind: "tampered",
      finding: "filter.z.clean (local)",
      message: expect.stringContaining("filter.z.clean"),
    });
    expect(c.state.uncommittedWork).toBe(true);
  });

  it("says the tree changed once a commit is recorded, and not for a step that committed nothing", async () => {
    const treeChanged = vi.fn();
    const landed = ctx({ treeChanged });
    await runStep(entry({ kind: "step", capability: "edit" }), landed);
    expect(treeChanged).toHaveBeenCalledTimes(1);

    treeChanged.mockClear();
    await runStep(entry({ kind: "step", capability: "edit" }), ctx({ treeChanged, commit: vi.fn(async () => "") }));
    expect(treeChanged).not.toHaveBeenCalled();
  });

  it("fails the step without losing a commit when what follows the commit throws", async () => {
    const c = ctx({ treeChanged: () => { throw new Error("disk full"); } });

    const outcome = await runStep(entry({ kind: "step", capability: "edit" }), c);

    expect(outcome).toMatchObject({ kind: "error", message: expect.stringContaining("disk full") });
    expect(c.state.commits).toEqual(["sha1"]);
    expect(c.state.committed).toBe(true);
    expect(c.state.uncommittedWork).toBe(false);
  });

  it("records that it committed, so an exit after it keeps the worktree", async () => {
    const c = ctx();

    await runStep(entry({ capability: "edit" }), c);

    expect(c.state.committed).toBe(true);
  });

  it("records every sha it commits, oldest first", async () => {
    const c = ctx({ commit: vi.fn(async () => "sha1") });

    await runStep(entry({ capability: "edit" }), c);

    expect(c.state.commits).toEqual(["sha1"]);
  });

  it("records nothing when the step committed nothing", async () => {
    const c = ctx({ commit: vi.fn(async () => "") });

    await runStep(entry({ capability: "edit" }), c);

    expect(c.state.commits).toEqual([]);
  });

  // A no-op edit step must not tell the push step there is something to deliver, and must not tell
  // an exit after it that the worktree holds work worth keeping.
  it("does not record committed when the step committed nothing", async () => {
    const c = ctx({ commit: vi.fn(async () => "") });

    await runStep(entry({ capability: "edit" }), c);

    expect(c.state.committed).toBe(false);
  });

  // committed is sticky across steps: a later no-op edit step must not erase what an earlier one
  // already committed, or an exit after it would destroy the only copy of that work.
  it("keeps committed true when a later step commits nothing", async () => {
    const c = ctx({ commit: vi.fn().mockResolvedValueOnce("sha1").mockResolvedValueOnce("") });

    await runStep(entry({ capability: "edit" }), c);
    await runStep(entry({ capability: "edit" }), c);

    expect(c.state.committed).toBe(true);
  });

  // The gate context takes one result and a composed agent produces several
  it("remembers the most recent result and summary for the gates that follow", async () => {
    const c = ctx();
    await runStep(entry({ capability: "edit" }), c);

    expect(c.state.summary).toBe("did it");
    expect(c.state.lastResult).toEqual(completed);
  });
});

describe("runStep — a worker action", () => {
  it("pushes on the push step and calls no model", async () => {
    const c = ctx({ state: { committed: true, uncommittedWork: false, commits: ["sha1"], pushed: false, pushedCommit: "", prUrl: "", merged: false, mergeQueued: false, summary: "", checks: [], lastResult: completed } });
    await runStep(entry({ key: "push", deterministic: true }), c);

    expect(c.delivery.push).toHaveBeenCalledWith("/wt", "cp-1/x", "sha1", "base");
    expect(c.executor.execute).not.toHaveBeenCalled();
  });

  // BP-1127: no agent may push a workflow, whether or not it carries a Protected files gate
  it("refuses to push what no agent may push, and says why", async () => {
    const c = ctx({ state: { committed: true, uncommittedWork: false, commits: ["sha1"], pushed: false, pushedCommit: "", prUrl: "", merged: false, mergeQueued: false, summary: "", checks: [], lastResult: completed } });
    vi.mocked(c.refusedAtPush).mockResolvedValue("the change edits CI workflows or actions (.github/workflows/ci.yml)");

    const outcome = await runStep(entry({ key: "push", deterministic: true }), c);

    expect(outcome).toEqual({ kind: "error", message: expect.stringMatching(/^refusing to push: .*ci\.yml/), undeliverable: true });
    expect(c.delivery.push).not.toHaveBeenCalled();
    expect(c.state.pushed).toBe(false);
  });

  it("refuses nothing itself when no commit was recorded, leaving delivery to say so", async () => {
    const c = ctx();
    await runStep(entry({ key: "push", deterministic: true }), c);

    expect(c.delivery.push).toHaveBeenCalledWith("/wt", "cp-1/x", "", "base");
  });

  // RunState.commits is documented "oldest first", and the push step reads its *last* element —
  // so that ordering is load-bearing, not incidental
  it("pushes the newest of several commits, not the first", async () => {
    const c = ctx({ commit: vi.fn().mockResolvedValueOnce("sha1").mockResolvedValueOnce("sha2") });

    await runStep(entry({ capability: "edit" }), c);
    await runStep(entry({ capability: "edit" }), c);
    expect(c.state.commits).toEqual(["sha1", "sha2"]);

    await runStep(entry({ key: "push", deterministic: true }), c);

    expect(c.delivery.push).toHaveBeenCalledWith("/wt", "cp-1/x", "sha2", "base");
  });

  it("opens no pull request for a run that corrects one, and names that one as soon as it has pushed (BP-1269)", async () => {
    const corrects = "https://github.com/acme/app/pull/7";
    const c = ctx({ commit: vi.fn(async () => "sha1"), corrects });
    await runStep(entry({ capability: "edit" }), c);
    expect(await runStep(entry({ key: "pull-request", deterministic: true }), c)).toEqual({ kind: "error", message: `no step before this one pushed to ${corrects}` });

    await runStep(entry({ key: "push", deterministic: true }), c);

    expect(c.state.prUrl).toBe(corrects);
    expect(await runStep(entry({ key: "pull-request", deterministic: true }), c)).toEqual({ kind: "ok" });
    expect(c.delivery.openPr).not.toHaveBeenCalled();
  });

  // Review of BP-780: Implement → test-run → Implement listed test-run as passed on code it never saw
  it("leaves a check a later commit made stale out of the pull request", async () => {
    const c = ctx({ commit: vi.fn(async () => "sha2") });
    c.state.commits.push("sha1");
    c.state.checks.push(passed("test-run", "sha1"));

    await runStep(entry({ capability: "edit" }), c);
    await runStep(entry({ key: "push", deterministic: true }), c);
    await runStep(entry({ key: "pull-request", deterministic: true }), c);

    expect(c.delivery.openPr.mock.calls[0][4]).toEqual([]);
  });

  it("keeps the checks when a step commits nothing", async () => {
    const c = ctx({ commit: vi.fn(async () => "") });
    c.state.commits.push("sha1");
    c.state.checks.push(passed("test-run", "sha1"));

    await runStep(entry({ capability: "edit" }), c);
    await runStep(entry({ key: "push", deterministic: true }), c);
    await runStep(entry({ key: "pull-request", deterministic: true }), c);

    expect(c.delivery.openPr.mock.calls[0][4]).toHaveLength(1);
  });

  it("tells a model step which gates follow it in the sequence", async () => {
    const implement = entry({ key: "implement", capability: "edit" });
    const sequence = [
      entry({ key: "plan", capability: "read-only" }),
      implement,
      entry({ key: "build", kind: "gate", gateKind: "build" }),
      entry({ key: "review", kind: "gate", gateKind: "review" }),
    ];
    const c = ctx({
      task: { taskKey: "CP-1", title: "t", description: "", acceptanceCriteria: [], agent: { sequence } },
    } as never);

    await runStep(implement, c);

    expect(c.executor.execute.mock.calls[0][0].brief.laterChecks).toEqual(["build", "review"]);
  });

  // Review of BP-780: the same step object twice in one sequence, and indexOf answered for the
  // first — so the second was promised a gate that had already run before it
  it("answers for the step at this position, not the first one that looks like it", async () => {
    const step = entry({ key: "implement", capability: "edit" });
    const sequence = [
      step,
      entry({ key: "build", kind: "gate", gateKind: "build" }),
      step,
      entry({ key: "test-run", kind: "gate", gateKind: "test-run" }),
    ];
    const task = { taskKey: "CP-1", title: "t", description: "", acceptanceCriteria: [], agent: { sequence } };

    const first = ctx({ task, position: 0 } as never);
    await runStep(step, first);
    const second = ctx({ task, position: 2 } as never);
    await runStep(step, second);

    expect(first.executor.execute.mock.calls[0][0].brief.laterChecks).toEqual(["build", "test-run"]);
    expect(second.executor.execute.mock.calls[0][0].brief.laterChecks).toEqual(["test-run"]);
  });

  it("gives the pull request the checks the run passed", async () => {
    const c = ctx();
    c.state.pushedCommit = "sha1";
    const build = passed("build", "sha1");
    c.state.checks.push(build, { ...passed("review", "sha1"), result: "refused" });

    await runStep(entry({ key: "pull-request", deterministic: true }), c);

    expect(c.delivery.openPr).toHaveBeenCalledWith("/wt", c.branch, c.task, "", [build]);
  });

  it("remembers the pull request url, and that a merge happened", async () => {
    const c = ctx();
    await runStep(entry({ key: "pull-request", deterministic: true }), c);
    await runStep(entry({ key: "merge", deterministic: true }), c);

    expect(c.state.prUrl).toBe("https://x/pull/7");
    expect(c.state.merged).toBe(true);
  });

  it("merges the work a continued run went on from when it added no commit to it", async () => {
    const c = ctx({ continuedFrom: "start1" });
    c.state.prUrl = "https://x/pull/7";
    await runStep(entry({ key: "merge", deterministic: true }), c);

    expect(c.delivery.merge).toHaveBeenCalledWith("/wt", "https://x/pull/7", "start1", c.signal);
  });

  // BP-1127: a pull request waiting on required checks is not merged, and must not be reported so
  it("remembers a merge left to GitHub's auto-merge as queued, not merged", async () => {
    const c = ctx();
    c.delivery.merge.mockResolvedValue("queued");
    await runStep(entry({ key: "pull-request", deterministic: true }), c);
    await runStep(entry({ key: "merge", deterministic: true }), c);

    expect(c.state.merged).toBe(false);
    expect(c.state.mergeQueued).toBe(true);
  });

  it("remembers the commit it pushed, not one made after the push", async () => {
    const c = ctx();
    c.state.commits.push("sha1");
    await runStep(entry({ key: "push", deterministic: true }), c);
    c.state.commits.push("sha2");

    expect(c.state.pushedCommit).toBe("sha1");
  });

  // The composition rules refuse this shape on save, but a snapshot may predate them
  it("refuses a merge step with no pull request to merge", async () => {
    const c = ctx();
    const outcome = await runStep(entry({ key: "merge", deterministic: true }), c);

    expect(outcome.kind).toBe("error");
    expect(c.delivery.merge).not.toHaveBeenCalled();
  });

  it("names a worker action it does not implement", async () => {
    const outcome = await runStep(entry({ key: "deploy", deterministic: true }), ctx());

    expect(outcome).toEqual({ kind: "error", message: expect.stringContaining("deploy") });
  });

  it.each([
    ["push", "refusing to push"],
    ["pull-request", "refusing to open a pull request"],
    ["merge", "refusing to merge"],
  ])("refuses to %s a checkout whose .git file changed (BP-794)", async (key, said) => {
    const c = ctx({
      state: { committed: true, uncommittedWork: false, commits: ["sha1"], pushed: true, pushedCommit: "", prUrl: "https://x/pull/7", merged: false, mergeQueued: false, summary: "", checks: [], lastResult: completed },
      tampering: vi.fn(async () => 'its .git file reading "gitdir: /wt/.y"'),
    });

    const outcome = await runStep(entry({ key, deterministic: true }), c);

    expect(outcome).toEqual({ kind: "error", message: `${said}: the checkout now has its .git file reading "gitdir: /wt/.y"`, undeliverable: true });
    expect(c.delivery.push).not.toHaveBeenCalled();
    expect(c.delivery.openPr).not.toHaveBeenCalled();
    expect(c.delivery.merge).not.toHaveBeenCalled();
  });

  it("refuses to push a history it did not write", async () => {
    const c = ctx({
      state: { committed: true, uncommittedWork: false, commits: ["sha1"], pushed: false, pushedCommit: "", prUrl: "", merged: false, mergeQueued: false, summary: "", checks: [], lastResult: completed },
      runner: {
        run: vi.fn(async (_command: string, args: string[]) =>
          args.includes("rev-list")
            ? { code: 0, stdout: "shaX\nsha1\n", stderr: "", timedOut: false }
            : { code: 0, stdout: "shaX\n", stderr: "", timedOut: false }
        ),
      } as never,
    });

    const outcome = await runStep(entry({ key: "push", deterministic: true }), c);

    expect(outcome).toEqual({
      kind: "error",
      message: expect.stringContaining("refusing to push"),
      undeliverable: true,
    });
    expect(c.delivery.push).not.toHaveBeenCalled();
    expect(c.state.pushed).toBe(false);
  });

  it.each([
    [new BranchTakenError("cp-1/x", "cp-1/x-2"), true],
    [new BranchTakenError("cp-1/x", "", "declined", true), true],
    [new BranchTakenError("cp-1/x", "", "Connection refused"), undefined],
    [new RefusedRefError("pre-receive hook declined", true), true],
    [new RefusedRefError("failed to update ref", false), undefined],
    [new Error("Push failed: Connection refused"), undefined],
    [new UnansweredPushError("no answer"), undefined],
  ])("says that the work cannot be delivered only when the server declined it or has it elsewhere: %s", async (error, undeliverable) => {
    const c = ctx();
    vi.mocked(c.delivery.push).mockRejectedValue(error);

    const outcome = await runStep(entry({ key: "push", deterministic: true }), c);

    expect(outcome.kind === "error" && outcome.undeliverable).toBe(undeliverable);
  });
});
