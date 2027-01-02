import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codexAgent } from "./agents/codex.js";
import { ApiError } from "./api.js";
import { createJournals, createRunJournal, JournalBatch, JournalEntry, JournalTree, NO_JOURNAL, placeOf, PostJournal, programOf } from "./journal.js";
import { isJournalCommand, isJournalPath, JOURNAL_BATCH, MAX_JOURNAL_ENTRIES, MAX_JOURNAL_PATH } from "./journal-shapes.js";
import { parseStream, StreamEvent } from "./stream.js";
import type { StepOutcome } from "./steps.js";
import type { GateResult } from "./types.js";

const made: string[] = [];
function tree(...files: string[]): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "cp-journal-"));
  made.push(root);
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), "SECRET CONTENT");
  }
  return root;
}
afterAll(() => made.forEach((root) => rmSync(root, { recursive: true, force: true })));

let nextId = 0;
const call = (name: string, input: unknown, result: Record<string, unknown> | null = {}): StreamEvent[] => {
  const id = `toolu_${(nextId += 1)}`;
  return [
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "SAID" }, { type: "tool_use", id, name, input }] } },
    ...(result ? [{ type: "user" as const, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "SECRET CONTENT", ...result }] } }] : []),
  ];
};

const ok: StepOutcome = { kind: "ok" };

function journalOf(signal?: AbortSignal) {
  const entries: JournalEntry[] = [];
  return { entries, journal: createRunJournal({ add: (entry) => entries.push(entry), end() {} }, signal) };
}

async function during(trees: JournalTree[], events: StreamEvent[]): Promise<JournalEntry[]> {
  const { entries, journal } = journalOf();
  await journal.step("implement", trees, async () => (events.forEach(journal.event), ok));
  return entries.slice(1, -1);
}

