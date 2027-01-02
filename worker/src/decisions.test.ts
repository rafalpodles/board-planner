import { describe, it, expect, vi, type Mock } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecisionRequest, DecisionSettlement } from "./api.js";

type CreateDecision = (record: DecisionRequest) => Promise<void>;
import {
  acceptability,
  branchFor,
  createMarkerStore,
  DecisionContext,
  DecisionMarker,
  heldTaskKeys,
  MarkerFs,
  openDecision,
  parseDecisions,
  ServerDecision,
  settleDecisions,
  sha256,
} from "./decisions.js";
import { BranchTakenError } from "./delivery.js";
import { UnreadableLinksError } from "./diff.js";
import { claimedTask } from "./__fixtures__/task.js";
import { gateCommandsOf } from "./gates/gate-commands.js";
import { DiffStats } from "./types.js";
import { BaseAccess } from "./workspace.js";
import { recordDir } from "./sandbox.js";

function memoryFs(): MarkerFs & { files: Map<string, string>; modes: string[] } {
  const files = new Map<string, string>();
  const modes: string[] = [];
  return {
    files,
    modes,
    mkdir: (path) => modes.push(`mkdir ${path}`),
    writeFile: (path, text) => {
      modes.push(`write ${path}`);
      files.set(path, text);
    },
    readFile: (path) => files.get(path) ?? null,
    remove: (path) => {
      files.delete(path);
    },
    listNames: () => [...files.keys()].map((path) => path.split("/").pop()!),
  };
}

function diff(over: Partial<DiffStats> = {}): DiffStats {
  return {
    changedLines: 4,
    changedFiles: ["package.json", "src/a.ts"],
    patch: "diff --git a/package.json b/package.json\n+  \"x\": 1\n",
    truncated: false,
    headSha: "a".repeat(40),
    symlinks: [], faultyLinks: [], unchangedLinks: [],
    suppressedDiffs: [], gitlinks: [],
    ...over,
  };
}

// Not the literal "git" — see commit.test.ts's gitPath comment (BP-641 review).
const gitPath = "/opt/homebrew/bin/git";
const PIN = { workTree: "/wt/CP-158", gitDir: "/repo/.git/worktrees/CP-158", pointer: "gitdir: /repo/.git/worktrees/CP-158\n", flagged: [] };

describe("the marker that holds a worktree back from the reaper", () => {
  it("is written under the state directory, named for the task", () => {
    const fs = memoryFs();
    const store = createMarkerStore("/state", fs);
    store.write(marker());

    expect([...fs.files.keys()]).toEqual(["/state/decisions/CP-158.json"]);
    expect(store.read("CP-158")?.commit).toBe("c0ffee");
  });

  it("creates the directory before writing into it", () => {
    const fs = memoryFs();
    createMarkerStore("/state", fs).write(marker());

    expect(fs.modes).toEqual(["mkdir /state/decisions", "write /state/decisions/CP-158.json"]);
  });

  // api.ts refuses a task key that is not a name; this is the second sink where one becomes a path
  it("refuses a task key that would climb out of the directory", () => {
    const store = createMarkerStore("/state", memoryFs());

    expect(() => store.write(marker({ taskKey: "../../etc/cron" }))).toThrow(/refusing/);
    expect(() => store.read("../../etc/cron")).toThrow(/refusing/);
  });

  it("reads a file that is not a marker as nothing rather than throwing", () => {
    const fs = memoryFs();
    fs.files.set("/state/decisions/CP-158.json", "{ not json");

    expect(createMarkerStore("/state", fs).read("CP-158")).toBeNull();
  });

  /**
   * Keyed on the root and not on the project, because `rebind` resolves several projects onto one
   * checkout — so a sibling project's reaping pass shares this root, and filtering by project
   * would let it destroy the very worktree somebody is being asked about.
   */
  it("answers which task keys under a root are held, ignoring another root's", () => {
    const fs = memoryFs();
    const store = createMarkerStore("/state", fs);
    store.write(marker({ taskKey: "CP-1", worktreeRoot: "/wt" }));
    store.write(marker({ taskKey: "CP-2", worktreeRoot: "/elsewhere" }));

    expect([...heldTaskKeys(store, "/wt")]).toEqual(["CP-1"]);
  });
});

function marker(over: Partial<DecisionMarker> = {}): DecisionMarker {
  return {
    taskKey: "CP-158",
    worktreeRoot: "/wt",
    worktreePath: "/wt/CP-158",
    projectId: "p1",
    taskId: "t1",
    commit: "c0ffee",
    baseSha: "base1",
    baseBranch: "main",
    createdAt: new Date(1000).toISOString(),
    ...over,
  };
}

