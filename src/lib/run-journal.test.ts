import { describe, expect, it } from "vitest";
import { sentEntry } from "./run-journal";

const entry = (over: Record<string, unknown>) => sentEntry({ seq: 1, age: 0, ...over })?.entry ?? null;
const REPOSITORY = "a".repeat(24);

describe("an entry as a worker sent it", () => {
  it("is taken with what its kind may hold", () => {
    expect(entry({ kind: "file", state: "read", path: "src/a.ts" })).toEqual({ kind: "file", state: "read", path: "src/a.ts" });
    expect(entry({ kind: "file", state: "written", outside: true })).toEqual({ kind: "file", state: "written", outside: true });
    expect(entry({ kind: "command", command: "npm" })).toEqual({ kind: "command", name: "npm" });
    expect(entry({ kind: "command" })).toEqual({ kind: "command" });
    expect(entry({ kind: "step", key: "implement", state: "done", repair: true })).toEqual({ kind: "step", state: "done", repair: true });
    expect(entry({ kind: "check", key: "test-run", state: "unfinished" })).toEqual({ kind: "check", state: "unfinished" });
    expect(entry({ kind: "limit" })).toEqual({ kind: "limit" });
  });

  it("is stripped of every other word, a name for a step or a repository included", () => {
    const said = { name: "SAID", text: "SAID", args: "SAID", detail: "SAID", at: "SAID", repository: "SAID", organisation: "SAID" };

    for (const sent of [
      { kind: "file", state: "read", path: "a.ts", command: "SAID" },
      { kind: "command", command: "npm", path: "SAID", state: "SAID" },
      { kind: "step", key: "implement", state: "done", path: "SAID" },
      { kind: "limit", path: "SAID" },
    ]) expect(JSON.stringify(sentEntry({ seq: 1, age: 0, ...said, ...sent }))).not.toContain("SAID");
  });

  it("is refused where a path or a program is anything else", () => {
    for (const path of ["/Users/ann/app/a.ts", "~/a.ts", "C:\\a.ts", "../a.ts", "a/../../b", "a\nb", "a\u202eb", "x".repeat(201), "", 7, null]) {
      expect(entry({ kind: "file", state: "read", path }), String(path)).toBeNull();
    }
    for (const command of ["npm test", "/bin/sh", "TOKEN=x", "$X", "", 7, null, "AKIA1234567890ABCDEF"]) {
      expect(entry({ kind: "command", command }), String(command)).toBeNull();
    }
  });

  it("is refused for a kind, a state, a key or a number that is none", () => {
    for (const over of [
      { kind: "thought", text: "x" },
      { kind: "file", state: "done", path: "a" },
      { kind: "step", key: "implement", state: "passed" },
      { kind: "check", key: "build", state: "done" },
      { kind: "step", state: "done" },
      { kind: "step", key: "SAID something", state: "done" },
      { kind: "limit", seq: 0 },
      { kind: "limit", seq: 1.5 },
      { kind: "limit", age: -1 },
      { kind: "limit", age: "x" },
    ]) expect(entry(over), JSON.stringify(over)).toBeNull();
    for (const value of [null, "x", 7, []]) expect(sentEntry(value)).toBeNull();
  });

  it("keeps a repository only by its id", () => {
    const sent = (repositoryId: unknown) => sentEntry({ seq: 1, age: 0, kind: "file", state: "read", path: "a", repositoryId })?.repositoryId;

    expect(sent(REPOSITORY)).toBe(REPOSITORY);
    expect(sent("https://user:pass@host/x")).toBeUndefined();
  });
});