describe("what becomes an entry", () => {
  it("names a file by where it is in its repository, once it was read or written", async () => {
    const root = tree("src/a.ts", "src/b.ts", "book.ipynb");

    expect(
      await during([{ path: root }], [
        ...call("Read", { file_path: join(root, "src/a.ts"), offset: 10 }),
        ...call("Edit", { file_path: join(root, "src/a.ts"), old_string: "SECRET CONTENT", new_string: "x" }),
        ...call("Write", { file_path: "src/b.ts", content: "SECRET CONTENT" }),
        ...call("NotebookEdit", { notebook_path: join(root, "book.ipynb"), new_source: "SECRET CONTENT" }),
      ])
    ).toEqual([
      { kind: "file", state: "read", path: "src/a.ts" },
      { kind: "file", state: "written", path: "src/a.ts" },
      { kind: "file", state: "written", path: "src/b.ts" },
      { kind: "file", state: "written", path: "book.ipynb" },
    ]);
  });

  it("says nothing of a call that failed, is still waiting, or named something that is no file", async () => {
    const root = tree("a.ts");

    expect(
      await during([{ path: root }], [
        ...call("Read", { file_path: join(root, "a.ts") }, { is_error: true }),
        ...call("Read", { file_path: join(root, "a.ts") }, null),
        ...call("Write", { file_path: "the password is swordfish", content: "x" }),
        ...call("Read", { file_path: 7 }),
        ...call("Read", null),
      ])
    ).toEqual([]);
  });

  it("says only that a file outside the repository was read, never which", async () => {
    const root = tree("a.ts");
    const outside = join(homedir(), ".ssh", "id_ed25519");

    const entries = await during([{ path: root }], [...call("Read", { file_path: outside }), ...call("Read", { file_path: `${root}/../elsewhere/x` })]);

    expect(entries).toEqual([{ kind: "file", state: "read", outside: true }]);
    expect(placeOf(`${root}-beside/a.ts`, [{ path: root }])).toEqual({ outside: true });
  });

  it("finds the worktree by either of its two names, where a folder above it is a link", async () => {
    const root = tree("a.ts");
    const link = `${root}-link`;
    symlinkSync(root, link);
    made.push(link);

    expect(placeOf(join(root, "a.ts"), [{ path: link }])).toEqual({ path: "a.ts" });
    expect(placeOf(join(link, "a.ts"), [{ path: link }])).toEqual({ path: "a.ts" });
  });

  it("names the repository a file is in, where the run has several", async () => {
    const [web, api] = [tree("a.ts"), tree("a.ts")];
    const trees = [{ path: web, repositoryId: "r1" }, { path: api, repositoryId: "r2" }];

    expect(await during(trees, [...call("Read", { file_path: join(web, "a.ts") }), ...call("Read", { file_path: join(api, "a.ts") })])).toEqual([
      { kind: "file", state: "read", path: "a.ts", repositoryId: "r1" },
      { kind: "file", state: "read", path: "a.ts", repositoryId: "r2" },
    ]);
  });

  it("cleans and cuts an odd name, and takes a secret out of it", () => {
    const token = `ghp_${"a1B2".repeat(10)}`;
    const long = `${"deep/".repeat(50)}end.ts`;
    const names = { odd: "we\u202eird\u0007\n na\u200bme.ts", secret: `dir/${token}.txt`, assigned: "dir/API_KEY=hunter2", long };
    const root = tree(...Object.values(names));
    const shown = (name: string) => placeOf(join(root, name), [{ path: root }])?.path;

    expect(shown(names.odd)).toBe("weird name.ts");
    expect(shown(names.secret)).toBe("dir/[redacted].txt");
    expect(shown(names.assigned)).toBe("dir/API_KEY=[redacted]");
    expect(shown(names.long)).toHaveLength(MAX_JOURNAL_PATH);
    expect(shown(names.long)).toMatch(/^….*deep\/end\.ts$/);
  });

  it("says once that a file was read, however many pieces it was read in", async () => {
    const root = tree("a.ts", "b.ts");
    const read = (name: string) => call("Read", { file_path: join(root, name) });

    expect(await during([{ path: root }], [...read("a.ts"), ...read("a.ts"), ...read("b.ts"), ...read("a.ts")])).toHaveLength(3);
  });

  it("keeps no search, no other tool and nothing the model says", async () => {
    const root = tree("a.ts");

    expect(
      await during([{ path: root }], [
        ...call("Grep", { pattern: "SECRET", path: root }),
        ...call("Glob", { pattern: "SECRET" }),
        ...call("WebFetch", { url: "https://x.test/SECRET" }),
        { type: "assistant", message: { content: "SAID" } },
        { type: "assistant", message: { content: [null, "x", { type: "text", text: "SAID" }] } },
        { type: "result" },
      ])
    ).toEqual([]);
  });

  it("names a command by its program", async () => {
    expect(await during([{ path: tree() }], [...call("Bash", { command: "npm test -- --token=SECRET" }, null), ...call("Bash", { command: "$(cat ~/.token)" }, null), ...call("Bash", {}, null)])).toEqual([
      { kind: "command", command: "npm" },
      { kind: "command" },
    ]);
  });

  it("takes from Codex the commands it runs and the files of a patch it applied", async () => {
    const root = tree("src/a.ts", "src/refused.ts");
    const codex = codexAgent("/x/codex", { sourceHome: "/x" } as never);
    const events = codex.parseEvents(
      [
        { type: "item.started", item: { id: "i1", type: "command_execution", command: "/bin/zsh -lc 'TOKEN=SECRET rg needle'", status: "in_progress" } },
        { type: "item.completed", item: { id: "i1", type: "command_execution", command: "/bin/zsh -lc 'rg needle'", aggregated_output: "SECRET" } },
        { type: "item.completed", item: { id: "i2", type: "file_change", status: "completed", changes: [{ path: join(root, "src/a.ts"), kind: "update" }, { path: join(root, "gone.ts"), kind: "delete" }, {}] } },
        { type: "item.completed", item: { id: "i3", type: "file_change", status: "failed", changes: [{ path: join(root, "src/refused.ts"), kind: "update" }] } },
        { type: "item.completed", item: { id: "i4", type: "agent_message", text: "SAID" } },
      ]
        .map((event) => `${JSON.stringify(event)}\n`)
        .join("")
    );

    expect(await during([{ path: root }], events)).toEqual([
      { kind: "command", command: "rg" },
      { kind: "file", state: "written", path: "src/a.ts" },
    ]);
  });

  it("reads a recorded run without a word of its contents", async () => {
    const recorded = parseStream(readFileSync(join(import.meta.dirname, "__fixtures__", "stream-success.ndjson"), "utf8"));
    const entries = await during([{ path: tree() }], recorded);

    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) expect(Object.keys(entry).every((key) => ["kind", "state", "outside", "command"].includes(key))).toBe(true);
  });

  it("stops listing files and commands at the limit, says so once, and still tells the steps and checks", async () => {
    const { entries, journal } = journalOf();
    const commands = (n: number) => async () => {
      for (let i = 0; i < n; i += 1) call("Bash", { command: "ls" }, null).forEach(journal.event);
      return ok;
    };
    await journal.step("implement", [], commands(MAX_JOURNAL_ENTRIES - 202));
    await journal.step("implement", [], commands(MAX_JOURNAL_ENTRIES));
    await journal.check("build", async () => ({ ok: true, reason: "" }));

    expect(entries.filter((entry) => entry.kind === "limit")).toHaveLength(1);
    expect(entries.slice(-4)).toEqual([
      { kind: "limit" },
      { kind: "step", key: "implement", state: "done" },
      { kind: "check", key: "build", state: "started" },
      { kind: "check", key: "build", state: "passed" },
    ]);
    for (let i = 0; i < MAX_JOURNAL_ENTRIES; i += 1) await journal.check("build", async () => ({ ok: true, reason: "" }));
    expect(entries).toHaveLength(MAX_JOURNAL_ENTRIES);
  });
});