describe("whether a refused change may be accepted at all", () => {
  it("offers an ordinary protected-path change", () => {
    expect(acceptability(diff())).toEqual({ acceptable: true, unacceptableReason: "" });
  });

  // For a push event GitHub runs the workflow from the pushed ref, so accepting one would run the
  // agent's own version of CI. The one family excluded on purpose.
  it("refuses a change that edits what CI itself does, naming the file", () => {
    const verdict = acceptability(diff({ changedFiles: ["src/a.ts", ".github/workflows/ci.yml"] }));

    expect(verdict.acceptable).toBe(false);
    expect(verdict.unacceptableReason).toContain(".github/workflows/ci.yml");
  });

  it("refuses a composite action too, which no other rule here matches", () => {
    expect(acceptability(diff({ changedFiles: [".github/actions/setup/action.yml"] })).acceptable).toBe(
      false
    );
  });

  it("refuses a symlink in place of the workflows, and leaves one in place of .agents to a person", () => {
    const link = (path: string) => diff({ changedFiles: [path], symlinks: [{ path, target: "docs/x" }] });

    expect(acceptability(link(".github")).unacceptableReason).toContain("`.github` → `docs/x`");
    expect(acceptability(link(".agents")).acceptable).toBe(true);
  });

  it("leaves a symlink that points at a workflow to a person, since GitHub does not run it from there", () => {
    const link = { path: "docs/ci/release.yml", target: "../../.github/workflows/release.yml" };

    expect(acceptability(diff({ changedFiles: [link.path], symlinks: [link] })).acceptable).toBe(true);
  });

  it.each(["leaves", "unresolvable"] as const)("refuses a change with a symlink at fault: %s", (fault) => {
    const links = Array.from({ length: 9 }, (_, at) => ({ path: `x${at}${"p".repeat(300)}`, target: "t".repeat(900), fault }));
    const { acceptable, unacceptableReason } = acceptability(diff({ faultyLinks: links }));

    expect(acceptable).toBe(false);
    expect(unacceptableReason).toContain("`x0pp");
    expect(unacceptableReason.length).toBeLessThanOrEqual(500);
    expect(unacceptableReason).toMatch(/a person's own commit to make\.$/);
  });

  // The server cuts this reason at 500 characters
  it("keeps the whole of its reason however long the names are", () => {
    const links = Array.from({ length: 50 }, (_, at) => ({ path: `${"p".repeat(500)}${at}/.github`, target: "t".repeat(900) }));
    const { unacceptableReason } = acceptability(diff({ changedFiles: links.map(({ path }) => path), symlinks: links }));

    expect(unacceptableReason.length).toBeLessThanOrEqual(500);
    expect(unacceptableReason).toMatch(/and 49 more\).*a person's own commit to make\.$/);
  });

  /**
   * `DiffStats.truncated` exists and the first draft of this design never consulted it. The record
   * IS the reading surface, so a change too large to show is one nobody can honestly accept.
   */
  /**
   * Three ways the contents vanish while `--numstat` goes on listing the path, plus a real binary
   * — indistinguishable from here, and deliberately treated the same: a file listed as changed
   * with its contents missing is one nobody has been shown.
   */
  it("refuses a change whose contents git does not show, naming the file", () => {
    const verdict = acceptability(diff({ suppressedDiffs: ["package.json"] }));

    expect(verdict.acceptable).toBe(false);
    expect(verdict.unacceptableReason).toContain("package.json");
    expect(verdict.unacceptableReason).toMatch(/not been shown/);
  });

  it("refuses a change whose patch was cut, because that is not what was shown", () => {
    const verdict = acceptability(diff({ truncated: true }));

    expect(verdict.acceptable).toBe(false);
    expect(verdict.unacceptableReason).toMatch(/not all of it/);
  });
});

describe("opening a decision", () => {
  function deps(over: { createDecision?: Mock<CreateDecision> } = {}) {
    const fs = memoryFs();
    const markers = createMarkerStore("/state", fs);
    const createDecision = over.createDecision ?? vi.fn<CreateDecision>().mockResolvedValue(undefined);
    return { fs, markers, api: { createDecision }, scrub: (text: string) => text, createDecision };
  }

  function input(d = diff()) {
    return {
      task: claimedTask(),
      gate: "protected-paths",
      diff: d,
      worktreePath: "/wt/CP-158",
      worktreeRoot: "/wt",
      baseSha: "base1",
      baseBranch: "main",
      continuedFrom: null,
      pin: PIN,
      dir: { path: "/wt/CP-158", dev: 1, ino: 2 },
    };
  }

  it("records the whole change, not only the files that tripped the gate", async () => {
    const d = deps();
    await openDecision(d, input());

    const [record] = d.createDecision.mock.calls[0];
    expect(record.files).toEqual(["package.json", "src/a.ts"]);
    expect(record.protectedFiles).toEqual(["package.json"]);
  });

  it("shows a symlink named like a protected folder as what tripped the gate", async () => {
    const d = deps();
    await openDecision(d, input(diff({ changedFiles: [".agents", "src/a.ts"], symlinks: [{ path: ".agents", target: "docs/x" }] })));

    expect(d.createDecision.mock.calls[0][0].protectedFiles).toEqual([".agents"]);
  });

  it("shows a symlink the change sends out of the checkout, though the change does not hold it", async () => {
    const d = deps();
    await openDecision(d, input(diff({ changedFiles: ["a/b"], faultyLinks: [{ path: "x", target: "a/b/..", fault: "leaves" }] })));

    expect(d.createDecision.mock.calls[0][0]).toMatchObject({ protectedFiles: ["x"], acceptable: false });
  });

  it("shows a file a protected link leads to, which a person may accept unless it is a workflow", async () => {
    const behind = (path: string) => diff({ changedFiles: ["d/x.yml", "src/a.ts"], unchangedLinks: [{ path, target: "d", at: "d" }] });
    const d = deps();
    await openDecision(d, input(behind(".agents")));
    await openDecision(d, input(behind(".github/workflows")));

    expect(d.createDecision.mock.calls[0][0]).toMatchObject({ protectedFiles: ["d/x.yml"], acceptable: true });
    expect(d.createDecision.mock.calls[1][0]).toMatchObject({ protectedFiles: ["d/x.yml"], acceptable: false });
    expect(d.createDecision.mock.calls[1][0].unacceptableReason).toContain("`d/x.yml`, which the link `.github/workflows` leads to");
  });

  it("shows a symlink in place of a folder the project's own command runs from", async () => {
    const d = deps();
    const link = { path: ".venv", target: "docs/x" };
    await openDecision(d, {
      ...input(diff({ changedFiles: [link.path, "src/a.ts"], symlinks: [link] })),
      commands: gateCommandsOf({ testCommand: "./.venv/bin/pytest" }),
    });

    expect(d.createDecision.mock.calls[0][0].protectedFiles).toEqual([".venv"]);
  });

  it("shows a file the project's own command names as what tripped the gate", async () => {
    const d = deps();
    const base = input();
    await openDecision(d, {
      ...base,
      diff: { ...base.diff, changedFiles: ["bin/test", "src/a.ts"] },
      commands: gateCommandsOf({ testCommand: "./bin/test" }),
    });

    expect(d.createDecision.mock.calls[0][0].protectedFiles).toEqual(["bin/test"]);
  });

  /**
   * `headSha` and not the last commit the run made: `collectDiff` resolved it with
   * `rev-parse --verify HEAD^{commit}` and judged the change against it, so this is the one value
   * for which "the commit named in the record is the change that was judged" is true.
   */
  it("remembers what a continued run continued from, and says nothing of it for a run from base", async () => {
    const d = deps();
    await openDecision(d, { ...input(), continuedFrom: "c".repeat(40) });
    expect(d.markers.read("CP-158")).toMatchObject({ baseSha: "base1", baseBranch: "main", continuedFrom: "c".repeat(40) });

    await openDecision(d, input());
    expect(d.markers.read("CP-158")).not.toHaveProperty("continuedFrom");
  });

  it("names the commit the diff was actually taken against", async () => {
    const d = deps();
    await openDecision(d, input());

    expect(d.createDecision.mock.calls[0][0].commit).toBe("a".repeat(40));
    expect(d.markers.read("CP-158")).toMatchObject({
      commit: "a".repeat(40),
      // The settlement re-derives the patch against this, and it is stored nowhere else: the
      // server deliberately holds neither the base nor the worktree path
      baseSha: "base1",
      worktreePath: "/wt/CP-158",
      worktreeRoot: "/wt",
      projectId: "CP",
    });
  });

  it("names an imported file as what tripped the gate where the work was sent back", async () => {
    const d = deps();
    const changed = { ...diff(), changedFiles: ["docs/rules.md"], instructionImports: ["docs/rules.md"] };
    const sentBack = { pullRequest: "https://github.com/o/r/pull/7" };
    await openDecision(d, { ...input(), diff: changed });
    await openDecision(d, { ...input(), task: claimedTask({ sentBack }), diff: changed });

    expect(d.createDecision.mock.calls.map(([record]) => record.protectedFiles)).toEqual([[], ["docs/rules.md"]]);
  });

  // Redaction is not reproducible from the board's side, and the machine re-derives git's own
  // output at settle time — so the digest has to be over the patch before it was scrubbed.
  it("digests the patch git printed, while storing the redacted copy", async () => {
    const d = { ...deps(), scrub: () => "[redacted]" };
    const createDecision = vi.fn<CreateDecision>().mockResolvedValue(undefined);
    await openDecision({ ...d, api: { createDecision } }, input());

    const [record] = createDecision.mock.calls[0];
    expect(record.patch).toBe("[redacted]");
    expect(record.patchSha256).toBe(sha256(diff().patch));
  });

  /**
   * A button over a worktree the reaper is free to destroy is worse than no button, so the marker
   * goes first — and if it cannot be written, nothing is offered at all.
   */
  it("aborts the record when the marker cannot be written", async () => {
    const fs = memoryFs();
    fs.writeFile = () => {
      throw new Error("read-only state directory");
    };
    const createDecision = vi.fn<CreateDecision>();

    await expect(
      openDecision(
        { markers: createMarkerStore("/state", fs), api: { createDecision }, scrub: (t) => t },
        input()
      )
    ).rejects.toThrow(/read-only/);
    expect(createDecision).not.toHaveBeenCalled();
  });

  // Otherwise a failed offer pins a worktree for ever: nothing on the board will ever answer it.
  it("takes the marker back when the record cannot be posted", async () => {
    const d = deps({ createDecision: vi.fn<CreateDecision>().mockRejectedValue(new Error("500")) });

    await expect(openDecision(d, input())).rejects.toThrow("500");
    expect(d.markers.read("CP-158")).toBeNull();
  });
});

describe("what the server says is waiting on this machine", () => {
  const row = {
    taskId: "t1",
    projectId: "p1",
    taskKey: "CP-158",
    title: "Add a thing",
    commit: "a".repeat(40),
    patchSha256: "b".repeat(64),
    state: "accepted",
    attempts: 1,
    decidedAt: "2026-09-01T12:00:00.000Z",
  };

  it("reads a well-formed row", () => {
    expect(parseDecisions([row])).toEqual([row]);
  });

  // Two of these values reach git as arguments, so a row missing one is dropped whole rather than
  // defaulted: a decision with an empty commit is a push of nothing, reported as delivered.
  it("drops a row whose commit is not an object id", () => {
    expect(parseDecisions([{ ...row, commit: "--upload-pack=touch /tmp/x" }])).toEqual([]);
    expect(parseDecisions([{ ...row, commit: "" }])).toEqual([]);
  });

  it("drops a row whose task key is not a name this worker can use", () => {
    expect(parseDecisions([{ ...row, taskKey: "../../etc" }])).toEqual([]);
  });

  it("reads anything that is not a list as nothing", () => {
    expect(parseDecisions(undefined)).toEqual([]);
    expect(parseDecisions({ taskId: "t1" })).toEqual([]);
  });
});

describe("acting on a verdict", () => {
  function harness(over: Partial<DecisionContext> = {}) {
    const fs = memoryFs();
    const markers = createMarkerStore("/state", fs);
    markers.write(marker({ commit: "a".repeat(40) }));

    const settled: DecisionSettlement[] = [];
    // What the server did with each report. `settle` answering false is the case every branch
    // below has to survive without destroying the only copy of the work.
    let settleLands = true;
    const push = vi.fn().mockResolvedValue(undefined);
    const openPr = vi.fn().mockResolvedValue("https://github.com/o/r/pull/7");
    const destroyWorktree = vi.fn().mockResolvedValue(undefined);
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: `${"a".repeat(40)}\n`, stderr: "", timedOut: false });
    const collectDiff = vi.fn().mockResolvedValue(diff());

    const context: DecisionContext = {
      worktreeRoot: "/wt",
      destroyWorktree,
      delivery: { push, openPr, continuing: vi.fn(), noteBaseMoved: vi.fn() },
      runner: { run } as never,
      gitPath,
      collectDiff,
      ...over,
    };

    return {
      markers,
      settled,
      settleFails: () => {
        settleLands = false;
      },
      settleLands: () => {
        settleLands = true;
      },
      push,
      openPr,
      destroyWorktree,
      run,
      collectDiff,
      deps: {
        markers,
        contextFor: async () => context,
        settle: async (settlement: DecisionSettlement) => {
          settled.push(settlement);
          return settleLands;
        },
        note: vi.fn(),
        log: vi.fn(),
      },
    };
  }

  function decision(over: Partial<ServerDecision> = {}): ServerDecision {
    return {
      taskId: "t1",
      projectId: "p1",
      taskKey: "CP-158",
      title: "Add a thing",
      commit: "a".repeat(40),
      patchSha256: sha256(diff().patch),
      state: "accepted",
      attempts: 0,
      decidedAt: "2026-09-01T12:00:00.000Z",
      ...over,
    };
  }

  // A real wall-clock instant: the unbound-marker bound below is measured against Date.now()
  const LATER = Date.now();

  it("pushes the accepted commit by name and opens a pull request", async () => {
    const h = harness();
    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.push).toHaveBeenCalledWith("/wt/CP-158", "cp-158/worker", "a".repeat(40), "base1");
    expect(h.openPr).toHaveBeenCalledWith("/wt/CP-158", "cp-158/worker", expect.anything(), expect.any(String));
    expect(h.settled).toEqual([
      { taskId: "t1", state: "delivered", prUrl: "https://github.com/o/r/pull/7" },
    ]);
  });

  it("pushes what a continued run was held for the way that run would have", async () => {
    const h = harness();
    const continued = { push: vi.fn().mockResolvedValue(undefined), openPr: vi.fn().mockResolvedValue("https://github.com/o/r/pull/7") };
    const { delivery } = await h.deps.contextFor();
    vi.mocked(delivery.continuing).mockReturnValue(continued as unknown as ReturnType<typeof delivery.continuing>);
    h.markers.write(marker({ commit: "a".repeat(40), continuedFrom: "c".repeat(40), startBranch: "jan/fix" }));

    await settleDecisions(h.deps, [decision()], LATER);

    expect(delivery.continuing).toHaveBeenCalledWith("c".repeat(40), { startBranch: "jan/fix" });
    expect(continued.push).toHaveBeenCalledWith("/wt/CP-158", "cp-158/worker", "a".repeat(40), "base1");
    expect(continued.openPr).toHaveBeenCalledOnce();
    expect(h.push).not.toHaveBeenCalled();
  });

  describe("when the base branch may have moved while a person read the change (BP-1307)", () => {
    const PR = "https://github.com/o/r/pull/7";
    const HEAD = "d".repeat(40);

    function moving(changedOnBase: BaseAccess["changedOnBase"]) {
      const order: string[] = [];
      const noteBaseMoved = vi.fn(async () => void order.push("note"));
      const h = harness({ base: { branch: "main", changedOnBase } as BaseAccess });
      h.destroyWorktree.mockImplementation(async () => void order.push("worktree removed"));
      const delivered = async () => {
        (await h.deps.contextFor()).delivery.noteBaseMoved = noteBaseMoved;
        await settleDecisions(h.deps, [decision()], LATER);
      };
      return { ...h, noteBaseMoved, order, delivered };
    }

    it("names the files both changed since the run began, while the worktree is still there", async () => {
      const asked = vi.fn(async () => ({ head: HEAD, files: ["README.md", ...diff().changedFiles] }));
      const h = moving(asked);
      await h.delivered();

      expect(asked).toHaveBeenCalledWith("base1");
      expect(h.noteBaseMoved).toHaveBeenCalledWith("/wt/CP-158", PR, { branch: "main", from: "base1", to: HEAD, files: diff().changedFiles });
      expect(h.order).toEqual(["note", "worktree removed"]);
    });

    it.each([
      ["did not move", { head: "base1", files: [] }],
      ["changed other files", { head: HEAD, files: ["README.md"] }],
    ])("has no file to name when it %s", async (_when, answer) => {
      const h = moving(async () => answer);
      await h.delivered();

      expect(h.noteBaseMoved).toHaveBeenCalledWith("/wt/CP-158", PR, expect.objectContaining({ files: [] }));
    });

    it.each([
      ["the project's base branch was changed since", "develop"],
      ["the marker is from before it named the branch", undefined],
    ])("says nothing of the base when %s", async (_when, baseBranch) => {
      const asked = vi.fn(async () => ({ head: HEAD, files: diff().changedFiles }));
      const h = moving(asked);
      h.markers.write({ ...h.markers.read("CP-158")!, baseBranch });
      await h.delivered();

      expect(asked).not.toHaveBeenCalled();
      expect(h.noteBaseMoved).not.toHaveBeenCalled();
      expect(h.settled).toEqual([{ taskId: "t1", state: "delivered", prUrl: PR }]);
    });

    it("leaves a line in the log when the worker stops between the board's answer and the note", async () => {
      const h = moving(() => new Promise(() => {}));
      void h.delivered();
      await vi.waitFor(() => expect(h.settled).toHaveLength(1));

      await settleDecisions(h.deps, [], LATER + 1);

      const said = (h.deps.log as Mock).mock.calls.flat().join("\n");
      expect(said).toContain(`CP-158: ${PR} was opened for a decision that ended before this machine was done with it`);
      expect(said).toContain("may lack the note on what the base branch changed meanwhile");
      expect(h.destroyWorktree).toHaveBeenCalledWith("CP-158");
    });

    it("leaves the change delivered when the base branch cannot be read", async () => {
      const h = moving(async () => {
        throw new Error("could not read https://x:ghp_0123456789abcdefghijklmnopqrstuvwxyz@github.com/o/r");
      });
      await h.delivered();

      expect(h.settled).toEqual([{ taskId: "t1", state: "delivered", prUrl: PR }]);
      expect(h.markers.list()).toEqual([]);
      const said = (h.deps.log as Mock).mock.calls.flat().join("\n");
      expect(said).toContain(`CP-158: Could not say in ${PR} whether \`main\` changed the same files meanwhile`);
      expect(said).not.toContain("ghp_");
    });

    it("waits for the board to hold the pull request", async () => {
      const h = moving(async () => ({ head: HEAD, files: diff().changedFiles }));
      h.settleFails();
      await h.delivered();

      expect(h.noteBaseMoved).not.toHaveBeenCalled();
    });
  });

  /**
   * `git push -- <branch>` resolves the branch in the ref store the linked worktree SHARES with
   * the main clone, so `rev-parse HEAD` in this directory is not what would be sent.
   */
  it("reads the branch ref rather than HEAD", async () => {
    const h = harness();
    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.run.mock.calls[0][1]).toContain("refs/heads/cp-158/worker");
    expect(h.run.mock.calls[0][1]).not.toContain("HEAD");
  });

  it("refuses the push when the branch has moved off the accepted commit", async () => {
    const h = harness();
    h.run.mockResolvedValue({ code: 0, stdout: `${"b".repeat(40)}\n`, stderr: "", timedOut: false });

    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.push).not.toHaveBeenCalled();
    expect(h.settled[0]).toMatchObject({ state: "refused" });
    expect(h.settled[0].error).toMatch(/not at the accepted/);
  });

  // BP-794: a kept worktree's .git file is still the agent's to have rewritten, and a push through
  // it would read the remote from whatever repository it now names
  it("says the worktree is gone when its directory is", async () => {
    const h = harness();
    const workTree = join(tmpdir(), "bp794-decision-gone-never-created");
    h.markers.write({
      ...h.markers.read("CP-158")!,
      pin: { workTree, gitDir: "/repo/.git/worktrees/CP-158", pointer: "gitdir: /repo/.git/worktrees/CP-158\n", flagged: [] },
    });

    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.push).not.toHaveBeenCalled();
    expect(h.settled[0]).toMatchObject({ state: "refused", error: `the worktree at ${workTree} is gone` });
  });

  it("refuses the push when the worktree's .git file is not the one the run recorded", async () => {
    const workTree = mkdtempSync(join(tmpdir(), "bp794-decision-"));
    try {
      writeFileSync(join(workTree, ".git"), `gitdir: ${workTree}/.y\n`);
      const h = harness();
      h.markers.write({
        ...h.markers.read("CP-158")!,
        pin: { workTree, gitDir: "/repo/.git/worktrees/CP-158", pointer: "gitdir: /repo/.git/worktrees/CP-158\n", flagged: [] },
      });

      await settleDecisions(h.deps, [decision()], LATER);

      expect(h.push).not.toHaveBeenCalled();
      expect(h.settled[0]).toMatchObject({ state: "refused" });
      expect(h.settled[0].error).toMatch(/^the worktree now has its \.git file reading "gitdir: .*\/\.y"/);
    } finally {
      rmSync(workTree, { recursive: true, force: true });
    }
  });

  // BP-804: pinTampering reads `.git` through the path, so a symlink to a copy of the pointer file
  // passed it, and the push, the pull request and the destroy all followed the link
  it("refuses the push when the worktree is now a symlink to a copy of itself", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bp804-decision-")));
    try {
      const workTree = join(dir, "CP-158");
      const pointer = "gitdir: /repo/.git/worktrees/CP-158\n";
      mkdirSync(workTree);
      writeFileSync(join(workTree, ".git"), pointer);
      const recorded = recordDir(workTree);
      renameSync(workTree, join(dir, "was"));
      mkdirSync(join(dir, "victim"));
      writeFileSync(join(dir, "victim", ".git"), pointer);
      symlinkSync(join(dir, "victim"), workTree);
      const h = harness();
      h.markers.write({
        ...h.markers.read("CP-158")!,
        worktreePath: workTree,
        pin: { workTree, gitDir: "/repo/.git/worktrees/CP-158", pointer, flagged: [] },
        dir: recorded,
      });

      await settleDecisions(h.deps, [decision()], LATER);

      expect(h.push).not.toHaveBeenCalled();
      expect(h.settled[0]).toMatchObject({
        state: "refused",
        error: `the worktree now has its directory ${workTree} replaced by a symlink`,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * The digest is the half the ref check cannot answer: a repository-local textconv or external
   * diff driver planted since the refusal renders the same commit as something else, which is the
   * change a person did NOT accept.
   */
  it("refuses the push when the change no longer matches what was accepted", async () => {
    const h = harness();
    h.collectDiff.mockResolvedValue(diff({ patch: "something else entirely" }));

    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.push).not.toHaveBeenCalled();
    expect(h.settled[0]).toMatchObject({ state: "refused" });
  });

  it("calls it failed, not refused, when this machine cannot read the links", async () => {
    const h = harness();
    h.collectDiff.mockRejectedValue(new UnreadableLinksError(new Error("could not fetch 5c45")));

    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.push).not.toHaveBeenCalled();
    expect(h.settled[0]).toMatchObject({ state: "failed", error: expect.stringContaining("could not fetch 5c45") });
  });

  it("calls it refused when the change could not be read for any other reason", async () => {
    const h = harness();
    h.collectDiff.mockRejectedValue(new Error("git quoted the path"));

    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.settled[0]).toMatchObject({ state: "refused", error: expect.stringContaining("git quoted the path") });
  });

  // Against the base the run recorded, which is the only thing that makes the digest comparable:
  // a re-derivation against some other base is a different patch and would always differ
  it("re-derives the patch against the base the run recorded", async () => {
    const h = harness();
    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.collectDiff).toHaveBeenCalledWith(expect.anything(), "/wt/CP-158", "base1");
  });

  /**
   * The panel renders this; a settlement that always reported the first attempt would say a
   * machine had tried once when it had tried five times. All three sites that do not deliver,
   * because pinning one leaves the other two free to report zero.
   */
  it("counts the attempt when the push itself broke", async () => {
    const h = harness();
    h.push.mockRejectedValue(new Error("remote hung up"));

    await settleDecisions(h.deps, [decision({ attempts: 2 })], LATER);

    expect(h.settled[0]).toMatchObject({ state: "failed", attempts: 3 });
  });

  it("counts the attempt when the worktree no longer matches", async () => {
    const h = harness();
    h.run.mockResolvedValue({ code: 0, stdout: `${"b".repeat(40)}\n`, stderr: "", timedOut: false });

    await settleDecisions(h.deps, [decision({ attempts: 2 })], LATER);

    expect(h.settled[0]).toMatchObject({ state: "refused", attempts: 3 });
  });

  it("counts the attempt when the worktree is gone altogether", async () => {
    const h = harness();
    h.markers.remove("CP-158");

    await settleDecisions(h.deps, [decision({ attempts: 2 })], LATER);

    expect(h.settled[0]).toMatchObject({ state: "refused", attempts: 3 });
  });

  it("refuses when this machine no longer holds a worktree for the task", async () => {
    const h = harness();
    h.markers.remove("CP-158");

    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.push).not.toHaveBeenCalled();
    expect(h.settled[0]).toMatchObject({ state: "refused" });
  });

  // failed, not refused: nothing is wrong with the change, and either can be accepted again
  it("reports a push that broke as failed, carrying the reason", async () => {
    const h = harness();
    h.push.mockRejectedValue(new Error("remote hung up"));

    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.settled[0]).toMatchObject({ state: "failed" });
    expect(h.settled[0].error).toMatch(/remote hung up/);
  });

  // BP-1292. Refused, not failed: accepting it again would meet the same commits
  it("refuses an accepted change whose branch holds somebody else's commits, saying where it went", async () => {
    const h = harness();
    h.push.mockRejectedValue(new BranchTakenError("`cp-158/worker` holds commits by Jan", "cp-158/worker-2"));

    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.openPr).not.toHaveBeenCalled();
    expect(h.destroyWorktree).not.toHaveBeenCalled();
    expect(h.settled[0]).toMatchObject({ state: "refused", attempts: 1 });
    expect(h.settled[0].error).toMatch(/^This run's work is on `cp-158\/worker-2`, .*holds commits by Jan/);
  });

  // Until the pull request exists, this worktree is the only copy of the work
  it("keeps the worktree until the pull request is open, then removes it", async () => {
    const h = harness();
    h.openPr.mockRejectedValue(new Error("gh exploded"));

    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.destroyWorktree).not.toHaveBeenCalled();
    expect(h.markers.read("CP-158")).not.toBeNull();
  });

  it("removes the worktree and the marker once it is delivered", async () => {
    const h = harness();
    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.destroyWorktree).toHaveBeenCalledWith("CP-158");
    expect(h.markers.read("CP-158")).toBeNull();
  });

  it("removes the worktree on a decline and says so, rather than leaving it to be found", async () => {
    const h = harness();
    await settleDecisions(h.deps, [decision({ state: "declined" })], LATER);

    expect(h.destroyWorktree).toHaveBeenCalledWith("CP-158");
    expect(h.push).not.toHaveBeenCalled();
    expect(h.settled).toEqual([{ taskId: "t1", state: "discarded" }]);
  });

  it("leaves a pending decision alone — it is waiting on a person", async () => {
    const h = harness();
    await settleDecisions(h.deps, [decision({ state: "pending" })], LATER);

    expect(h.push).not.toHaveBeenCalled();
    expect(h.destroyWorktree).not.toHaveBeenCalled();
    expect(h.settled).toEqual([]);
    expect(h.markers.read("CP-158")).not.toBeNull();
  });

  /**
   * The one-poll window: `openPr` succeeded, the settlement did not land, and the decision was
   * answered some other way before the retry. The pull request is open on the remote and the board
   * will never name it, so the sweep is the only place it is written down at all.
   */
  it("says which pull request it opened and never managed to report", async () => {
    const h = harness();
    h.settleFails();
    await settleDecisions(h.deps, [decision()], LATER);
    expect(h.markers.read("CP-158")?.openedPr).toBe("https://github.com/o/r/pull/7");

    // …and the person gives up before the next poll, so the row is gone from the live list
    await settleDecisions(h.deps, [], LATER + 1);

    expect(h.deps.log).toHaveBeenCalledWith(
      expect.stringContaining("https://github.com/o/r/pull/7")
    );
  });

  /**
   * `openPr` returns whatever `gh` printed, and a push against a credential-bearing remote puts
   * the credential straight into that url — which is why `reporter.ts` scrubs it at both board
   * sinks. This log is a third sink, added later, and it went to the operator's stderr raw.
   */
  it("does not put a credential in the log along with the pull request", async () => {
    const h = harness({
      delivery: {
        push: vi.fn().mockResolvedValue(undefined),
        openPr: vi.fn().mockResolvedValue("https://x-access-token:ghp_0123456789abcdefghijklmnopqrstuvwxyz@github.com/o/r/pull/7"),
        continuing: vi.fn(),
        noteBaseMoved: vi.fn(),
      },
    } as Partial<DecisionContext>);
    h.settleFails();

    await settleDecisions(h.deps, [decision()], LATER);
    await settleDecisions(h.deps, [], LATER + 1);

    const said = (h.deps.log as Mock).mock.calls.flat().join("\n");
    // The host and the number stay: they are the diagnostic part, and without them the line says
    // nothing at all
    expect(said).toContain("github.com/o/r/pull/7");
    expect(said).not.toContain("ghp_0123456789abcdefghijklmnopqrstuvwxyz");
  });

  /**
   * The other end of a marker's life. A worktree on a project this machine no longer serves never
   * reaches the sweep — it is released on the TTL instead — so without a word there, the orphan
   * goes with the marker and is written down nowhere.
   */
  it("names the orphan when it releases the hold on a project it no longer serves", async () => {
    const h = harness();
    h.markers.write({
      ...h.markers.read("CP-158")!,
      openedPr: "https://github.com/o/r/pull/7",
      createdAt: new Date(LATER - 8 * 24 * 60 * 60_000).toISOString(),
    });
    const log = vi.fn();

    await settleDecisions({ ...h.deps, contextFor: async () => null, log }, [], LATER);

    expect(log).toHaveBeenCalledWith(expect.stringContaining("https://github.com/o/r/pull/7 was opened for it, and the board may not name it"));
    expect(h.markers.read("CP-158")).toBeNull();
  });

  /**
   * The url is written from the marker this pass already holds. Re-reading it here looked
   * equivalent and is not: `parse()` answers null for the truncated file a half-written marker
   * leaves behind, spreading null yields a marker with no `taskKey`, and `writeMarker` then
   * refuses it and swallows the error — losing the url in the one circumstance this line exists
   * for.
   */
  it("keeps the url when the marker file cannot be read back", async () => {
    const h = harness();
    h.settleFails();
    let reads = 0;
    const markers = {
      ...h.markers,
      // The first read is the pass picking the marker up; anything after it is the re-read.
      read: (taskKey: string) => (reads++ === 0 ? h.markers.read(taskKey) : null),
    };

    await settleDecisions({ ...h.deps, markers }, [decision()], LATER);

    const written = h.markers.read("CP-158");
    expect(written?.openedPr).toBe("https://github.com/o/r/pull/7");
    // And it is still a whole marker: the worktree it names is what the sweep needs to remove
    expect(written?.worktreePath).toBeTruthy();
  });

  // Nothing to say where nothing was opened
  it("says nothing about a pull request for a decision that never got that far", async () => {
    const h = harness();

    await settleDecisions(h.deps, [], LATER + 1);

    expect(h.deps.log).not.toHaveBeenCalledWith(expect.stringContaining("pull"));
  });

  // Abandoned by a person, or superseded by a second claim: the record has left the live list, and
  // the worktree it was holding back goes with it
  it("sweeps a marker whose decision is no longer live, and the worktree with it", async () => {
    const h = harness();
    await settleDecisions(h.deps, [], LATER);

    expect(h.destroyWorktree).toHaveBeenCalledWith("CP-158");
    expect(h.markers.read("CP-158")).toBeNull();
  });

  /**
   * `refreshServerState` is floored at 30 seconds, so a run that opened a decision a moment ago is
   * not yet in any list this pass holds. Sweeping on that destroys the worktree the person is
   * about to be asked about.
   */
  it("does not sweep a marker written after the list was fetched", async () => {
    const h = harness();
    h.markers.write(marker({ createdAt: new Date(LATER + 1).toISOString() }));

    await settleDecisions(h.deps, [], LATER);

    expect(h.destroyWorktree).not.toHaveBeenCalled();
    expect(h.markers.read("CP-158")).not.toBeNull();
  });

  /**
   * BP-381 review. `deps.settle` used to swallow a failure onto the outbox, so the lines after it
   * always ran: the worktree was destroyed, the marker dropped, and the NEXT pass — seeing the
   * server still say `accepted` and no marker — settled `refused`, which landed first and made the
   * real `delivered` a permanent 409. An open pull request the board never named.
   */
  describe("when the board does not take the report", () => {
    it("keeps the worktree and the marker after a delivered settlement is lost", async () => {
      const h = harness();
      h.settleFails();

      await settleDecisions(h.deps, [decision()], LATER);

      expect(h.push).toHaveBeenCalled();
      expect(h.destroyWorktree).not.toHaveBeenCalled();
      expect(h.markers.read("CP-158")).not.toBeNull();
    });

    /**
     * The same harness for both passes, which is the whole claim: what a failed settlement leaves
     * on disk has to be enough for the next one to finish. A second, fresh harness would be
     * asserting that a clean machine works.
     *
     * Idempotent by construction — the same commit to the same branch is "Everything up-to-date",
     * and `openPr` returns the pull request that already exists.
     */
    it("does the whole settlement again on the next pass, from what the first one left", async () => {
      const h = harness();
      h.settleFails();
      await settleDecisions(h.deps, [decision()], LATER);
      expect(h.settled).toHaveLength(1);

      h.settled.length = 0;
      h.settleLands();
      // Past the first backoff. The retry is spaced as well as counted, so a second pass in the
      // same minute is deliberately not one.
      await settleDecisions(h.deps, [decision()], LATER, () => LATER + 61_000);

      expect(h.settled).toEqual([
        { taskId: "t1", state: "delivered", prUrl: "https://github.com/o/r/pull/7" },
      ]);
      expect(h.destroyWorktree).toHaveBeenCalledWith("CP-158");
      expect(h.markers.read("CP-158")).toBeNull();
      // Twice, not once: the second pass redid the push rather than resuming somewhere
      expect(h.push).toHaveBeenCalledTimes(2);
    });

    // The other order deletes the only copy of the work and then finds out the report did not land
    it("does not remove a declined worktree until the board has the answer", async () => {
      const h = harness();
      h.settleFails();

      await settleDecisions(h.deps, [decision({ state: "declined" })], LATER);

      expect(h.settled).toEqual([{ taskId: "t1", state: "discarded" }]);
      expect(h.destroyWorktree).not.toHaveBeenCalled();
      expect(h.markers.read("CP-158")).not.toBeNull();
    });
  });

  /**
   * A task key is unique per project, not per machine, and `rebind` can put two projects on one
   * checkout. `destroyWorktree` resolves against the project the CONTEXT names, so a row naming a
   * sibling project would delete the wrong directory for the same key.
   */
  it("refuses a row whose project is not the one the worktree belongs to", async () => {
    const h = harness();
    await settleDecisions(h.deps, [decision({ projectId: "another-project" })], LATER);

    expect(h.push).not.toHaveBeenCalled();
    expect(h.destroyWorktree).not.toHaveBeenCalled();
    expect(h.markers.read("CP-158")).not.toBeNull();
    // Settled, not skipped: skipping leaves the record live for ever, answered by nothing and
    // logged on every poll
    expect(h.settled[0]).toMatchObject({ state: "refused", attempts: 1 });
    expect(h.settled[0].error).toMatch(/another project/);
  });

  /**
   * Dropping the outbox took away a ceiling as well as a hazard: an accepted decision that keeps
   * failing is retried WHOLE every poll — collectDiff, a push and a `gh pr create` — and the
   * server's state never changes, so nothing ends it.
   */
  /**
   * Counted on this machine's own disk rather than read off the record. The record's `attempts`
   * only advances when a settlement LANDS, so a board that will not take the report leaves it
   * where it was while every pass goes on spending a push and a `gh pr create` — the runaway, and
   * the one case that counter could not see.
   */
  it("stops after five tries rather than spending a settlement every poll for ever", async () => {
    const h = harness();
    h.markers.write(
      marker({ commit: "a".repeat(40), attempts: 5, decidedFor: "2026-09-01T12:00:00.000Z" })
    );

    await settleDecisions(h.deps, [decision()], LATER);

    expect(h.push).not.toHaveBeenCalled();
    expect(h.collectDiff).not.toHaveBeenCalled();
    expect(h.settled[0]).toMatchObject({ state: "failed" });
    expect(h.settled[0].error).toMatch(/tried 5 times/);
  });

  // A pause, not a verdict: accepting again resets the count, and the count is what this reads
  it("has another go once somebody has accepted it again", async () => {
    const h = harness();

    await settleDecisions(h.deps, [decision({ attempts: 0 })], LATER);

    expect(h.push).toHaveBeenCalled();
  });

  // `failed` is unreachable from `declined`, so the ceiling has to settle from the state it is in
  it("discards rather than failing when the exhausted row was a decline", async () => {
    const h = harness();
    h.markers.write(
      marker({ commit: "a".repeat(40), attempts: 5, decidedFor: "2026-09-01T12:00:00.000Z" })
    );

    await settleDecisions(h.deps, [decision({ state: "declined" })], LATER);

    expect(h.settled[0]).toMatchObject({ state: "discarded" });
  });

  // `refused` is reachable only from `accepted`, so reporting it for a declined row is a 409 on
  // every pass — the same never-ending loop, with a write attached
  it("discards a declined row whose marker belongs to another project", async () => {
    const h = harness();

    await settleDecisions(
      h.deps,
      [decision({ state: "declined", projectId: "another-project" })],
      LATER
    );

    expect(h.settled[0]).toEqual({ taskId: "t1", state: "discarded" });
    expect(h.destroyWorktree).not.toHaveBeenCalled();
    // `discarded` has no error field, so the reason lives only in the log — and the reason is the
    // PAIR. Asserting only the value this test supplied leaves the marker's side free to vanish.
    expect(h.deps.log).toHaveBeenCalledWith(
      "CP-158: the decision names project another-project, the worktree here belongs to p1"
    );
  });

  // The fourth site, and the one D6 left out when it pinned the other three
  it("counts the attempt on a project mismatch too", async () => {
    const h = harness();
    await settleDecisions(
      h.deps,
      [decision({ projectId: "another-project", attempts: 4 })],
      LATER
    );

    expect(h.settled[0]).toMatchObject({ attempts: 5 });
  });

  /**
   * Nothing is acted on, and nothing is reported: without a binding there is no worktree to push
   * from and no remote to push to. The marker stays because `sweepMarkers` only reaches a decision
   * that has LEFT the live list — this one has not.
   */
  it("does nothing for a project this machine no longer serves", async () => {
    const h = harness();
    await settleDecisions(
      { ...h.deps, contextFor: async () => null },
      [decision()],
      LATER
    );

    expect(h.push).not.toHaveBeenCalled();
    expect(h.settled).toEqual([]);
    expect(h.markers.read("CP-158")).not.toBeNull();
  });

  /**
   * Kept, but not for ever: the decision is settled, nothing will ever answer it, and
   * `heldTaskKeys` would otherwise exempt that directory from every future pass — including a
   * sibling project's that shares the root.
   */
  it("lets an unbound project's hold go once the assignment plainly is not coming back", async () => {
    const h = harness();
    const log = vi.fn();
    h.markers.write(marker({ createdAt: new Date(LATER - 8 * 24 * 60 * 60_000).toISOString() }));

    await settleDecisions({ ...h.deps, contextFor: async () => null, log }, [], LATER);

    expect(h.markers.read("CP-158")).toBeNull();
    // And says where the directory it stopped holding is, because that is now a person's to remove
    expect(log).toHaveBeenCalledWith(expect.stringContaining("/wt/CP-158"));
  });

  it("keeps holding one that is merely a few days old", async () => {
    const h = harness();
    h.markers.write(marker({ createdAt: new Date(LATER - 2 * 24 * 60 * 60_000).toISOString() }));

    await settleDecisions({ ...h.deps, contextFor: async () => null }, [], LATER);

    expect(h.markers.read("CP-158")).not.toBeNull();
  });
});

