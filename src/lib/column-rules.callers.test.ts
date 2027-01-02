import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const files = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path))
  .map((path) => ({ path, text: readFileSync(join(SRC, path), "utf8") }));

const callsOf = (name: string) =>
  Object.fromEntries(
    files
      .map(({ path, text }) => [path, text.split("\n").filter((line) => new RegExp(`(?<!function )\\b${name}\\(`).test(line)).length] as const)
      .filter(([, calls]) => calls > 0)
  );

/**
 * An approval that is only stored is in `missing`, so a caller that reads `missing` holds a machine back
 * without knowing of it. What is left to get wrong is ignoring `missing`, or saying `byPerson` for
 * somebody who is not one: a new caller is added here once it does neither.
 */
describe("who judges a column's rules (BP-1290)", () => {
  it("is this list, and each reads what is missing", () => {
    expect(callsOf("judgeRules")).toEqual({ "lib/github-sync.ts": 1, "lib/import/engine.ts": 1, "lib/rule-preview.ts": 1, "lib/task-hold.ts": 1, "lib/task-service.ts": 1 });
    // A question moves its task to a review column, its answer and work sent back to an approved one, and only a done column has rules
    expect(callsOf("judgeHold")).toEqual({ "lib/task-questions.ts": 2, "lib/task-send-back.ts": 1, "lib/task-service.ts": 2 });
    expect(callsOf("meetRules")).toEqual({ "lib/task-service.ts": 2 });
    for (const path of ["lib/github-sync.ts", "lib/import/engine.ts", "lib/rule-preview.ts", "lib/task-service.ts"]) {
      expect(files.find((file) => file.path === path)!.text, path).toMatch(/\bmissing\.length (>|===) 0/);
    }
  });

  it("is told that a person asks only from what the request proved", () => {
    const said = files.flatMap(({ path, text }) => [...text.matchAll(/\bbyPerson: ([^,;)}\n]+)/g)].map(([, value]) => `${path} ${value.trim()}`));
    expect(said.filter((one) => !one.endsWith(" boolean")).sort()).toEqual([
      "app/api/projects/[projectId]/import/route.ts true",
      // The preview moves nothing, and a person's move is the one it tells of
      "lib/rule-preview.ts true",
      'lib/task-hold.ts actor.kind === "person"',
    ]);
  });

  it("is not told so by a caller that names itself a person", () => {
    const claim = /\bholdActor: *PERSON\b|\bkind: *["']person["']|\bimport [^;]*\bPERSON\b/;
    expect(files.filter(({ text }) => claim.test(text)).map(({ path }) => path)).toEqual(["lib/task-hold.ts"]);
  });
});
