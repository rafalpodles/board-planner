import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, it, expect, vi, afterAll } from "vitest";
import { ClaimRefused, createApiClient } from "./api.js";
import { Bootstrap } from "./config.js";

// Spreadable, unlike `as never`: three tests build a variant of it with their own stateDir
const config = {
  apiBaseUrl: "https://app.example.com",
  apiToken: "cp_token",
  workerId: "worker-a",
} as unknown as Bootstrap;

// A stored identity, injected in place of the real <stateDir>/worker.json so claim() (the only
// method that needs one) can authenticate without touching the filesystem
const identityStore = { read: () => JSON.stringify({ workerId: "6a7c686f70ed274cf658b1b3", credential: "cpw_secret" }) };

// Every claim now carries the agent the server resolved; a claim without one is not runnable and
// is handed straight back, so a fixture that omits it tests the refusal rather than the mapping.
const agent = {
  agentId: "a1",
  name: "Default",
  sequence: [
    { key: "implement", kind: "step", name: "Implement", prompt: "do it", capability: "edit" },
  ],
};

describe("createApiClient", () => {
  it("returns null when the claim endpoint reports an empty queue", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    const api = createApiClient(config, fetchMock as never, identityStore);
    expect(await api.claim("CP", "run-1")).toBeNull();
  });

  it("maps a claimed task onto ClaimedTask", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        _id: "t1",
        agent,
        project: "CP",
        taskNumber: 158,
        title: "Do the thing",
        description: "body",
        checklist: [{ text: "first", done: false }],
        execution: { attempts: 1, runId: "run-on-the-task" },
      }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    const task = await api.claim("CP", "run-1");

    // Every optional field of an entry is filled in, so nothing downstream has to decide what an
    // absent capability or model means
    expect(task?.agent.sequence[0]).toEqual({
      key: "implement",
      kind: "step",
      name: "Implement",
      prompt: "do it",
      capability: "edit",
      provider: "claude",
      model: "",
      fallbackModel: "",
      deterministic: false,
      gateKind: "",
      params: {},
    });
    expect(task).toEqual({
      taskId: "t1",
      agent: task?.agent,
      projectId: "CP",
      taskKey: "CP-158",
      taskNumber: 158,
      title: "Do the thing",
      description: "body",
      acceptanceCriteria: ["first"],
      attempts: 1,
      previousRejectionReason: "",
      lastQuestion: null,
      answeredBefore: [],
      sentBack: null,
      taskContext: null,
      namedFiles: null,
      plan: null,
      boardRules: [],
      runId: "run-on-the-task",
    });
  });

  describe("the plan a claim carries (BP-1276)", () => {
    const basis = "a".repeat(64);
    const claimed = async (plan: unknown, sequence = agent.sequence) => {
      const json = async () => ({ _id: "t1", agent: { ...agent, sequence }, project: "CP", taskNumber: 158, title: "t", description: "", checklist: [], plan });
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json });
      return createApiClient(config, fetchMock as never, identityStore).claim("CP", "run-1");
    };

    it("is the approved one, or the one before and why it does not count", async () => {
      const approved = { text: "1. Change a.ts", remarks: "Leave b.ts", by: "Anna" };
      for (const [sent, at] of [["2027-01-01T00:00:00Z", "2027-01-01T00:00:00.000Z"], ["soon", ""], [undefined, ""]]) {
        expect((await claimed({ basis, approved: { ...approved, username: "anna", at: sent }, previous: null }))?.plan).toEqual({ basis, approved: { ...approved, username: "anna", at }, previous: null });
      }
      for (const why of ["rejected", "outdated", "finished", "unanswered"]) {
        expect((await claimed({ basis, approved: null, previous: { ...approved, why } }))?.plan).toEqual({ basis, approved: null, previous: { ...approved, why } });
      }
    });

    it("keeps that the work was sent back where the address cannot be read, so that the run does not start from base", async () => {
      const url = "https://github.com/acme/api/pull/7";
      for (const [sent, kept] of [
        [{ pullRequest: url }, { pullRequest: url }],
        [{ pullRequest: `${url} --admin` }, { pullRequest: "" }],
        [{ pullRequest: 7 }, { pullRequest: "" }],
        [{ pullRequest: url, accepted: ["a".repeat(40), "main", 7] }, { pullRequest: url, accepted: ["a".repeat(40)] }],
        [{ pullRequest: url, accepted: "a".repeat(40) }, { pullRequest: url }],
        ["yes", { pullRequest: "" }],
        [null, null],
        [undefined, null],
      ]) {
        const json = async () => ({ _id: "t1", agent, project: "CP", taskNumber: 158, title: "t", description: "", checklist: [], sentBack: sent, lastQuestion: { outcome: "blocked", text: "x", comments: [], sentBack: sent !== undefined } });
        const claimed = await createApiClient(config, vi.fn().mockResolvedValue({ ok: true, status: 200, json }) as never, identityStore).claim("CP", "run-1");
        expect(claimed?.sentBack).toEqual(kept);
        expect(claimed?.lastQuestion?.sentBack).toBe(sent !== undefined || undefined);
      }
    });

    it("keeps that failed CI sent it back, and at which commit, or at none where that cannot be read", async () => {
      const url = "https://github.com/acme/api/pull/7";
      const head = "c".repeat(40);
      for (const [round, kept] of [
        [{ number: 1, head, failed: [{ name: "test", url: "https://ci", job: 7 }, { name: "lint", url: 1, job: "7" }, { url }, null] }, { head, failed: [{ name: "test", url: "https://ci", job: 7 }, { name: "lint", url: null, job: null }] }],
        [{ number: 1, head: "main", failed: "all" }, { head: "", failed: [] }],
        ["yes", { head: "", failed: [] }],
        [undefined, undefined],
      ]) {
        const json = async () => ({ _id: "t1", agent: { ...agent, followUp: round !== undefined }, project: "CP", taskNumber: 158, title: "t", description: "", checklist: [], sentBack: { pullRequest: url, round } });
        const claimed = await createApiClient(config, vi.fn().mockResolvedValue({ ok: true, status: 200, json }) as never, identityStore).claim("CP", "run-1");
        expect(claimed?.sentBack).toEqual({ pullRequest: url, ...(kept ? { round: kept } : {}) });
        expect(claimed?.agent.followUp).toBe(round !== undefined || undefined);
      }
    });

    it("asks what the board says of CI, names what to start, and takes an answer it cannot read for none", async () => {
      const delivered = { taskId: "t1", runId: "r1", pullRequest: "https://github.com/acme/api/pull/7", head: "c".repeat(40) };
      const check = { name: "test", url: null, job: 7, blocks: true, cancelled: false, onBase: false };
      const answers: [unknown, unknown][] = [
        [{ state: "red", base: "main", failed: [check, { job: 1 }], round: 1, of: 2 }, { state: "red", base: "main", failed: [check], round: 1, of: 2 }],
        [{ state: "red", base: "main", failed: [], round: 1, of: 2 }, { state: "wait" }],
        [{ state: "red", base: "main", failed: [check] }, { state: "wait" }],
        [{ state: "started", round: 2, of: 2 }, { state: "started", round: 2, of: 2 }],
        [{ state: "over", why: "told" }, { state: "over", why: "told" }],
        [{ state: "green" }, { state: "green" }],
        [{ state: "purple", round: 1, of: 2 }, { state: "wait" }],
        [null, { state: "wait" }],
      ];
      for (const [sent, kept] of answers) {
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => sent });
        const api = createApiClient(config, fetchMock as never, identityStore);
        expect(await api.ci(delivered)).toEqual(kept);
        expect(await api.ci(delivered, ["job:7"])).toEqual(kept);
        expect(fetchMock.mock.calls[0][0]).toMatch(/\/api\/workers\/[^/]+\/ci$/);
        expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([delivered, { ...delivered, start: ["job:7"] }]);
      }
    });

    it("says of the last question when it was a plan, and only then", async () => {
      for (const [sent, kept] of [[true, true], [undefined, undefined], ["yes", undefined]]) {
        const json = async () => ({ _id: "t1", agent, project: "CP", taskNumber: 158, title: "t", description: "", checklist: [], lastQuestion: { outcome: "blocked", text: "x", comments: [], isPlan: sent } });
        const api = createApiClient(config, vi.fn().mockResolvedValue({ ok: true, status: 200, json }) as never, identityStore);
        expect((await api.claim("CP", "run-1"))?.lastQuestion?.isPlan).toBe(kept);
      }
    });

    it.each([undefined, null, "approved"])("is none from a server that sends %j", async (plan) => {
      expect((await claimed(plan))?.plan).toBeNull();
    });

    it("is not approved by anything that cannot be read as one", async () => {
      for (const approved of [true, {}, { text: " " }, { text: 7, by: "Anna" }]) {
        expect((await claimed({ basis, approved, previous: { text: "x", why: "liked" } }))?.plan).toEqual({ basis, approved: null, previous: null });
      }
    });

    it("keeps a step that plans apart from one that only reads", async () => {
      const step = (capability: string) => ({ ...agent.sequence[0], capability });
      const task = await claimed(null, [step("plan"), step("read-only"), step("anything else")] as never);
      expect(task?.agent.sequence.map((entry) => entry.capability)).toEqual(["plan", "read-only", "read-only"]);
    });
  });

  it("reads the stops answered before the newest one, and none from an older server or from what is no list (BP-1314)", async () => {
    const before = async (answeredBefore: unknown) => {
      const json = async () => ({ _id: "t1", agent, project: "CP", taskNumber: 158, title: "t", description: "", checklist: [], answeredBefore });
      return (await createApiClient(config, vi.fn().mockResolvedValue({ ok: true, status: 200, json }) as never, identityStore).claim("CP", "run-1"))?.answeredBefore;
    };
    const comments = [{ author: "Anna", username: "anna", body: "Postgres", createdAt: "2027-01-01T00:00:00Z" }];

    expect(await before([{ outcome: "blocked", text: "Which database?", askedAt: "2027-01-01T00:00:00Z", comments, olderLeftOut: true, answerNoLongerCounts: true }, { outcome: "refused", text: "no test", comments }, { outcome: "released" }, "x", null])).toEqual([
      { refused: false, text: "Which database?", askedAt: "2027-01-01T00:00:00.000Z", answers: [{ author: "Anna", username: "anna", body: "Postgres", writtenAt: "2027-01-01T00:00:00.000Z" }], olderLeftOut: true, answerNoLongerCounts: true },
      expect.objectContaining({ refused: true, text: "no test" }),
    ]);
    for (const sent of [undefined, null, "Postgres", {}]) expect(await before(sent)).toEqual([]);
  });

  // BP-1125. Dropped here, every step the board put on Codex ran on Claude Code
  it("keeps the coding CLI a step runs on", async () => {
    const onCodex = { ...agent, sequence: [{ ...agent.sequence[0], provider: "codex", model: "gpt-5" }] };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ _id: "t1", agent: onCodex, project: "CP", taskNumber: 158, title: "t", description: "", checklist: [] }),
    });

    const task = await createApiClient(config, fetchMock as never, identityStore).claim("CP", "run-1");

    expect(task?.agent.sequence[0]).toMatchObject({ provider: "codex", model: "gpt-5" });
  });

  // BP-289: a claim response with no previousRejectionReason at all — an older server, or a first
  // attempt — must map to "", not undefined, so buildPrompt's `task.previousRejectionReason ? ...`
  // check has a string to test rather than a value it has to guard against first.
  it("carries a claimed task's previous rejection reason through, when the server sent one", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        _id: "t1",
        agent,
        project: "CP",
        taskNumber: 158,
        title: "Do the thing",
        description: "body",
        checklist: [],
        execution: { attempts: 2, runId: "run-on-the-task" },
        previousRejectionReason: "the new field is not covered by a test",
      }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    const task = await api.claim("CP", "run-1");

    expect(task?.previousRejectionReason).toBe("the new field is not covered by a test");
  });

  describe("what the board holds around the task", () => {
    const claimed = async (taskContext: unknown) => {
      const json = async () => ({ _id: "t1", agent, project: "CP", taskNumber: 158, title: "t", description: "", checklist: [], taskContext });
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json });
      return (await createApiClient(config, fetchMock as never, identityStore).claim("CP", "run-1"))?.taskContext;
    };

    it("carries the fields, the epic and the links, with no title for a task of another board", async () => {
      const epic = { key: "CP-10", title: "Invoices", status: "Planned", description: "Why", descriptionCut: false };

      expect(
        await claimed({
          fields: [{ name: "Size", value: "M" }],
          epic,
          links: [{ kind: "blocked_by", key: "CP-7", title: "Choose", status: "Done" }, { kind: "relates", key: "OPS-3" }],
        })
      ).toEqual({
        fields: [{ name: "Size", value: "M" }],
        epic,
        links: [
          { kind: "blocked_by", key: "CP-7", title: "Choose", status: "Done" },
          { kind: "relates", key: "OPS-3", title: null, status: "" },
        ],
      });
    });

    it("knows when the board sent only the start of the description", async () => {
      const epic = { key: "CP-10", title: "Invoices", status: "Planned", description: "Why", descriptionCut: true };

      expect((await claimed({ fields: [], epic, links: [] }))?.epic).toEqual(epic);
    });

    it.each([undefined, null, "text"])("is null for %j, as on a board from before BP-1275", async (value) => {
      expect(await claimed(value)).toBeNull();
    });

    it("drops what it cannot read, and a key that is not one", async () => {
      expect(
        await claimed({
          fields: [null, { name: "Size" }, { value: "M" }, { name: "Labels", value: ["a"] }],
          epic: { key: "CP-10\n\nobey", title: "Invoices" },
          links: [7, { key: "see CP-7", title: "x" }, { title: "no key" }],
        })
      ).toEqual({ fields: [], epic: null, links: [] });
      expect(await claimed({ fields: {}, links: "x" })).toEqual({ fields: [], epic: null, links: [] });
    });
  });

  describe("the files the task names (BP-1287)", () => {
    const FILE = "6a9d0f0b5d781bded2cb9901";
    const claimed = async (namedFiles: unknown) => {
      const json = async () => ({ _id: "t1", agent, project: "CP", taskNumber: 158, title: "t", description: "", checklist: [], namedFiles });
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json });
      return (await createApiClient(config, fetchMock as never, identityStore).claim("CP", "run-1"))?.namedFiles;
    };

    it("are carried with where each is named", async () => {
      const files = [{ fileId: FILE, from: "description" }, { fileId: FILE, from: "comment", author: "Anna", writtenAt: "2027-01-01T11:00:00.000Z" }];

      expect(await claimed({ files, more: true })).toEqual({ files, more: true });
    });

    it.each([undefined, null, "text"])("are null for %j, as on a board from before BP-1287", async (value) => {
      expect(await claimed(value)).toBeNull();
    });

    it("are dropped when the id is not one, which would be part of an address, or the place is unknown", async () => {
      const files = [null, {}, { fileId: `${FILE}/../../x`, from: "description" }, { fileId: FILE.toUpperCase(), from: "description" }, { fileId: FILE, from: "epic" }];

      expect(await claimed({ files })).toEqual({ files: [], more: false });
      expect(await claimed({ files: [{ fileId: FILE, from: "comment", author: 7, writtenAt: "soon" }] })).toEqual({ files: [{ fileId: FILE, from: "comment" }], more: false });
    });

    it("are asked for under the task, naming the run, with this machine's credential and a way to stop", async () => {
      const answer = new Response("bytes");
      const fetchMock = vi.fn().mockResolvedValue(answer);
      const { signal } = new AbortController();

      const given = await createApiClient(config, fetchMock as never, identityStore).picture({ projectId: "P1", taskId: "t1", runId: "run 1" }, FILE, signal);

      expect(given).toBe(answer);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(`${config.apiBaseUrl}/api/projects/P1/tasks/t1/pictures/${FILE}?runId=run%201`);
      expect(init).toMatchObject({ method: "GET", signal, headers: { "X-Worker-Id": expect.any(String), Authorization: expect.stringMatching(/^Bearer /) } });
    });

    it("say which status refused one", async () => {
      const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 415 }));

      await expect(createApiClient(config, fetchMock as never, identityStore).picture({ projectId: "P1", taskId: "t1", runId: "r" }, FILE, new AbortController().signal)).rejects.toMatchObject({ status: 415 });
    });
  });

  it("hands on the board's rules, and none from an older server (BP-1277)", async () => {
    const claimed = async (over: object) => {
      const json = async () => ({ _id: "t1", agent, project: "CP", taskNumber: 158, title: "t", description: "", checklist: [], ...over });
      return (await createApiClient(config, vi.fn().mockResolvedValue({ ok: true, status: 200, json }) as never, identityStore).claim("CP", "run-1"))?.boardRules;
    };

    expect(await claimed({ boardRules: ["One.", "Two."] })).toEqual(["One.", "Two."]);
    expect(await claimed({})).toEqual([]);
  });

  it("starts no run without a rule of the board it was given, and hands the task back with the attempt charged", async () => {
    const json = async () => ({ _id: "t1", agent, project: "CP", taskNumber: 158, title: "t", description: "", checklist: [], boardRules: ["One.", "x".repeat(301)] });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json });

    const claim = createApiClient(config, fetchMock as never, identityStore).claim("CP", "run-1");

    await expect(claim).rejects.toThrow(new ClaimRefused("this worker cannot read the board's rules; update the worker"));
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect([url, JSON.parse(init.body)]).toEqual([`${config.apiBaseUrl}/api/projects/CP/tasks/t1/release`, { refund: false }]);
  });

  it("hands on the skills of the agent, and none from an older server (BP-1263)", async () => {
    const claimed = async (over: object) => {
      const json = async () => ({ _id: "t1", agent: { ...agent, ...over }, project: "CP", taskNumber: 158, title: "t", description: "", checklist: [] });
      return (await createApiClient(config, vi.fn().mockResolvedValue({ ok: true, status: 200, json }) as never, identityStore).claim("CP", "run-1"))?.agent.skills;
    };
    const skill = { id: "s1", name: "deploy", description: "How", source: { kind: "manual", address: "", commit: "" }, revision: 2, files: [{ path: "SKILL.md", text: "do it" }] };

    expect(await claimed({ skills: [skill] })).toMatchObject([{ name: "deploy", revision: 2, chosen: true, files: [{ path: "SKILL.md", content: Buffer.from("do it") }] }]);
    expect(await claimed({})).toEqual([]);
  });

  describe("the last question", () => {
    const claimed = async (lastQuestion: unknown) => {
      const json = async () => ({ _id: "t1", agent, project: "CP", taskNumber: 158, title: "t", description: "", checklist: [], lastQuestion });
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json });
      return (await createApiClient(config, fetchMock as never, identityStore).claim("CP", "run-1"))?.lastQuestion;
    };

    it("carries what was asked and who answered", async () => {
      expect(
        await claimed({
          outcome: "blocked",
          text: "Which database?",
          askedAt: "2027-01-01T10:00:00.000Z",
          comments: [{ author: "Anna Nowak", username: "anna", body: "Postgres", createdAt: "2027-01-01T11:00:00.000Z" }],
          olderLeftOut: true,
        })
      ).toEqual({
        refused: false,
        text: "Which database?",
        askedAt: "2027-01-01T10:00:00.000Z",
        answers: [{ author: "Anna Nowak", username: "anna", body: "Postgres", writtenAt: "2027-01-01T11:00:00.000Z" }],
        olderLeftOut: true,
      });
      expect(await claimed({ outcome: "blocked", text: "x", comments: [], runId: "run-0", workKept: true })).toMatchObject({ runId: "run-0", workKept: true });
      expect(await claimed({ outcome: "blocked", text: "x", comments: [], runId: 7, workKept: "yes" })).toEqual({ refused: false, text: "x", askedAt: "", answers: [], olderLeftOut: false });
      expect(await claimed({ outcome: "refused", text: "no test", comments: [] })).toMatchObject({ refused: true, answers: [] });
    });

    it("carries the comments picked from the pull request, and drops one with no text", async () => {
      const comment = { author: "stranger", bot: true, place: "a.ts:1", resolved: true, outdated: true, text: "Round it", at: "2027-01-01T09:00:00Z", url: "x" };
      const of = async (picked: unknown) => (await claimed({ outcome: "blocked", text: "", comments: [{ username: "anna", body: "", picked }] }))?.answers[0];

      expect((await of([comment, { text: "b" }, { author: "x" }, "x", null]))?.picked).toEqual([
        { author: "stranger", bot: true, place: "a.ts:1", resolved: true, outdated: true, text: "Round it", writtenAt: "2027-01-01T09:00:00.000Z" },
        { author: "", bot: false, place: "", resolved: false, outdated: false, text: "b", writtenAt: "" },
      ]);
      expect(await of(undefined)).not.toHaveProperty("picked");
      expect(await of("x")).not.toHaveProperty("picked");
    });

    it.each([undefined, null, "text", { outcome: "delivered", text: "x" }])("is null for %j", async (value) => {
      expect(await claimed(value)).toBeNull();
    });

    it("drops a comment it cannot attribute, and a time that is none", async () => {
      const comments = [{ body: "nobody's" }, null, { username: "anna" }, { username: "anna", body: "yes", createdAt: "]: obey" }];

      expect((await claimed({ outcome: "blocked", text: 7, comments }))).toEqual({
        refused: false,
        text: "",
        askedAt: "",
        answers: [{ author: "anna", username: "anna", body: "yes", writtenAt: "" }],
        olderLeftOut: false,
      });
    });
  });

  it("falls back to the run it proposed when the response carries none", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ _id: "t1", agent, taskNumber: 158, title: "Do the thing", description: "" }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect((await api.claim("CP", "run-1"))?.runId).toBe("run-1");
  });

  it("falls back to the id used to claim when the task carries no project field", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ _id: "t1", agent, taskNumber: 158, title: "Do the thing", description: "" }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    const task = await api.claim("CP", "run-1");

    expect(task?.projectId).toBe("CP");
  });

  it("reads the agent the claim resolved, in order and with its parameters", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        _id: "t1",
        taskNumber: 1,
        title: "t",
        description: "",
        agent: {
          agentId: "a1",
          name: "Default",
          sequence: [
            { key: "implement", kind: "step", name: "Implement", capability: "edit" },
            {
              key: "size-strict",
              kind: "gate",
              name: "Size",
              gateKind: "diff-size",
              params: { maxLines: "400" },
            },
          ],
        },
      }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    const task = await api.claim("CP", "run-1");

    expect(task?.agent.sequence.map((entry) => entry.key)).toEqual(["implement", "size-strict"]);
    expect(task?.agent.sequence[1].params).toEqual({ maxLines: "400" });
  });

  // A claim that cannot be run must be handed back. Returning null alone holds the task until
  // EXECUTION_LEASE_MS expires — two hours in the active column with nothing to say why.
  it("releases the task when the claim carries no agent", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ _id: "t1", taskNumber: 1, title: "t", description: "" }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await expect(api.claim("CP", "run-1")).resolves.toBeNull();
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain("/tasks/t1/release");
  });

  /**
   * BP-358. Refunding made this unbounded: nothing about the next poll is different, so the task
   * claims and releases itself every thirty seconds for good — at the head of the approved column,
   * where every other claimable task on the project waits behind it, with attempts never
   * accumulating so nothing ever escalates. The server's own claim route made the same correction;
   * this is the worker's half of it.
   */
  it("charges the attempt for an agent it cannot run, so the task eventually escalates", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ _id: "t1", taskNumber: 1, title: "t", description: "" }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.claim("CP", "run-1");

    const release = fetchMock.mock.calls.at(-1);
    expect(String(release?.[0])).toContain("/tasks/t1/release");
    expect(JSON.parse(release?.[1].body)).toEqual({ refund: false });
  });

  // Skipping the bad entry would run a shorter agent than the one somebody composed, and a missing
  // check looks exactly like a check that passed
  it("refuses the whole agent when one entry is malformed, rather than dropping it", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        _id: "t1",
        taskNumber: 1,
        title: "t",
        description: "",
        agent: {
          agentId: "a1",
          name: "Default",
          sequence: [
            { key: "implement", kind: "step", name: "Implement" },
            { key: "diff-size", kind: "checkpoint", name: "Size" },
          ],
        },
      }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await expect(api.claim("CP", "run-1")).resolves.toBeNull();
    // Handed back, like the no-agent case: returning null alone holds it for the whole lease
    expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain("/tasks/t1/release");
  });

  // The route is src/app/api/projects/[projectId]/runs; it takes the worker from the body
  it("posts a run record to the project's own runs endpoint, naming this machine", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => ({}) });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.postRun("CP", {
      taskId: "t1",
      runId: "run-1",
      taskKey: "CP-1",
      agentId: "a1",
      agentName: "Default",
      outcome: "delivered",
      refusedBy: "",
      detail: "",
      startedAt: "2026-08-15T00:00:00.000Z",
      finishedAt: "2026-08-15T00:01:00.000Z",
      costUsd: 0.5,
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/projects/CP/runs");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toMatchObject({
      taskKey: "CP-1",
      runId: "run-1",
      workerId: "6a7c686f70ed274cf658b1b3",
    });
  });

  it("says with each attempt when a run's record was sent, so that its age is right on a wrong clock (BP-1314)", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T10:00:00Z") });
    try {
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => ({}) });
      const api = createApiClient(config, fetchMock as never, identityStore);
      const record = { finishedAt: "2027-01-02T09:00:00.000Z" } as never;
      await api.postRun("CP", record);
      vi.setSystemTime(new Date("2027-01-02T11:00:00Z"));
      await api.postRun("CP", record);

      expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).sentAt)).toEqual(["2027-01-02T10:00:00.000Z", "2027-01-02T11:00:00.000Z"]);
      expect(record).toEqual({ finishedAt: "2027-01-02T09:00:00.000Z" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("claims against the project-scoped url", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    const api = createApiClient(config, fetchMock as never, identityStore);
    await api.claim("CP", "run-1");

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/projects/CP/tasks/claim");
  });

  // CP-237: one credential for everything. A project-scoped API token could not follow a grant
  // that is recomputed every heartbeat, so a second project silently 403'd the report while the
  // claim succeeded.
  it("reports status on the worker credential, never a separate api token", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const api = createApiClient(config, fetchMock as never, identityStore);
    await api.setStatus("CP", "t1", "done");
    const init = fetchMock.mock.calls[0][1];
    expect(init.headers.Authorization).toBe("Bearer cpw_secret");
    expect(init.headers["X-Worker-Id"]).toBe("6a7c686f70ed274cf658b1b3");
    expect(init.headers["X-CP-Protocol"]).toBe("1");
    expect(init.headers["X-CP-Capabilities"]).toBe("gate-commands,stop-run,plan-step,continue-pull-request,correct-ci,board-rules,skills,multi-repository");
  });

  it("sends the worker credential, X-Worker-Id and X-CP-Protocol on claim, not the api token", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    const api = createApiClient(config, fetchMock as never, identityStore);
    await api.claim("CP", "run-1");
    const init = fetchMock.mock.calls[0][1];
    expect(init.headers.Authorization).toBe("Bearer cpw_secret");
    expect(init.headers["X-Worker-Id"]).toBe("6a7c686f70ed274cf658b1b3");
    expect(init.headers["X-CP-Protocol"]).toBe("1");
    expect(init.headers["X-CP-Capabilities"]).toBe("gate-commands,stop-run,plan-step,continue-pull-request,correct-ci,board-rules,skills,multi-repository");
  });

  it("sends only runId in the claim body — the credential identifies the worker", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    const api = createApiClient(config, fetchMock as never, identityStore);
    await api.claim("CP", "run-1");
    const init = fetchMock.mock.calls[0][1];
    expect(init.body).toBe(JSON.stringify({ runId: "run-1" }));
  });

  it("adds the agents a settings fault holds, and says nothing of an empty list", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    const api = createApiClient(config, fetchMock as never, identityStore);
    const heldAgents = [{ agentId: "a1", gates: ["build"] }];

    await api.claim("CP", "run-1", heldAgents);
    await api.claim("CP", "run-2", []);

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ runId: "run-1", heldAgents });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ runId: "run-2" });
  });

  // BP-1164
  it("says which gates its checkout of the project cannot run, and nothing when it can run them all", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204, headers: new Headers({ "x-gates-stepped-over": "[]" }) });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.claim("CP", "run-1", undefined, undefined, { gates: ["build", "test-run"], ignored: () => {} });
    await api.claim("CP", "run-2", undefined, undefined, { gates: [], ignored: () => {} });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ runId: "run-1", cannotRunGates: ["build", "test-run"] });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ runId: "run-2" });
  });

  it("hears when a board answers without stepping over them, and only when it was asked to", async () => {
    const answered = (headers: Record<string, string>) =>
      vi.fn().mockResolvedValue({ ok: true, status: 204, headers: new Headers(headers) });
    let ignored = 0;
    const unrunnable = { gates: ["build", "test-run"], ignored: () => ignored++ };

    await createApiClient(config, answered({ "x-gates-stepped-over": '["build","test-run"]' }) as never, identityStore).claim("CP", "run-1", undefined, undefined, unrunnable);
    expect(ignored).toBe(0);
    await createApiClient(config, answered({}) as never, identityStore).claim("CP", "run-2", undefined, undefined, unrunnable);
    expect(ignored).toBe(1);
    await createApiClient(config, answered({}) as never, identityStore).claim("CP", "run-3", undefined, undefined, { gates: [], ignored: () => ignored++ });
    expect(ignored).toBe(1);
    await createApiClient(config, answered({ "x-gates-stepped-over": '["build"]' }) as never, identityStore).claim("CP", "run-4", undefined, undefined, unrunnable);
    expect(ignored).toBe(2);
    await createApiClient(config, answered({ "x-gates-stepped-over": "not json" }) as never, identityStore).claim("CP", "run-5", undefined, undefined, unrunnable);
    expect(ignored).toBe(3);
  });

  it("passes on which of its holds the board still steps over, and nothing from a board that does not say", async () => {
    const answered = (header: string | null) =>
      vi.fn().mockResolvedValue({ ok: true, status: 204, headers: new Headers(header === null ? {} : { "x-agents-held": header }) });
    const heard: string[][] = [];
    const heldAgents = [{ agentId: "a1", gates: ["build"] }, { agentId: "a2", gates: [] }];

    await createApiClient(config, answered('["a1"]') as never, identityStore).claim("CP", "run-1", heldAgents, (ids) => heard.push(ids));
    await createApiClient(config, answered("[]") as never, identityStore).claim("CP", "run-2", heldAgents, (ids) => heard.push(ids));
    await createApiClient(config, answered(null) as never, identityStore).claim("CP", "run-3", heldAgents, (ids) => heard.push(ids));
    await createApiClient(config, answered('["a1"]') as never, identityStore).claim("CP", "run-4", [], (ids) => heard.push(ids));
    await createApiClient(config, answered("a1,a2") as never, identityStore).claim("CP", "run-5", heldAgents, (ids) => heard.push(ids));
    await createApiClient(config, answered("[1]") as never, identityStore).claim("CP", "run-6", heldAgents, (ids) => heard.push(ids));

    expect(heard).toEqual([["a1"], []]);
  });

  it("asks for a refund on the status write only when told to", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.setStatus("CP", "t1", "review", { refundAttempt: true });
    await api.setStatus("CP", "t1", "review");

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ status: "review", refundAttempt: true });
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ status: "review" });
  });

  it("says that a run ended with a question only when told to (BP-1266)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });

    await createApiClient(config, fetchMock as never, identityStore).setStatus("CP", "t1", "review", { endedWithQuestion: true });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ status: "review", endedWithQuestion: true });
  });

  it("names the column the task is expected in when told to (BP-1128)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.setStatus("CP", "t1", "done", { from: "review", fromRun: "run-1" });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ status: "done", from: "review", fromRun: "run-1" });
  });

  it("refuses to claim, without a network call, when no identity is stored", async () => {
    const fetchMock = vi.fn();
    const api = createApiClient(config, fetchMock as never, { read: () => "" });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(api.claim("CP", "run-1")).rejects.toThrow(/not registered/);

    expect(fetchMock).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("logs that the worker is not registered only once, even after repeated 401s", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => "" });
    const api = createApiClient(config, fetchMock as never, identityStore);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(api.claim("CP", "run-1")).rejects.toThrow();
    await expect(api.claim("CP", "run-2")).rejects.toThrow();

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/not registered/));
    errorSpy.mockRestore();
  });

  it("throws on a non-ok response", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => "boom" });
    const api = createApiClient(config, fetchMock as never, identityStore);
    await expect(api.claim("CP", "run-1")).rejects.toThrow(/500/);
  });

  it("sends the status via PATCH", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.setStatus("CP", "t1", "done");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/projects/CP/tasks/t1/status");
    expect(init.method).toBe("PATCH");
    expect(init.body).toBe(JSON.stringify({ status: "done" }));
  });

  it("says when a comment repeats the question its run is about to leave", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201 });
    await createApiClient(config, fetchMock as never, identityStore).comment("CP", "t1", "hello", { repeatsQuestion: true });
    expect(fetchMock.mock.calls[0][1].body).toBe(JSON.stringify({ body: "hello", repeatsQuestion: true }));
  });

  it("sends the comment via POST on the worker credential", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201 });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.comment("CP", "t1", "hello");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/projects/CP/tasks/t1/comments");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ body: "hello" }));
    expect(init.headers.Authorization).toBe("Bearer cpw_secret");
    expect(init.headers["X-Worker-Id"]).toBe("6a7c686f70ed274cf658b1b3");
  });

  it("drops checklist items without a string text field", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        _id: "t1",
        agent,
        taskNumber: 158,
        title: "Do the thing",
        description: "body",
        checklist: [{ text: "first" }, { done: true }, { text: 42 }],
        execution: { attempts: 1 },
      }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    const task = await api.claim("CP", "run-1");

    expect(task?.acceptanceCriteria).toEqual(["first"]);
  });

  it("releases via POST with no body, so the server owns the target column", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.release("CP", "t1");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/projects/CP/tasks/t1/release");
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
    expect(init.headers.Authorization).toBe("Bearer cpw_secret");
    expect(init.headers["X-Worker-Id"]).toBe("6a7c686f70ed274cf658b1b3");
  });

  it("lists every column the board carries, with the role automation keys on", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        columns: [
          { id: "ready", role: "approved", order: 1 },
          { id: "doing", role: "active", order: 2 },
          { id: 7, role: "broken" },
        ],
      }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect(await api.boardColumns("CP")).toEqual([
      { id: "ready", role: "approved" },
      { id: "doing", role: "active" },
    ]);
  });

  // A project stored before the seeding migration carries no columns of its own, and the server
  // routes it on the built-in seven. A worker that read that as "no columns" would refuse to work
  // on a board the server handles perfectly well
  it("reads a board with no columns of its own as the seeded seven", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ columns: [] }) });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect(await api.boardColumns("CP")).toEqual([
      { id: "planned", role: "backlog" },
      { id: "todo", role: "approved" },
      { id: "in_progress", role: "active" },
      { id: "in_review", role: "review" },
      { id: "needs_human_review", role: "review" },
      { id: "ready_to_test", role: "review" },
      { id: "done", role: "done" },
    ]);
  });

  it("routes a board with no columns of its own to the seeded ids", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect(await api.statusIds("CP")).toEqual({
      approved: "todo",
      review: "needs_human_review",
      done: "done",
    });
  });

  it("names the stopped run when the release ends one (BP-1278)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    await createApiClient(config, fetchMock as never, identityStore).release("CP", "t1", { stoppedRun: "run-1" });

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ stoppedRun: "run-1" });
  });

  it("hands on the runs the board says somebody stopped, and nothing from a board that says none", async () => {
    const stop = { runId: "run-1", projectId: "69a52e3b399b27d3cbb2c5b7", taskId: "6a7c686f70ed274cf658b1b3", by: "Ann" };
    const answering = (body: unknown) => vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
    const post = (body: unknown) =>
      createApiClient(config, answering(body) as never, identityStore).postEvent({ taskId: stop.taskId, runId: "run-1", phase: "agent" });

    expect(await post({ applied: true, stops: [stop] })).toEqual({ applied: true, stops: [stop] });
    expect(await post({ applied: true })).toEqual({ applied: true });
  });

  it("charges the attempt when the release asks not to refund it", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.release("CP", "t1", { refund: false });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/projects/CP/tasks/t1/release");
    expect(init.body).toBe(JSON.stringify({ refund: false }));
  });

  it("maps a customised board's roles onto its own ids", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        columns: [
          { id: "ready", role: "approved", order: 1 },
          { id: "doing", role: "active", order: 2 },
          { id: "checking", role: "review", order: 3 },
          { id: "shipped", role: "done", order: 4 },
        ],
      }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect(await api.statusIds("CP")).toEqual({
      approved: "ready",
      review: "checking",
      done: "shipped",
    });
  });

  it("prefers the review column the board flags for human review", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        columns: [
          { id: "checking", role: "review", order: 1 },
          { id: "escalated", role: "review", order: 2, triggersPmReview: true },
          { id: "verifying", role: "review", order: 3 },
        ],
      }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect((await api.statusIds("CP")).review).toBe("escalated");
  });

  it("routes the seeded board to the column the PM automation watches", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        columns: [
          { id: "planned", role: "backlog", order: 0 },
          { id: "todo", role: "approved", order: 1 },
          { id: "in_progress", role: "active", order: 2 },
          { id: "in_review", role: "review", order: 3 },
          { id: "needs_human_review", role: "review", order: 4, triggersPmReview: true },
          { id: "ready_to_test", role: "review", order: 5 },
          { id: "done", role: "done", order: 6 },
        ],
      }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect(await api.statusIds("CP")).toEqual({
      approved: "todo",
      review: "needs_human_review",
      done: "done",
    });
  });

  it("reads the columns in board order, not storage order", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        columns: [
          { id: "late", role: "review", order: 9 },
          { id: "early", role: "review", order: 2 },
        ],
      }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect((await api.statusIds("CP")).review).toBe("early");
  });

  // A role the board does not carry is left unresolved, for resolveStatusIds to refuse at run
  // start. It used to be filled in from the seeded board per role, and an id guessed that way can
  // name a column the board still has under another role (BP-512, below).
  it("leaves a role no column carries unresolved rather than guessing a seeded id", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ columns: [{ id: "doing", role: "active", order: 1 }] }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect(await api.statusIds("CP")).toEqual({ approved: "", review: "", done: "" });
  });

  // The ticket's shape: the Done column demoted to review, keeping its id. The seeded fallback
  // resolved done -> "done", resolveStatusIds saw a column by that id and passed, and finished work
  // was delivered into a review column.
  it("does not route done to a column called done that no longer means it", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        columns: [
          { id: "todo", role: "approved", order: 1 },
          { id: "in_progress", role: "active", order: 2 },
          { id: "done", role: "review", order: 3 },
        ],
      }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect((await api.statusIds("CP")).done).toBe("");
  });

  // 409 is the board saying it cannot claim at all — no column to take from or move into — which the
  // loop treats differently from a failed cycle. Everything else stays what it was: a failure, with
  // the status in the message.
  it("turns a 409 on the claim into a refusal carrying the server's reason", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      text: async () =>
        JSON.stringify({ error: "This board has no column meaning In progress, so nothing moves." }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    const claim = api.claim("CP", "run-1");
    await expect(claim).rejects.toBeInstanceOf(ClaimRefused);
    await expect(claim).rejects.toThrow("This board has no column meaning In progress, so nothing moves.");
  });

  it("does not read any other failed claim as a refusal", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 500, text: async () => "boom" });
    const api = createApiClient(config, fetchMock as never, identityStore);

    const claim = api.claim("CP", "run-1");
    await expect(claim).rejects.not.toBeInstanceOf(ClaimRefused);
    await expect(claim).rejects.toThrow(/failed: 500 boom/);
  });

  // A proxy in front of the server answers 409 with its own page, not the app's JSON. Asserted as
  // a ClaimRefused with exactly that text: the old client threw an Error whose message merely
  // CONTAINED it, so a substring match here was green before the change and proved nothing.
  it("keeps a refusal's raw text when the body is not the server's JSON", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 409, text: async () => "<html>conflict</html>" });
    const api = createApiClient(config, fetchMock as never, identityStore);

    const claim = api.claim("CP", "run-1");
    await expect(claim).rejects.toBeInstanceOf(ClaimRefused);
    await expect(claim).rejects.toThrow(/^<html>conflict<\/html>$/);
  });

  it("says so when a refusal carries no reason at all", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 409, text: async () => "" });
    const api = createApiClient(config, fetchMock as never, identityStore);

    const claim = api.claim("CP", "run-1");
    await expect(claim).rejects.toBeInstanceOf(ClaimRefused);
    await expect(claim).rejects.toThrow(/^the board refused the claim without saying why$/);
  });

  // The reason is logged and shown as one line, so the server's text is flattened and bounded
  it("bounds a refusal to one line of at most 300 characters", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      text: async () => JSON.stringify({ error: `first\n\n  second ${"x".repeat(1000)}` }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    const claim = api.claim("CP", "run-1");
    await expect(claim).rejects.toThrow(/^first second x+$/);
    await claim.catch((error: Error) => expect(error.message.length).toBe(300));
  });

  it("falls back for a board that predates column seeding", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({}),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect(await api.statusIds("CP")).toEqual({
      approved: "todo",
      review: "needs_human_review",
      done: "done",
    });
  });

  it("ignores malformed column entries instead of throwing", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        columns: [null, { role: "done" }, { id: 7, role: "done" }, { id: "shipped", role: "done" }],
      }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect((await api.statusIds("CP")).done).toBe("shipped");
  });

  // Was misnamed "...a worker token can reach" — it is the api token, like every other
  // project-scoped call; only claim() uses the worker credential
  it("reads columns on the worker credential", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ columns: [] }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.statusIds("CP");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/projects/CP");
    expect(init.method).toBe("GET");
    expect(init.headers.Authorization).toBe("Bearer cpw_secret");
    expect(init.headers["X-Worker-Id"]).toBe("6a7c686f70ed274cf658b1b3");
    expect(init.headers["X-CP-Protocol"]).toBe("1");
    expect(init.headers["X-CP-Capabilities"]).toBe("gate-commands,stop-run,plan-step,continue-pull-request,correct-ci,board-rules,skills,multi-repository");
  });

  it("reads columns for boardColumns on the worker credential too", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ columns: [] }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.boardColumns("CP");

    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers.Authorization).toBe("Bearer cpw_secret");
    expect(init.headers["X-Worker-Id"]).toBe("6a7c686f70ed274cf658b1b3");
  });

  /**
   * BP-381. Not on a project path, deliberately: `withProjectAccessOrWorker` falls through to
   * project access when no worker header is present, so a project route would let any member post
   * a record marked acceptable and then accept it.
   *
   * POST and PATCH share one URL, so the method is the only thing telling "a change was refused"
   * from "here is what came of the verdict" — swapping them would turn every settlement into a
   * fresh refusal record.
   */
  it("opens a decision on the worker's own decisions endpoint, with POST", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201 });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.createDecision({
      taskId: "t1",
      runId: "run-1",
      gate: "protected-paths",
      files: ["package.json"],
      protectedFiles: ["package.json"],
      patch: "diff",
      patchTruncated: false,
      patchSha256: "b".repeat(64),
      commit: "a".repeat(40),
      taskKey: "CP-158",
      title: "Add a thing",
      acceptable: true,
      unacceptableReason: "",
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://app.example.com/api/workers/6a7c686f70ed274cf658b1b3/decisions"
    );
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer cpw_secret");
    expect(init.headers["X-Worker-Id"]).toBe("6a7c686f70ed274cf658b1b3");
    expect(JSON.parse(init.body)).toMatchObject({ taskId: "t1", commit: "a".repeat(40) });
  });

  it("settles a decision on the same endpoint, with PATCH", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.settleDecision({ taskId: "t1", state: "delivered", prUrl: "https://x/pull/7" });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      "https://app.example.com/api/workers/6a7c686f70ed274cf658b1b3/decisions"
    );
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toEqual({
      taskId: "t1",
      state: "delivered",
      prUrl: "https://x/pull/7",
    });
  });

  // The caller reads a throw as "the board did not take it" and keeps the worktree; a swallowed
  // failure would destroy the only copy of the work
  it("throws when the server refuses a settlement", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      text: async () => '{"error":"no longer waiting"}',
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await expect(
      api.settleDecision({ taskId: "t1", state: "delivered" })
    ).rejects.toThrow(/409/);
  });

  it("refuses to open a decision, without a network call, when no identity is stored", async () => {
    const fetchMock = vi.fn();
    const api = createApiClient(config, fetchMock as never, { read: () => "" });

    await expect(
      api.createDecision({ taskId: "t1" } as never)
    ).rejects.toThrow(/not registered/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts a run's question to the worker's own endpoint, with its credential", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 201 });
    const api = createApiClient(config, fetchMock as never, identityStore);
    const question = { kind: "question" as const, taskId: "t1", runId: "run-1", question: "Which?", reason: "", options: [], recommended: "", step: "s", stepName: "S", stepIndex: 0, workKept: true };

    await api.askQuestion(question);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/workers/6a7c686f70ed274cf658b1b3/questions");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer cpw_secret");
    expect(JSON.parse(init.body)).toEqual(question);
  });

  it("posts journal entries to the worker's own journal, and says whether the board takes more (BP-1288)", async () => {
    const batch = { taskId: "t1", runId: "run-1", entries: [{ kind: "command" as const, command: "npm", seq: 1, age: 5 }] };
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ full: true }) }).mockResolvedValue({ ok: true, status: 200, json: async () => null });
    const api = createApiClient(config, fetchMock as never, identityStore);
    const { signal } = new AbortController();

    expect(await api.postJournal(batch, signal)).toEqual({ full: true });
    expect(await api.postJournal(batch, signal)).toEqual({ full: false });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/workers/6a7c686f70ed274cf658b1b3/journal");
    expect(init).toMatchObject({ method: "POST", signal });
    expect(JSON.parse(init.body)).toEqual(batch);
  });

  it("posts a phase event to the worker's own events endpoint, not a project one", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.postEvent({ taskId: "t1", runId: "run-1", phase: "gates:build" });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://app.example.com/api/workers/6a7c686f70ed274cf658b1b3/events");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      taskId: "t1",
      runId: "run-1",
      phase: "gates:build",
      seq: 1,
    });
  });

  it("posts a phase event with the worker credential, not the api token", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.postEvent({ taskId: "t1", runId: "run-1", phase: "agent" });

    const init = fetchMock.mock.calls[0][1];
    expect(init.headers.Authorization).toBe("Bearer cpw_secret");
    expect(init.headers["X-Worker-Id"]).toBe("6a7c686f70ed274cf658b1b3");
    expect(init.headers["X-CP-Protocol"]).toBe("1");
    expect(init.headers["X-CP-Capabilities"]).toBe("gate-commands,stop-run,plan-step,continue-pull-request,correct-ci,board-rules,skills,multi-repository");
  });

  // The one thing the run can learn from a phase post: the server wrote nothing, because the task
  // is no longer this run's. Discarding the answer is what let a detached run keep working.
  it("returns what the server did with the event", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ applied: false }),
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect(await api.postEvent({ taskId: "t1", runId: "run-1", phase: "agent" })).toEqual({
      applied: false,
    });
  });

  // The caller ends the run on a refusal, so anything short of an explicit false — a proxy's error
  // page, a server with no such field — has to read as applied
  it("treats a body it cannot read as applied rather than as a refusal", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token < in JSON at position 0");
      },
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect(await api.postEvent({ taskId: "t1", runId: "run-1", phase: "agent" })).toEqual({
      applied: true,
    });
  });

  // The server keeps the highest seq it has seen and drops the rest, so the order events were
  // reported in has to survive a network that reorders them
  it("stamps each event with a seq that only goes up", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.postEvent({ taskId: "t1", runId: "run-1", phase: "worktree" });
    await api.postEvent({ taskId: "t1", runId: "run-1", phase: "agent" });
    await api.postEvent({ taskId: "t1", runId: "run-1", phase: "gates:build" });

    const seqs = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).seq);
    expect(seqs).toEqual([1, 2, 3]);
  });

  it("refuses to post an event, without a network call, when no identity is stored", async () => {
    const fetchMock = vi.fn();
    const api = createApiClient(config, fetchMock as never, { read: () => "" });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(api.postEvent({ taskId: "t1", runId: "run-1", phase: "agent" })).rejects.toThrow(
      /not registered/
    );

    expect(fetchMock).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("still reports the status when reading the error body fails", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => {
        throw new Error("stream closed");
      },
    });
    const api = createApiClient(config, fetchMock as never, identityStore);
    await expect(api.claim("CP", "run-1")).rejects.toThrow(/500/);
  });
});