describe("the branch a run puts its work on", () => {
  // Recomputed rather than stored on the record and sent back: a server-supplied string reaching
  // `git push` is a force-push to the default branch waiting to happen
  it("is derived from the task key, lower case", () => {
    expect(branchFor("CP-158")).toBe("cp-158/worker");
  });
});

/**
 * Five tries against a thirty-second refresh floor is a two-and-a-half-minute budget, which an
 * ordinary redeploy eats whole — and the record would then say a machine gave up when what
 * happened is that the board restarted.
 */
describe("how the retries are spaced", () => {
  function harnessWithMarker(over: Partial<DecisionMarker> = {}) {
    const fs = memoryFs();
    const markers = createMarkerStore("/state", fs);
    markers.write(marker({ commit: "a".repeat(40), decidedFor: DECIDED_AT, ...over }));
    const push = vi.fn().mockResolvedValue(undefined);
    const settled: DecisionSettlement[] = [];
    return {
      markers,
      push,
      settled,
      deps: {
        markers,
        contextFor: async () => ({
          worktreeRoot: "/wt",
          destroyWorktree: vi.fn().mockResolvedValue(undefined),
          delivery: { push, openPr: vi.fn().mockResolvedValue("https://x/pull/1"), continuing: vi.fn(), noteBaseMoved: vi.fn() },
          runner: {
            run: vi.fn().mockResolvedValue({
              code: 0,
              stdout: `${"a".repeat(40)}\n`,
              stderr: "",
              timedOut: false,
            }),
          } as never,
          gitPath,
          collectDiff: vi.fn().mockResolvedValue(diff()),
        }),
        settle: async (settlement: DecisionSettlement) => {
          settled.push(settlement);
          return false;
        },
        note: vi.fn(),
        log: vi.fn(),
      },
    };
  }

  const NOW = Date.parse("2026-09-01T12:00:00.000Z");
  const DECIDED_AT = "2026-09-01T11:00:00.000Z";

  function row(): ServerDecision {
    return {
      taskId: "t1",
      projectId: "p1",
      taskKey: "CP-158",
      title: "Add a thing",
      commit: "a".repeat(40),
      patchSha256: sha256(diff().patch),
      state: "accepted",
      attempts: 0,
      decidedAt: DECIDED_AT,
    };
  }

  it("does not try again in the same minute", async () => {
    const h = harnessWithMarker({ attempts: 1, lastAttemptAt: new Date(NOW - 30_000).toISOString() });

    await settleDecisions(h.deps, [row()], NOW, () => NOW);

    expect(h.push).not.toHaveBeenCalled();
  });

  it("tries again once the wait has passed", async () => {
    const h = harnessWithMarker({ attempts: 1, lastAttemptAt: new Date(NOW - 61_000).toISOString() });

    await settleDecisions(h.deps, [row()], NOW, () => NOW);

    expect(h.push).toHaveBeenCalled();
  });

  // Doubling, so five attempts span a quarter of an hour rather than two minutes
  it("waits longer after each failure", async () => {
    const h = harnessWithMarker({ attempts: 4, lastAttemptAt: new Date(NOW - 7 * 60_000).toISOString() });

    await settleDecisions(h.deps, [row()], NOW, () => NOW);

    expect(h.push).not.toHaveBeenCalled();
  });

  /**
   * Counted before the spending, so a pass that never gets as far as reporting anything still
   * counts — which is the whole point, since `settle` returning false is what the ceiling exists
   * to bound. This harness's `settle` always returns false.
   */
  it("counts the attempt before it spends anything, and stamps this machine's clock", async () => {
    const h = harnessWithMarker();

    await settleDecisions(h.deps, [row()], NOW, () => NOW);

    expect(h.push).toHaveBeenCalled();
    expect(h.settled[0]).toMatchObject({ state: "delivered" });
    // The settle did NOT land, and the attempt is recorded anyway
    expect(h.markers.read("CP-158")).toMatchObject({
      attempts: 1,
      lastAttemptAt: new Date(NOW).toISOString(),
    });
  });

  // The same clock the wait is measured on, or the backoff compares a stamp against a stranger
  it("stamps the decline path from the same clock", async () => {
    const h = harnessWithMarker();

    await settleDecisions(h.deps, [{ ...row(), state: "declined" }], NOW, () => NOW);

    expect(h.markers.read("CP-158")).toMatchObject({
      attempts: 1,
      lastAttemptAt: new Date(NOW).toISOString(),
    });
  });
});