describe("the program of a command line", () => {
  it.each([
    ["npm test", "npm"],
    ["  /usr/local/bin/git status", "git"],
    ["./gradlew build", "gradlew"],
    ["TOKEN=abc npm run x", "npm"],
    [`TOKEN="a b" OTHER='c d' python3.12 -c x`, "python3.12"],
    [`A="it's" make`, "make"],
    ["npm;rm -rf x", "npm"],
    ['"git" log', "git"],
    ["A=1 \t\n B=2 npm", "npm"],
    ["TOKEN=a\u00a0secret npm", "npm"],
  ])("%s is %s", (command, program) => {
    expect(programOf(command)).toBe(program);
  });

  it.each([
    "",
    "TOKEN=abc",
    "TOKEN=$(cat secret) npm",
    'TOKEN="$(cat secret)" npm',
    'TOKEN="a\\"b" npm',
    'TOKEN="never closed npm',
    "TOKEN=(a b) npm",
    "TOKEN= secret npm",
    'TOKEN="" secret npm',
    "TOKEN='' secret npm",
    "TOKEN=a\fsecret",
    "TOKEN=a\vsecret",
    "TOKEN=a\rsecret",
    "TOKEN=a\u00a0secret",
    "\u00a0secret npm",
    "TOKEN=a\\ secret npm",
    "$SECRET",
    "`cat secret`",
    "https://user:pass@host/secret",
    "user@host",
    "AKIAABCDEFGHIJKLMNOP",
    "0123456789abcdef0123",
    "a".repeat(31),
    "zażółć",
  ])("%s is not named", (command) => {
    expect(programOf(command)).toBeUndefined();
  });
});