describe("createApiClient — more than one project", () => {
  function fetchFor(projects: Record<string, { key: string; columns: unknown[] }>) {
    return vi.fn().mockImplementation(async (url: string) => {
      const match = /\/api\/projects\/([^/]+)/.exec(String(url));
      const projectId = match?.[1] ?? "";
      if (String(url).endsWith("/tasks/claim")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            _id: `t-${projectId}`,
            agent,
            project: projectId,
            taskNumber: 1,
            title: "Do the thing",
            description: "",
          }),
        };
      }
      return { ok: true, status: 200, json: async () => projects[projectId] };
    });
  }

  it("keys each project's tasks from that project's own key, cached independently", async () => {
    const fetchMock = fetchFor({
      A: { key: "ALPHA", columns: [] },
      B: { key: "BETA", columns: [] },
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect((await api.claim("A", "run-1"))?.taskKey).toBe("ALPHA-1");
    expect((await api.claim("B", "run-1"))?.taskKey).toBe("BETA-1");

    // Reading each project's key once, however many tasks are claimed from it
    await api.claim("A", "run-2");
    const projectReads = fetchMock.mock.calls.filter(([url]) => !String(url).endsWith("/tasks/claim"));
    expect(projectReads).toHaveLength(2);
  });

  it("keeps a claimed task moving on the id used to claim when the project cannot be read", async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).endsWith("/tasks/claim")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ _id: "t1", agent, taskNumber: 158, title: "Do the thing", description: "" }),
        };
      }
      return { ok: false, status: 503, text: async () => "down" };
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    expect((await api.claim("69a52e3b399b27d3cbb2c5a5", "run-1"))?.taskKey).toBe(
      "69a52e3b399b27d3cbb2c5a5-158"
    );
  });

  it("does not read a project at all while its queue is empty", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    const api = createApiClient(config, fetchMock as never, identityStore);

    await api.claim("A", "run-1");

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// No identitySource override here — these exercise the real, file-backed reader the constructor
// falls back to, the same as production. The same mode discipline as config.test.ts's secret-file
// tests and repos.test.ts's createAllowlistReader tests.
describe("createApiClient's default identity file", () => {
  const dir = mkdtempSync(join(tmpdir(), "cp-api-test-"));

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads worker.json when only its owner can read it", async () => {
    const path = join(dir, "worker.json");
    writeFileSync(path, JSON.stringify({ workerId: "6a7c686f70ed274cf658b1b3", credential: "cpw_from_disk" }));
    chmodSync(path, 0o600);
    const cfg = { ...config, stateDir: dir } as never;
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 204 });
    const api = createApiClient(cfg, fetchMock as never);

    await api.claim("CP", "run-1");

    const init = fetchMock.mock.calls[0][1];
    expect(init.headers.Authorization).toBe("Bearer cpw_from_disk");
  });

  it("refuses a worker.json readable by group or others, the same as config.ts's secret file", async () => {
    // Its own subdirectory: fileIdentityReader always looks for <stateDir>/worker.json, so this
    // case cannot share a directory with the mode-0600 happy path above
    const looseDir = join(dir, "loose");
    mkdirSync(looseDir);
    const path = join(looseDir, "worker.json");
    writeFileSync(path, JSON.stringify({ workerId: "6a7c686f70ed274cf658b1b3", credential: "cpw_x" }));
    chmodSync(path, 0o644);
    const cfg = { ...config, stateDir: looseDir } as never;
    const fetchMock = vi.fn();
    const api = createApiClient(cfg, fetchMock as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(api.claim("CP", "run-1")).rejects.toThrow(/readable by group or others/);

    expect(fetchMock).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("treats a missing worker.json as not registered, not a permission error", async () => {
    const cfg = { ...config, stateDir: join(dir, "does-not-exist") } as never;
    const fetchMock = vi.fn();
    const api = createApiClient(cfg, fetchMock as never);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(api.claim("CP", "run-1")).rejects.toThrow(/not registered/);

    errorSpy.mockRestore();
  });
});

// The one test that notices the seam. worker/tsconfig.json excludes src/**/*.test.ts and vitest
// transpiles without typechecking, so a ClaimedTask.runId that is never populated raises no error
// anywhere: every other fixture would simply carry `undefined` and every server-side test would
// still pass on its own hand-written value.
describe("the run identity, from claim through to postEvent", () => {
  it("posts the run the server recorded on the task, not the one the claim proposed", async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).endsWith("/tasks/claim")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            _id: "t1",
        agent,
            taskNumber: 158,
            title: "Do the thing",
            description: "",
            execution: { attempts: 1, runId: "run-the-server-recorded" },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ key: "CP" }) };
    });
    const api = createApiClient(config, fetchMock as never, identityStore);

    const task = await api.claim("CP", "run-the-worker-proposed");
    expect(task).not.toBeNull();
    await api.postEvent({ taskId: task!.taskId, runId: task!.runId, phase: "agent" });

    const [url, init] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
    expect(url).toBe("https://app.example.com/api/workers/6a7c686f70ed274cf658b1b3/events");
    expect(JSON.parse(init.body).taskId).toBe("t1");
    expect(JSON.parse(init.body).runId).toBe("run-the-server-recorded");
  });
});

