import { spawn } from "child_process";
import { describe, expect, it } from "vitest";
import { createDescendants, listProcesses, parseProcesses, ProcessList } from "./descendants.js";

const ROOT = 100;

// pid, parent, start time
function table(...rows: [number, number, string][]): ProcessList {
  return new Map(rows.map(([pid, parent, started]) => [pid, { parent, started }]));
}

function looks(...tables: ProcessList[]): number[][] {
  const descendants = createDescendants(ROOT, () => tables.shift()!);
  return tables.map(() => 0).map(() => descendants.look().sort((a, b) => a - b));
}

describe("createDescendants", () => {
  const self = process.pid;

  it("finds children of any depth and nobody else's", () => {
    expect(looks(table([1, 0, "a"], [self, 1, "a"], [ROOT, self, "b"], [103, 102, "c"], [102, ROOT, "c"], [200, self, "b"], [201, 200, "b"], [300, 1, "b"]))).toEqual([
      [102, 103],
    ]);
  });

  it("still knows them, and what they start, once their parent has exited", () => {
    expect(looks(table([ROOT, self, "b"], [102, ROOT, "c"]), table([102, 1, "c"], [104, 102, "d"], [105, 1, "d"]))).toEqual([[102], [102, 104]]);
  });

  it("leaves a later process that was given a known pid alone, with its children", () => {
    expect(looks(table([ROOT, self, "b"], [102, ROOT, "c"]), table([102, 1, "later"], [103, 102, "later"]))).toEqual([[102], []]);
  });

  it("finds none where ps does not answer, and knows them still at the next look", () => {
    const running = table([ROOT, self, "b"], [102, ROOT, "c"]);
    expect(looks(running, table(), table([102, 1, "c"]))).toEqual([[102], [], [102]]);
  });

  it("leaves the children of a later process that was given the command's own pid alone", () => {
    expect(looks(table([ROOT, self, "b"]), table([ROOT, 1, "later"], [103, ROOT, "later"]))).toEqual([[], []]);
  });
});

describe("the process list", () => {
  it("reads what ps prints", () => {
    expect(parseProcesses("    1     0 Sat Jan  2 10:00:00 2027\n  412     1 Sat Jan  2 10:00:07 2027    \n\n")).toEqual(
      table([1, 0, "Sat Jan  2 10:00:00 2027"], [412, 1, "Sat Jan  2 10:00:07 2027"])
    );
  });

  it("has a real child under this process, with the same start time each time it is read", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(), 60_000)"], { stdio: "ignore" });
    try {
      const first = listProcesses().get(child.pid!);
      expect(first?.parent).toBe(process.pid);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(listProcesses().get(child.pid!)).toEqual(first);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