describe("steps and checks", () => {
  const stepEnd = async (run: () => Promise<StepOutcome>, signal?: AbortSignal) => {
    const { entries, journal } = journalOf(signal);
    await journal.step("implement", [], run).catch(() => {});
    return (entries[1] as { state: string }).state;
  };
  const checkEnd = async (run: () => Promise<GateResult>, signal?: AbortSignal) => {
    const { entries, journal } = journalOf(signal);
    await journal.check("build", run).catch(() => {});
    return (entries[1] as { state: string }).state;
  };
  const aborted = AbortSignal.abort();
  const throws = async () => {
    throw new Error("x");
  };

  it("says how a step ended", async () => {
    expect(await stepEnd(async () => ok)).toBe("done");
    expect(await stepEnd(async () => ({ kind: "asked", question: {} as never }))).toBe("asked");
    expect(await stepEnd(async () => ({ kind: "blocked", reason: "SAID" }))).toBe("unfinished");
    expect(await stepEnd(async () => ({ kind: "blocked", reason: "SAID", notCaused: true }))).toBe("unfinished");
    expect(await stepEnd(async () => ({ kind: "timeout" }))).toBe("timed-out");
    expect(await stepEnd(async () => ({ kind: "error", message: "SAID" }))).toBe("failed");
    expect(await stepEnd(throws)).toBe("failed");
    expect(await stepEnd(async () => ({ kind: "error", message: "SAID" }), aborted)).toBe("stopped");
    expect(await stepEnd(throws, aborted)).toBe("stopped");
    expect(await stepEnd(async () => ok, aborted)).toBe("done");
  });

  it("tells a step and a check alike where neither could finish", async () => {
    expect(await stepEnd(async () => ({ kind: "usage_limit" }))).toBe("unfinished");
    expect(await checkEnd(async () => ({ ok: false, reason: "the review could not be completed: usage limit reached" }))).toBe("unfinished");
    expect(await stepEnd(async () => ({ kind: "machine_fault", message: "SAID" }))).toBe("unfinished");
    expect(await checkEnd(async () => ({ ok: false, reason: "", machineFault: true }))).toBe("unfinished");
    expect(await stepEnd(async () => ({ kind: "tampered", finding: "SAID", message: "SAID" }))).toBe("unfinished");
    expect(await checkEnd(async () => ({ ok: false, reason: "", tampered: "SAID" }))).toBe("unfinished");
  });

  it("says how a check ended, and not that the change failed it where it judged nothing", async () => {
    expect(await checkEnd(async () => ({ ok: true, reason: "" }))).toBe("passed");
    expect(await checkEnd(async () => ({ ok: false, reason: "SAID" }))).toBe("failed");
    expect(await checkEnd(async () => ({ ok: false, reason: "", outOfTime: true }))).toBe("unfinished");
    expect(await checkEnd(throws)).toBe("unfinished");
    expect(await checkEnd(async () => ({ ok: false, reason: "" }), aborted)).toBe("stopped");
  });

  it("marks a repair, names the repository of a check, and hands back what it ran", async () => {
    const { entries, journal } = journalOf();
    const verdict = { ok: true, reason: "" };

    expect(await journal.step("implement", [], async () => ok, true)).toBe(ok);
    expect(await journal.check("build", async () => verdict, "r1")).toBe(verdict);
    expect(entries[1]).toEqual({ kind: "step", key: "implement", state: "done", repair: true });
    expect(entries[3]).toEqual({ kind: "check", key: "build", state: "passed", repositoryId: "r1" });
  });

  it("lets a run go on when the journal breaks", async () => {
    const broken = createRunJournal({ add: () => { throw new Error("full disk"); }, end: () => { throw new Error("x"); } });

    expect(await broken.step("implement", [], async () => (call("Bash", { command: "ls" }).forEach(broken.event), ok))).toBe(ok);
    expect(await broken.check("build", async () => ({ ok: true, reason: "" }))).toEqual({ ok: true, reason: "" });
    expect(() => broken.end()).not.toThrow();
    await expect(broken.step("implement", [], throws)).rejects.toThrow("x");
    expect(await NO_JOURNAL.step("implement", [], async () => ok)).toBe(ok);
  });
});

