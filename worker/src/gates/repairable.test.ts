import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isStartProbe } from "../__fixtures__/agent-spawn.js";
import { claimedTask } from "../__fixtures__/task.js";
import { CLAUDE_PATH, installedToolPath, NPM_PATH } from "../__fixtures__/tool-paths.js";
import type { CommandResult, Runner } from "../exec.js";
import { recordDir } from "../sandbox.js";
import type { DiffStats, Gate, GateContext } from "../types.js";
import { buildGate } from "./build.js";
import { diffSizeGate } from "./diff-size.js";
import { gateCommandsOf } from "./gate-commands.js";
import { protectedPathsGate } from "./protected-paths.js";
import { reviewGate } from "./review.js";
import { testPresenceGate } from "./test-presence.js";
import { testRunGate } from "./test-run.js";

const MS = 5_000;
const ok: CommandResult = { code: 0, stdout: "", stderr: "", timedOut: false };
const fails: CommandResult = { code: 1, stdout: "FAIL a", stderr: "warning: b", timedOut: false };
const runsOut: CommandResult = { code: 143, stdout: "", stderr: "", timedOut: true };
const own = gateCommandsOf({ installCommand: "sh i", buildCommand: "sh b", testCommand: "sh t" });
const answering = (...results: CommandResult[]): Runner => {
  const run = vi.fn<Runner["run"]>();
  for (const result of results) run.mockResolvedValueOnce(result);
  return { run: run.mockResolvedValue(ok) };
};

const GIT = installedToolPath("git");
/** git and the question whether the CLI starts are answered; the review itself ends as given. */
const reviewer = (result: CommandResult): Runner => ({
  run: vi.fn<Runner["run"]>(async (command, args) => (command === GIT || isStartProbe(command, args) ? ok : result)),
});

let root = "";
let context: GateContext;
const changing = (over: Partial<DiffStats>): GateContext => ({ ...context, diff: { ...context.diff, ...over } });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bp1273-gates-")));
  for (const name of ["wt", "home"]) mkdirSync(join(root, name));
  context = {
    worktreePath: join(root, "wt"),
    worktreeDir: recordDir(join(root, "wt")),
    gateHome: recordDir(join(root, "home")),
    checkoutGitDir: join(root, "wt", ".git"),
    task: claimedTask(),
    result: { status: "completed", summary: "", filesChanged: [], testsAdded: [], blockedReason: "" },
    diff: { changedLines: 10, changedFiles: ["src/a.ts"], patch: "+x", truncated: false, headSha: "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c", symlinks: [], faultyLinks: [], unchangedLinks: [], suppressedDiffs: [], gitlinks: [] },
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(process.platform !== "darwin")("what a check lets the agent repair", () => {
  it.each<[string, () => Gate, Partial<DiffStats>?]>([
    ["a build that fails after the install", () => buildGate(answering(ok, fails), NPM_PATH, MS)],
    ["a project's own build", () => buildGate(answering(ok, fails), NPM_PATH, MS, own)],
    ["failing tests", () => testRunGate(answering(fails), NPM_PATH, MS)],
    ["a project's own failing tests", () => testRunGate(answering(ok, fails), NPM_PATH, MS, own)],
    ["too many lines", () => diffSizeGate(5, 5)],
    ["too many files", () => diffSizeGate(50, 0)],
    ["a reviewer's refusal", () => reviewGate(reviewer({ ...ok, stdout: JSON.stringify({ result: JSON.stringify({ approved: false, reason: "unclear" }) }) }), GIT, CLAUDE_PATH, MS)],
    ["a missing test", () => testPresenceGate()],
    ["a test file that only lost lines", () => testPresenceGate(), { changedFiles: ["src/a.ts", "src/a.test.ts"], patch: "diff --git a/src/a.test.ts b/src/a.test.ts\n--- a/src/a.test.ts\n+++ b/src/a.test.ts\n@@ -1 +0,0 @@\n-it()\n" }],
  ])("is %s", async (_what, gate, diff = {}) => {
    expect(await gate().run(changing(diff))).toMatchObject({ ok: false, repairable: true });
  });

  it.each<[string, () => Gate, RegExp, Partial<DiffStats>?]>([
    ["a failed install", () => buildGate(answering(fails), NPM_PATH, MS), /install.*failed/],
    ["a project's own failed install", () => buildGate(answering(fails), NPM_PATH, MS, own), /install command failed/],
    ["the install the tests need", () => testRunGate(answering(fails), NPM_PATH, MS, own), /install command failed/],
    ["an install out of time", () => buildGate(answering(runsOut), NPM_PATH, MS), /install.*timed out/],
    ["a build out of time", () => buildGate(answering(ok, runsOut), NPM_PATH, MS), /build timed out/],
    ["a project's own build out of time", () => buildGate(answering(ok, runsOut), NPM_PATH, MS, own), /build command timed out/],
    ["tests out of time", () => testRunGate(answering(runsOut), NPM_PATH, MS), /suite timed out/],
    ["a project's own tests out of time", () => testRunGate(answering(ok, runsOut), NPM_PATH, MS, own), /test command timed out/],
    ["a change with nothing in it", () => testPresenceGate(), /no committed changes/, { changedFiles: [], patch: "" }],
    ["a protected file", () => protectedPathsGate(), /ci\.yml/, { changedFiles: [".github/workflows/ci.yml"] }],
    ["instructions for an agent", () => reviewGate(answering(), GIT, CLAUDE_PATH, MS), /CLAUDE\.md/, { changedFiles: ["CLAUDE.md"] }],
    ["a review that could not finish", () => reviewGate(reviewer(fails), GIT, CLAUDE_PATH, MS), /could not be completed/],
    ["a review out of time", () => reviewGate(reviewer(runsOut), GIT, CLAUDE_PATH, MS), /timed out/],
    ["a review with no verdict in it", () => reviewGate(reviewer({ ...ok, stdout: "nothing" }), GIT, CLAUDE_PATH, MS), /could not be completed|no verdict|parse/],
  ])("is never %s", async (_what, gate, reason, diff = {}) => {
    const verdict = await gate().run(changing(diff));

    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toMatch(reason);
    expect(verdict).not.toHaveProperty("repairable");
    expect(verdict.outOfTime ?? false).toBe(/timed out/.test(verdict.reason));
  });

  it("comes with each stream of what was printed", async () => {
    for (const gate of [buildGate(answering(ok, fails), NPM_PATH, MS), testRunGate(answering(fails), NPM_PATH, MS), testRunGate(answering(ok, fails), NPM_PATH, MS, own)]) {
      expect((await gate.run(context)).printed).toMatchObject({ stdout: { text: "FAIL a" }, stderr: { text: "warning: b" } });
    }
  });
});