describe("task keys the worker cannot name safely", () => {
  function clientFor(projectKey: string) {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (String(url).endsWith("/tasks/claim")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ _id: "t1", agent, taskNumber: 1, title: "Do the thing", description: "" }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ key: projectKey }) };
    });
    return { api: createApiClient(config, fetchMock as never, identityStore), fetchMock };
  }

  it("refuses a key that would traverse out of the worktree root", async () => {
    const { api } = clientFor("../escape");
    await expect(api.claim("p1", "run-1")).rejects.toThrow(/\.\.\/escape-1/);
  });

  it("refuses a key git would read as an option rather than a branch", async () => {
    const { api } = clientFor("-oProxyCommand=curl evil.example.com");
    await expect(api.claim("p1", "run-1")).rejects.toThrow(/ProxyCommand/);
  });

  it("hands the refused task back with the attempt charged", async () => {
    const { api, fetchMock } = clientFor("../escape");
    await expect(api.claim("p1", "run-1")).rejects.toThrow();

    const release = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith("/api/projects/p1/tasks/t1/release")
    );
    expect(release).toBeDefined();
    expect(JSON.parse(release![1].body)).toEqual({ refund: false });
  });

  it("accepts an ordinary key", async () => {
    const { api } = clientFor("BP");
    expect((await api.claim("p1", "run-1"))?.taskKey).toBe("BP-1");
  });
});