describe("sending", () => {
  const RUN = { taskId: "t1", runId: "run-1" };
  const sent: JournalBatch[] = [];
  let post: ReturnType<typeof vi.fn<PostJournal>>;
  const seqs = () => sent.map((batch) => batch.entries.map((entry) => entry.seq));
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
    sent.length = 0;
    post = vi.fn<PostJournal>(async (batch) => (sent.push(batch), { full: false }));
  });
  afterEach(() => vi.useRealTimers());

  const start = (run = RUN) => createJournals(post).begin(run);
  const command = (journal: { event(event: StreamEvent): void }, times = 1) => {
    for (let i = 0; i < times; i += 1) call("Bash", { command: "ls" }, null).forEach((event) => journal.event(event));
  };

  it("sends the first entry at once and what follows together, within a few seconds", async () => {
    const journal = start({ ...RUN, title: "SECRET" } as never);
    command(journal);
    await pass(0);
    expect(sent).toEqual([{ ...RUN, entries: [{ kind: "command", command: "ls", seq: 1, age: 0 }] }]);

    command(journal, 2);
    await pass(1_000);
    command(journal);
    await pass(2_000);
    expect(seqs()).toEqual([[1], [2, 3, 4]]);
    expect(sent[1].entries.map((entry) => entry.age)).toEqual([3_000, 3_000, 2_000]);
  });

  it("keeps what a lost connection held back, and sends it in order when it is back", async () => {
    const journal = start();
    command(journal);
    await pass(0);
    post.mockRejectedValue(new TypeError("fetch failed"));
    for (let i = 0; i < 120; i += 1) {
      command(journal);
      await pass(1_000);
    }
    expect(post.mock.calls.length).toBeLessThan(12);
    expect(seqs()).toEqual([[1]]);

    post.mockImplementation(async (batch) => (sent.push(batch), { full: false }));
    await pass(70_000);
    expect(seqs().flat()).toEqual(Array.from({ length: 121 }, (_, i) => i + 1));
    expect(Math.max(...sent.map((batch) => batch.entries.length))).toBe(JOURNAL_BATCH);
  });

  it("sends one batch at a time, and gives one up after a while so the next can go", async () => {
    const signals: AbortSignal[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("timeout")), ms);
      return controller.signal;
    });
    post.mockImplementationOnce((_batch, signal) => new Promise((_resolve, reject) => (signals.push(signal), signal.addEventListener("abort", () => reject(signal.reason)))));
    const journal = start();
    command(journal);
    await pass(0);
    command(journal);
    await pass(10_000);
    expect(post).toHaveBeenCalledTimes(1);

    await pass(10_000);
    expect(signals[0].aborted).toBe(true);
    expect(seqs()).toEqual([[1, 2]]);
  });

  it.each([404, 403, 400])("is off for the run once the board answers %i, as one from before this does", async (status) => {
    post.mockRejectedValue(new ApiError("x", status, ""));
    const journals = createJournals(post);
    const journal = journals.begin(RUN);
    command(journal);
    await pass(0);
    command(journal, 5);
    await pass(600_000);
    expect(post).toHaveBeenCalledTimes(1);

    command(journals.begin({ ...RUN, runId: "run-2" }));
    await pass(0);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it.each([409, 429, 503])("asks again after a %i", async (status) => {
    post.mockRejectedValueOnce(new ApiError("x", status, ""));
    command(start());
    await pass(4_000);
    expect(seqs()).toEqual([[1]]);
  });

  it("stops when the board takes no more", async () => {
    post.mockResolvedValue({ full: true });
    const journal = start();
    command(journal);
    await pass(0);
    command(journal);
    await pass(60_000);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("sends the rest at once when the run ends, without the run waiting for it", async () => {
    const journal = start();
    command(journal);
    await pass(0);
    command(journal, JOURNAL_BATCH + 1);
    expect(journal.end()).toBeUndefined();
    await pass(10);
    expect(seqs().flat()).toHaveLength(JOURNAL_BATCH + 2);
    await pass(600_000);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it("gives up on a run ten minutes after it ended, and keeps no more than the last three", async () => {
    post.mockRejectedValue(new TypeError("fetch failed"));
    const journals = createJournals(post);
    for (const n of [1, 2, 3, 4]) {
      const journal = journals.begin({ taskId: "t", runId: `run-${n}` });
      command(journal);
      journal.end();
      await pass(5_000);
    }
    post.mockClear();
    await pass(120_000);
    expect(new Set(post.mock.calls.map(([batch]) => batch.runId))).toEqual(new Set(["run-2", "run-3", "run-4"]));
    await pass(11 * 60_000);
    post.mockClear();
    await pass(60 * 60_000);
    expect(post).not.toHaveBeenCalled();
  });
});

describe("the shapes of a path and a program", () => {
  it("are written identically on the worker and on the server", () => {
    const app = join(import.meta.dirname, "..", "..", "src", "lib", "run-journal-shapes.ts");
    expect(readFileSync(join(import.meta.dirname, "journal-shapes.ts"), "utf8")).toBe(readFileSync(app, "utf8"));
  });

  it("refuse whatever says where a repository is", () => {
    for (const path of ["/etc/x", "~/x", "\\\\host\\x", "C:\\x", "c:/x", "file:///x", "../x", "a/../b", "a//b", "", " ", "a\nb", "a\u202eb", "a".repeat(201), 7]) {
      expect(isJournalPath(path), String(path)).toBe(false);
    }
    for (const path of ["a.ts", "src/[id]/route.ts", ".env", "..hidden", "zażółć/👩‍💻.md", "a b.ts", "C:x"]) expect(isJournalPath(path), path).toBe(true);
    expect(isJournalCommand("rm -rf")).toBe(false);
  });
});