/**
 * What tells a fresh acceptance from a retry of the last one.
 *
 * The obvious signal — a record arriving with `attempts: 0` — is wrong in precisely the case the
 * count exists for: when the board will not take a settlement nothing is written server-side, so
 * the record reads 0 on every pass while this machine's own count climbs. `recordVerdict` stamps
 * `decidedAt` afresh on every verdict, and nothing else moves it.
 */
describe("telling one verdict from a retry of it", () => {
  const NOW = Date.parse("2026-09-01T12:00:00.000Z");

  function store() {
    return createMarkerStore("/state", memoryFs());
  }

  // A bound project, because `contextFor` is consulted before the marker is read — an unbound one
  // never reaches the counting at all
  function deps(markers: ReturnType<typeof store>) {
    return {
      markers,
      contextFor: async () => ({
        worktreeRoot: "/wt",
        destroyWorktree: vi.fn().mockResolvedValue(undefined),
        delivery: { push: vi.fn().mockResolvedValue(undefined), openPr: vi.fn().mockResolvedValue("https://x/pull/1"), continuing: vi.fn(), noteBaseMoved: vi.fn() },
        runner: {
          run: vi.fn().mockResolvedValue({
            code: 0,
            stdout: `${"a".repeat(40)}\n`,
            stderr: "",
            timedOut: false,
          }),
        } as never,
        gitPath,
        collectDiff: vi.fn().mockResolvedValue(diff()),
      }),
      settle: async () => false,
      note: vi.fn(),
      log: vi.fn(),
    };
  }

  function row(over: Partial<ServerDecision> = {}): ServerDecision {
    return {
      taskId: "t1",
      projectId: "p1",
      taskKey: "CP-158",
      title: "t",
      commit: "a".repeat(40),
      patchSha256: "b".repeat(64),
      state: "accepted",
      attempts: 0,
      decidedAt: "2026-09-01T11:00:00.000Z",
      ...over,
    };
  }

  it("starts a new verdict from nothing, however much the last one spent", async () => {
    const markers = store();
    markers.write(marker({ attempts: 5, decidedFor: "2026-09-01T09:00:00.000Z" }));

    await settleDecisions(deps(markers), [row()], NOW, () => NOW);

    // Reset to nothing, then this pass's own single attempt counted on top
    expect(markers.read("CP-158")?.attempts).toBe(1);
  });

  /**
   * The case the count exists for, and the one the obvious signal gets wrong: the board is taking
   * nothing, so the record still says `attempts: 0` on the fifth pass as on the first.
   */
  /**
   * A server that says when it was answered, against a marker written before it did — skew, and
   * the count belongs to a verdict this machine can no longer identify. Reset.
   */
  it("resets when the marker cannot say which verdict its count belongs to", async () => {
    const markers = store();
    markers.write(marker({ attempts: 5, decidedFor: undefined }));

    await settleDecisions(deps(markers), [row({ decidedAt: "2026-09-01T11:00:00.000Z" })], NOW, () => NOW);

    expect(markers.read("CP-158")?.attempts).toBe(1);
  });

  /**
   * And the mirror: a server that does not send the field at all. "" is "it did not say", not "it
   * was answered at no time" — treating it as a value makes every row differ from a marker that
   * also has nothing, so the count is wiped on every pass and the ceiling never fires. Which is
   * the same blindness the ceiling had before it moved off the record.
   */
  it("keeps counting against a server that never says when it was answered", async () => {
    const markers = store();
    markers.write(marker({ attempts: 3, decidedFor: undefined }));

    await settleDecisions(deps(markers), [row({ decidedAt: "" })], NOW, () => NOW);

    expect(markers.read("CP-158")?.attempts).toBe(4);
  });

  it("keeps counting a retry of the same verdict, even while the record still reads zero", async () => {
    const markers = store();
    markers.write(marker({ attempts: 3, decidedFor: "2026-09-01T11:00:00.000Z" }));

    await settleDecisions(deps(markers), [row({ attempts: 0 })], NOW, () => NOW);

    // Carried on from three rather than restarted, so the fourth pass is the fourth
    expect(markers.read("CP-158")?.attempts).toBe(4);
  });
});
