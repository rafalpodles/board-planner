import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * BP-349. `confine()` is only a rule if every spawn of the agent goes through it, and there is
 * nothing about `runner.run("claude", …)` that looks wrong — it is what both call sites said until
 * this ticket, and a third one added next year would read exactly as correct.
 *
 * A tripwire, not a test of behaviour: when it fails, wrap the new spawn in `confine()` and refuse
 * the step when it answers with a refusal, the way executor.ts and gates/review.ts do.
 */

const SRC = dirname(fileURLToPath(import.meta.url));

// The implementer step and the review gate. Nothing else in this package gives the CLI a prompt: preflight
// asks it who is signed in, its adapter has the login renewed, and `start.ts` asks whether it starts, all
// with fixed arguments (BP-1239, BP-1309).
const MAY_SPAWN_THE_AGENT = ["agents/start.ts", "executor.ts", "gates/review.ts"];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) return [];
    return [relative(SRC, path)];
  });
}

function filesMatching(pattern: RegExp): string[] {
  return sourceFiles(SRC)
    .filter((file) => pattern.test(readFileSync(join(SRC, file), "utf8")))
    .sort();
}

describe("every spawn of the agent is confined", () => {
  // Both call sites hand `runner.run` what `confine` gave back, so the CLI's own name survives only
  // as confine's first argument. A spawn that names it directly has not been through anything.
  it("no source file hands the CLI's name straight to the runner", () => {
    expect(filesMatching(/\.run\(\s*"(claude|codex)"/)).toEqual([]);
  });

  // The control for the assertion above, which is "nothing matches" and would stay green for ever
  // if the pattern stopped matching anything at all — a typo, or `runner.run` renamed. Everything
  // that spawns through `confine` hands the runner what it gave back, and these are all of them:
  // the two agent calls, the question whether the CLI starts, and preflight's own probe of a shell.
  it("is looking for a spawn shape this package still uses", () => {
    expect(filesMatching(/\.run\(\s*spawn\.command/)).toEqual([
      // The npm gates, since BP-608: `npm test` and `npm run build` run agent-written code, and
      // `npm ci` runs it too through any dependency that ships a lifecycle script.
      "gates/confined-npm.ts",
      "gates/review.ts",
      "agents/start.ts",
      "executor.ts",
      "preflight.ts",
    ].sort());
  });

  // The agent is named by its adapter and never spelt out at the spawn, so a call that does is one
  // that skipped the adapter (and with it the argv the contract tests below read).
  it("no spawn names a coding agent by its literal name", () => {
    expect(filesMatching(/confineTool\(\s*"(claude|codex|cursor-agent)"/)).toEqual([]);
  });

  it("only the implementer step, the review gate and the start check run the agent at all", () => {
    expect(filesMatching(/confineAgent\(\s*agent,/)).toEqual(MAY_SPAWN_THE_AGENT);
  });

  // One profile for all three, or the check would pass on a CLI that a step cannot start
  it("confines it in one place", () => {
    expect(filesMatching(/confineTool\(\s*agent\.tool/)).toEqual(["sealed-home.ts"]);
  });

  // What each of them does with a refusal is behaviour, and asserted as behaviour: executor.test.ts
  // fails the step without spawning, review.test.ts refuses the change. A third text match here
  // would go red on a rename and catch nothing those two do not.
});
