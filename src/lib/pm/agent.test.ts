import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const chatCompletion = vi.fn();
const changeStatusExecute = vi.fn();
const assignTaskExecute = vi.fn();
const addCommentExecute = vi.fn();
const resolveModelKey = vi.hoisted(() => vi.fn());
const resolvePmModel = vi.hoisted(() => vi.fn(async () => "test/model"));

const PROJECT = {
  _id: "69a52e3b399b27d3cbb2c5a5",
  key: "BP",
  pm: { enabled: true, model: "test/model" },
};

function pmMessage() {
  const doc = {
    actions: [] as { tool: string; summary: string }[],
    content: "",
    usage: undefined as undefined | Record<string, number | boolean>,
    proposal: null as null | { status: string; operations: { kind: string; summary: string; applied: boolean }[] },
    markModified: vi.fn(),
    save: vi.fn().mockResolvedValue(undefined),
    toObject: vi.fn(() => ({ content: doc.content, actions: doc.actions })),
  };
  return doc;
}

// The gateway's counters are its own tests' business (src/lib/ai-gateway): these only need the door to open
const checkBudget = vi.hoisted(() => vi.fn(async () => ({ refusal: null as unknown, counter: "month" })));
vi.mock("@/lib/ai-gateway/budget", () => ({ counterKindOf: async () => "month", checkBudget }));
const getOrganisation = vi.hoisted(() => vi.fn(async () => ({ aiLockedAt: null as Date | null, aiLockedReason: "" })));
vi.mock("@/lib/organisation", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/organisation")>()), getOrganisation }));
const recordUsage = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai-gateway/usage", () => ({ recordUsage }));
const raiseBoardVersion = vi.hoisted(() => vi.fn());
vi.mock("@/lib/board-version", () => ({ raiseBoardVersion }));
vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));
vi.mock("@/models/project", () => ({
  Project: { findOne: vi.fn().mockResolvedValue(PROJECT) },
}));
vi.mock("@/models/user", () => ({
  User: {
    findOne: () => ({
      select: () => ({ lean: () => Promise.resolve({ username: "pm", fullName: "PM" }) }),
    }),
  },
}));
// How many rows the replay window returned. At HISTORY_LIMIT the window has stopped growing, which
// is what decides whether the first call of a turn is worth a history cache write at all.
const historyDocsMock = vi.fn(async (): Promise<unknown[]> => []);
const createdMessages: ReturnType<typeof pmMessage>[] = [];
vi.mock("@/models/pmMessage", () => ({
  PmMessage: {
    create: vi.fn(async () => {
      const doc = pmMessage();
      createdMessages.push(doc);
      return doc;
    }),
    find: () => ({
      // Honours the limit, as the database would: a double that ignored it let the query go back to
      // fetching only what it replays, and the test for "older messages exist" stayed green
      sort: () => ({
        limit: (n: number) => ({ populate: () => ({ lean: async () => (await historyDocsMock()).slice(0, n) }) }),
      }),
    }),
  },
}));
vi.mock("./pm-user", () => ({
  getPmUser: vi.fn().mockResolvedValue({ _id: "pm-user-id" }),
  PM_USERNAME: "pm",
}));
vi.mock("./openrouter", async (importOriginal) => ({ ...(await importOriginal<typeof import("./openrouter")>()), chatCompletion }));
vi.mock("@/lib/model-keys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/model-keys")>()),
  resolveModelKey,
}));
vi.mock("./availability", () => ({
  isPmRunnable: () => true,
  pmDisabledReason: () => "",
  resolvePmModel,
}));
// A function, not a constant: BP-321's withholding is about which MCP tools a turn is offered, and
// a mock that always answers "none" can only ever prove the empty case.
const discoverMcpToolsMock = vi.fn(async () => ({
  tools: new Map<string, unknown>(),
  serverNames: [] as string[],
}));
vi.mock("./mcp-tools", () => ({
  discoverMcpTools: () => discoverMcpToolsMock(),
  callMcpTool: vi.fn(),
  MAX_MCP_CALLS_PER_TURN: 5,
}));
// A function, not a constant: what the cache breakpoint marks is the END of the replayed history,
// so a mock that can only answer "no history" cannot tell the right boundary from the wrong one
const replayHistoryMock = vi.fn(async (..._args: unknown[]) => [] as { role: string; content: string }[]);
vi.mock("./history", () => ({
  replayHistory: (...args: unknown[]) => replayHistoryMock(...args),
  stripSpoofedLabels: (s: string) => s,
  HISTORY_AUTHOR_PREFIX: "",
}));
// A function, not a constant: a turn carrying only a picture puts an extra system message in
// front of the user content, and that nudge is one of the things the cache boundary must exclude
const buildUserContentMock = vi.fn(async (text: string): Promise<unknown> => text);
vi.mock("./attachments", () => ({ buildUserContent: (_db: unknown, text: string) => buildUserContentMock(text) }));
vi.mock("@/lib/columns", () => ({
  getProjectColumns: () => [{ id: "todo", role: "approved" }],
  defaultStatusFor: () => "todo",
}));
const permissionsIn = vi.fn();
vi.mock("@/lib/grants", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/grants")>()), permissionsIn }));
const proposeExecute = vi.fn();
const addToProposal = vi.fn();
vi.mock("./proposals", () => ({ addToProposal }));
vi.mock("./tools", () => ({
  pmToolDefinitions: () => [
    { name: "change_status", description: "", parameters: {} },
    { name: "assign_task", description: "", parameters: {} },
    { name: "add_comment", description: "", parameters: {} },
    { name: "propose_column_change", description: "", parameters: {} },
  ],
  PROPOSING_TOOLS: ["propose_column_change"],
  PM_TOOLS: {
    propose_column_change: { write: true, proposes: true, permission: "column.manage", execute: proposeExecute },
    change_status: { write: true, permission: "task.move", execute: changeStatusExecute },
    assign_task: { write: true, permission: "task.edit", execute: assignTaskExecute },
    add_comment: { write: true, permission: "task.comment", execute: addCommentExecute },
  },
  pmToolsWithheldFrom: (held: string[]) =>
    Object.entries({ change_status: "task.move", assign_task: "task.edit", add_comment: "task.comment", propose_column_change: "column.manage" })
      .filter(([, permission]) => !held.includes(permission))
      .map(([name]) => name),
  // Stands in for the real guard, which tools.arg-guard.test.ts drives against the real schemas.
  // What is under test here is that the dispatcher consults it at all, and before execute
  refuseUndeclaredArgs: (_tool: unknown, args: Record<string, unknown>) =>
    "stray" in args ? 'Not a parameter of this tool: "stray".' : null,
}));

const { runPmTurn } = await import("./agent");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const db = scopedToDefaultOrganisation();
// Not mocked: what the sticky key is computed FROM is the claim under test, and the function that
// computes it is pinned separately in prompt-cache.test.ts
const { pmSessionId } = await import("./prompt-cache");
const { NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS, BOARD_REVIEW_DISALLOWED_TOOLS } = await import("./autonomy");

function toolCall(name: string, args: Record<string, unknown>) {
  return {
    type: "tool_calls" as const,
    content: "",
    assistantMessage: { role: "assistant" as const, content: "", tool_calls: [] },
    calls: [{ id: `call-${name}`, name, args }],
  };
}

function turn(disallowedTools: string[], autonomous = false) {
  return runPmTurn(db, {
    projectId: PROJECT._id,
    userMessage: "trigger",
    triggeredByUserId: "pm-user-id",
    driver: null,
    trigger: { type: "needs_human_review", taskKey: "BP-1" },
    disallowedTools,
    autonomous,
  });
}

function toolReplies() {
  return chatCompletion.mock.calls
    .flatMap((call) => call[0].messages as { role: string; content: string }[])
    .filter((m) => m.role === "tool")
    .map((m) => m.content);
}

beforeEach(() => {
  vi.clearAllMocks();
  addCommentExecute.mockResolvedValue({ result: { ok: true } });
  resolveModelKey.mockResolvedValue({ ok: true, key: "sk-the-orgs-own-key", source: "own" });
  checkBudget.mockResolvedValue({ refusal: null, counter: "month" });
});

// BP-652. The key is resolved once for the turn and every call of it is made with that key
describe("runPmTurn's model key", () => {
  it("makes every call of the turn with the key resolved for the organisation", async () => {
    chatCompletion
      .mockResolvedValueOnce(toolCall("add_comment", { taskKey: "BP-1", body: "answer" }))
      .mockResolvedValueOnce({ type: "text", content: "done" });

    await turn(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS);

    expect(resolveModelKey).toHaveBeenCalledWith(db);
    expect(chatCompletion.mock.calls.map((call) => call[0].apiKey)).toEqual(["sk-the-orgs-own-key", "sk-the-orgs-own-key"]);
  });

  it("refuses the turn, calling no model, while the operator has switched its key off for the organisation", async () => {
    resolveModelKey.mockResolvedValue({ ok: true, key: "sk-ours", source: "managed" });
    getOrganisation.mockResolvedValueOnce({ aiLockedAt: new Date(), aiLockedReason: "" });

    const result = await turn(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS);

    expect(result).toMatchObject({ ok: false, message: null, error: expect.stringMatching(/switched off for this organisation by the operator/) });
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  it("refuses the turn, calling no model and storing no message, when no key may be used", async () => {
    resolveModelKey.mockResolvedValue({ ok: false, reason: "needs_plan", plan: "free" });

    const result = await turn(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS);

    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/your own key.*upgrade to Pro/) });
    expect(chatCompletion).not.toHaveBeenCalled();
  });
});

// BP-679 / BP-680: what the operator's key may be spent on, and who is told it was
describe("runPmTurn's AI allowance", () => {
  it("refuses the turn, calling no model, when the organisation has used its allowance, and says which allowance", async () => {
    resolveModelKey.mockResolvedValue({ ok: true, key: "sk-ours", source: "managed" });
    checkBudget.mockResolvedValue({ refusal: { scope: "month", used: 15_000_000, limit: 15_000_000, resetsAt: new Date("2026-11-01T00:00:00Z") }, counter: "month" });

    const result = await turn(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS);

    expect(result).toMatchObject({ ok: false, message: null, error: expect.stringMatching(/15,000,000 of 15,000,000.*1 November 2026/) });
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  it("stops the turn, with the allowance's words in the thread, when the allowance runs out between two calls", async () => {
    resolveModelKey.mockResolvedValue({ ok: true, key: "sk-ours", source: "managed" });
    checkBudget.mockResolvedValueOnce({ refusal: null, counter: "month" }).mockResolvedValueOnce({ refusal: null, counter: "month" }).mockResolvedValue({ refusal: { scope: "day", used: 3_000_000, limit: 3_000_000, resetsAt: new Date("2026-10-10T00:00:00Z") }, counter: "month" });
    chatCompletion.mockResolvedValueOnce(toolCall("add_comment", { taskKey: "BP-1", body: "answer" }));
    createdMessages.length = 0;
    resolvePmModel.mockResolvedValueOnce("openai/test-model");

    const result = await turn(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS);

    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, message: { content: expect.stringMatching(/paused for today/) } });
  });

  // BP-1001
  it("refuses the turn before anything is written or sent when the platform's key does not run the project's model", async () => {
    resolveModelKey.mockResolvedValue({ ok: true, key: "sk-ours", source: "managed" });
    createdMessages.length = 0;

    const result = await turn(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS);

    expect(result).toMatchObject({ ok: false, message: null, error: expect.stringMatching(/^The model test\/model is not available on Board Planner's AI key/) });
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(createdMessages).toEqual([]);
  });

  it("records what each call cost for the project and for the person the turn was run for", async () => {
    chatCompletion.mockResolvedValueOnce({ type: "text", content: "done", usage: { promptTokens: 9, completionTokens: 1, totalTokens: 10, cachedPromptTokens: 0, cacheWriteTokens: 0 } });

    await runPmTurn(db, {
      projectId: PROJECT._id,
      userMessage: "what is next?",
      triggeredByUserId: "person-7",
      driver: null,
      disallowedTools: NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS,
    });

    expect(recordUsage).toHaveBeenCalledWith(db, expect.objectContaining({ source: "pm", projectId: PROJECT._id, userId: "person-7", keySource: "own" }), "month");
  });
});

// BP-301: board text reaches this turn verbatim, so withholding has to survive a model
// that calls the tool anyway — the definition being absent is not the boundary.
describe("runPmTurn withholding", () => {
  it("refuses a withheld tool the model calls regardless, without executing it", async () => {
    chatCompletion
      .mockResolvedValueOnce(toolCall("assign_task", { taskKey: "BP-1", assignee: "claude" }))
      .mockResolvedValueOnce(toolCall("change_status", { taskKey: "BP-1", status: "todo" }))
      .mockResolvedValueOnce({ type: "text", content: "done" });

    const result = await turn(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS);

    expect(result.ok).toBe(true);
    expect(assignTaskExecute).not.toHaveBeenCalled();
    expect(changeStatusExecute).not.toHaveBeenCalled();
    expect(toolReplies().join("\n")).toContain("is not available in this turn");
  });

  it("hides a withheld tool from the definitions it offers the model", async () => {
    chatCompletion.mockResolvedValue({ type: "text", content: "done" });

    await turn(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS);

    const offered = chatCompletion.mock.calls[0][0].tools.map((t: { name: string }) => t.name);
    expect(offered).toEqual(["add_comment"]);
  });

  it("still runs the tools the turn is meant to have", async () => {
    chatCompletion
      .mockResolvedValueOnce(toolCall("add_comment", { taskKey: "BP-1", body: "answer" }))
      .mockResolvedValueOnce({ type: "text", content: "done" });

    await turn(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS);

    expect(addCommentExecute).toHaveBeenCalled();
    expect(addCommentExecute.mock.calls[0][0]).toBe(db);
  });
});

// BP-1179: the PM does for the person driving it only what that person may do on the board
describe("runPmTurn for a person", () => {
  const PERSON = { _id: "person-7", role: "member" };
  const personTurn = () =>
    runPmTurn(db, { projectId: PROJECT._id, userMessage: "move BP-1 on", triggeredByUserId: PERSON._id, driver: PERSON as never });

  it("withholds the tools whose permission the person lacks, and refuses one called anyway", async () => {
    permissionsIn.mockResolvedValue(["project.read", "task.edit", "task.comment"]);
    chatCompletion
      .mockResolvedValueOnce(toolCall("change_status", { taskKey: "BP-1", status: "done" }))
      .mockResolvedValueOnce({ type: "text", content: "done" });

    await personTurn();

    expect(permissionsIn).toHaveBeenCalledWith(db, PERSON, PROJECT._id);
    expect(chatCompletion.mock.calls[0][0].tools.map((t: { name: string }) => t.name)).toEqual(["assign_task", "add_comment"]);
    expect(changeStatusExecute).not.toHaveBeenCalled();
    expect(toolReplies().join("\n")).toContain("is not available in this turn");
  });

  it("offers every tool to a person who holds every permission they need", async () => {
    permissionsIn.mockResolvedValue(["project.read", "task.move", "task.edit", "task.comment"]);
    chatCompletion.mockResolvedValue({ type: "text", content: "done" });

    await personTurn();

    expect(chatCompletion.mock.calls[0][0].tools.map((t: { name: string }) => t.name)).toEqual(["change_status", "assign_task", "add_comment"]);
  });

  it("hands the person to the tools, so a task they ask for is held to their role (BP-1184)", async () => {
    permissionsIn.mockResolvedValue(["project.read", "task.edit", "task.comment"]);
    chatCompletion
      .mockResolvedValueOnce(toolCall("assign_task", { taskKey: "BP-1", assignee: "claude" }))
      .mockResolvedValueOnce({ type: "text", content: "done" });

    await personTurn();

    expect(assignTaskExecute.mock.calls[0][2]).toMatchObject({ triggeredByUserId: PERSON._id, driver: PERSON });
  });

  it("asks nothing about permissions on a turn nobody drives", async () => {
    chatCompletion.mockResolvedValue({ type: "text", content: "done" });

    await turn([]);

    expect(permissionsIn).not.toHaveBeenCalled();
  });
});

describe("proposals (BP-1174)", () => {
  const PERSON = { _id: "person-7", role: "member" };
  const personTurn = () =>
    runPmTurn(db, { projectId: PROJECT._id, userMessage: "add a QA column", triggeredByUserId: PERSON._id, driver: PERSON as never });
  const proposed = { kind: "column.add", args: { label: "QA", role: "review" }, summary: 'Add column "QA" (Awaiting review)' };

  beforeEach(() => {
    proposeExecute.mockResolvedValue({ result: { proposed: proposed.summary }, proposal: proposed });
    addToProposal.mockResolvedValue(true);
  });

  it("adds each proposed change to the answer's proposal, and records no action as done", async () => {
    raiseBoardVersion.mockClear();
    permissionsIn.mockResolvedValue(["project.read", "column.manage"]);
    chatCompletion
      .mockResolvedValueOnce(toolCall("propose_column_change", { action: "add", label: "QA", role: "review" }))
      .mockResolvedValueOnce(toolCall("propose_column_change", { action: "add", label: "QA 2", role: "review" }))
      .mockResolvedValueOnce({ type: "text", content: "Proposed." });

    await personTurn();

    const answer = createdMessages[createdMessages.length - 1];
    expect(addToProposal.mock.calls.map((call) => call[2])).toEqual([proposed, proposed]);
    expect(answer.actions).toEqual([]);
    expect(raiseBoardVersion).not.toHaveBeenCalled();
  });

  it("shows each proposing tool the changes the answer proposed before it, and not one the person had decided", async () => {
    permissionsIn.mockResolvedValue(["project.read", "column.manage"]);
    const seen: unknown[] = [];
    proposeExecute.mockImplementation(async (_db: unknown, _args: unknown, ctx: { proposedSoFar: unknown[] }) => {
      seen.push([...ctx.proposedSoFar]);
      return { result: { proposed: proposed.summary }, proposal: proposed };
    });
    addToProposal.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    chatCompletion
      .mockResolvedValueOnce(toolCall("propose_column_change", { action: "add", label: "A", role: "review" }))
      .mockResolvedValueOnce(toolCall("propose_column_change", { action: "add", label: "B", role: "review" }))
      .mockResolvedValueOnce(toolCall("propose_column_change", { action: "add", label: "C", role: "review" }))
      .mockResolvedValueOnce({ type: "text", content: "Proposed." });

    await personTurn();

    expect(seen).toEqual([[], [proposed], [proposed]]);
  });

  it("tells the model when the person has already decided the answer's proposal", async () => {
    permissionsIn.mockResolvedValue(["project.read", "column.manage"]);
    addToProposal.mockResolvedValue(false);
    chatCompletion
      .mockResolvedValueOnce(toolCall("propose_column_change", { action: "add", label: "QA", role: "review" }))
      .mockResolvedValueOnce({ type: "text", content: "Proposed." });

    await personTurn();

    expect(toolReplies().join("\n")).toContain("already decided this answer's proposal");
  });

  it("offers a person a proposing tool their role allows, and says what proposing means", async () => {
    permissionsIn.mockResolvedValue(["project.read", "column.manage"]);
    chatCompletion.mockResolvedValue({ type: "text", content: "done" });

    await personTurn();

    const request = chatCompletion.mock.calls[0][0];
    expect(request.tools.map((t: { name: string }) => t.name)).toContain("propose_column_change");
    expect(request.messages[0].content).toContain("Tools named propose_* change nothing");
  });

  it("offers no proposing tool to a person reaching the PM through a token or a connected app, who could not apply it", async () => {
    permissionsIn.mockResolvedValue(["project.read", "column.manage"]);
    chatCompletion.mockResolvedValue({ type: "text", content: "done" });

    await runPmTurn(db, {
      projectId: PROJECT._id,
      userMessage: "add a QA column",
      triggeredByUserId: PERSON._id,
      driver: PERSON as never,
      viaMachineCredential: true,
    });

    expect(chatCompletion.mock.calls[0][0].tools.map((t: { name: string }) => t.name)).not.toContain("propose_column_change");
  });

  it.each([
    ["nobody drives", false],
    ["it is autonomous", true],
  ])("offers no proposing tool on a turn %s, and refuses one called anyway", async (_case, autonomous) => {
    chatCompletion
      .mockResolvedValueOnce(toolCall("propose_column_change", { action: "add", label: "QA", role: "review" }))
      .mockResolvedValueOnce({ type: "text", content: "done" });

    await turn([], autonomous);

    expect(chatCompletion.mock.calls[0][0].tools.map((t: { name: string }) => t.name)).not.toContain("propose_column_change");
    expect(chatCompletion.mock.calls[0][0].messages[0].content).not.toContain("Tools named propose_*");
    expect(proposeExecute).not.toHaveBeenCalled();
    expect(toolReplies().join("\n")).toContain("is not available in this turn");
  });
});

describe("an autonomous turn a person somehow drives", () => {
  it("still offers no proposing tool, since nobody is in the chat to apply it", async () => {
    permissionsIn.mockResolvedValue(["project.read", "column.manage"]);
    chatCompletion.mockResolvedValue({ type: "text", content: "done" });

    await runPmTurn(db, {
      projectId: PROJECT._id,
      userMessage: "review",
      triggeredByUserId: "person-7",
      driver: { _id: "person-7", role: "member" } as never,
      autonomous: true,
    });

    expect(chatCompletion.mock.calls[0][0].tools.map((t: { name: string }) => t.name)).not.toContain("propose_column_change");
  });
});

// Step 4 of the chain in BP-301 needs the task assigned to the machine's owner by that owner, an
// agent named, and a status in an approved column; any one missing stops claimNextTask from matching.
describe("autonomous turns cannot hand work to a machine", () => {
  it("withholds assign_task and change_status from the needs_human_review trigger", () => {
    expect(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS).toContain("assign_task");
    expect(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS).toContain("change_status");
  });

  it("withholds assign_task from the scheduled board review too", () => {
    expect(BOARD_REVIEW_DISALLOWED_TOOLS).toContain("assign_task");
    expect(BOARD_REVIEW_DISALLOWED_TOOLS).toContain("change_status");
  });
});

/**
 * BP-500. The tools whitelist what they apply and dropped the rest in silence — the shape BP-497
 * fixed on the MCP servers, on the same tool name, reachable from an autonomous turn.
 */
describe("a tool call naming a parameter the tool does not declare", () => {
  it("is refused without the tool running", async () => {
    chatCompletion
      .mockResolvedValueOnce(toolCall("change_status", { taskKey: "BP-1", stray: "done" }))
      .mockResolvedValueOnce({ type: "text", assistantMessage: { role: "assistant", content: "ok" }, content: "ok" });

    await turn([]);

    expect(changeStatusExecute).not.toHaveBeenCalled();
    expect(toolReplies().join("\n")).toContain("stray");
  });

  it("raises the board's version for a tool that wrote, and not for one that was refused (BP-1248)", async () => {
    const calls = async (tool: string, result: unknown) => {
      raiseBoardVersion.mockClear();
      changeStatusExecute.mockResolvedValueOnce(result);
      chatCompletion
        .mockResolvedValueOnce(toolCall(tool, { taskKey: "BP-1" }))
        .mockResolvedValueOnce({ type: "text", assistantMessage: { role: "assistant", content: "ok" }, content: "ok" });
      await turn([]);
      changeStatusExecute.mockReset();
      return raiseBoardVersion.mock.calls.map(([, project]) => project);
    };
    expect(await calls("change_status", { result: { ok: true } })).toEqual([PROJECT._id]);
    expect(await calls("change_status", { result: { error: "held" } })).toEqual([]);
  });

  // The control: the same path still runs a call whose parameters are all declared
  it("still runs a call that names only what the tool declares", async () => {
    chatCompletion
      .mockResolvedValueOnce(toolCall("change_status", { taskKey: "BP-1" }))
      .mockResolvedValueOnce({ type: "text", assistantMessage: { role: "assistant", content: "ok" }, content: "ok" });

    await turn([]);

    expect(changeStatusExecute).toHaveBeenCalled();
  });
});

/**
 * BP-321, finding 3. `disallowedTools` is a list of exact names, MCP tools are exposed as
 * `mcp_<server>_<tool>`, and both autonomy lists name only the four built-in PM tools — so no MCP
 * tool was ever withheld from an unattended turn. On a project with a write-enabled MCP server,
 * an injected autonomous turn kept full write access to it. That is the arm that reaches furthest
 * now that a PM assignment can put work on a machine (BP-419).
 */
describe("an unattended turn and a project's MCP server", () => {
  const mcpTool = (exposedName: string, write: boolean): [string, unknown] => [
    exposedName,
    {
      exposedName,
      serverName: "acme",
      toolName: exposedName,
      write,
      definition: { name: exposedName, description: "", parameters: { type: "object", properties: {} } },
      client: {},
    },
  ];

  beforeEach(() => {
    discoverMcpToolsMock.mockResolvedValue({
      tools: new Map([
        mcpTool("mcp_acme_create_ticket", true),
        mcpTool("mcp_acme_list_tickets", false),
      ]) as never,
      serverNames: ["acme"],
    });
  });

  const offered = () =>
    chatCompletion.mock.calls[0][0].tools.map((t: { name: string }) => t.name) as string[];

  it("is offered no MCP tool that writes", async () => {
    chatCompletion.mockResolvedValue({ type: "text", content: "done" });

    await turn(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS, true);

    expect(offered()).not.toContain("mcp_acme_create_ticket");
  });

  // The control, in the same run: withholding writes must not be "withholding everything", or the
  // board review loses the reads it exists to do
  it("keeps the read-only ones", async () => {
    chatCompletion.mockResolvedValue({ type: "text", content: "done" });

    await turn(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS, true);

    expect(offered()).toContain("mcp_acme_list_tickets");
  });

  // The other control: a turn somebody is driving is unchanged
  it("leaves an attended turn with both", async () => {
    chatCompletion.mockResolvedValue({ type: "text", content: "done" });

    await turn([], false);

    expect(offered()).toEqual(expect.arrayContaining(["mcp_acme_create_ticket", "mcp_acme_list_tickets"]));
  });

  // BP-476: a step can carry many calls, and the cap is what bounds a turn's reach into a server
  it("stops calling MCP tools once the turn has made its limit of calls", async () => {
    const { callMcpTool } = await import("./mcp-tools");
    vi.mocked(callMcpTool).mockResolvedValue({ result: "ok", isError: false });
    chatCompletion
      .mockResolvedValueOnce({
        type: "tools" as const,
        assistantMessage: { role: "assistant" as const, content: "", tool_calls: [] },
        calls: Array.from({ length: 7 }, (_, i) => ({ id: `c${i}`, name: "mcp_acme_list_tickets", args: {} })),
      })
      .mockResolvedValueOnce({ type: "text", content: "done" });

    await turn([], false);

    expect(callMcpTool).toHaveBeenCalledTimes(5);
    // Read from the last request only: every request re-sends the replies before it
    const lastRequest = chatCompletion.mock.calls.at(-1)![0].messages as { role: string; content: string }[];
    const refused = lastRequest.filter((m) => m.role === "tool" && m.content.includes("MCP call limit (5) reached"));
    expect(refused).toHaveLength(2);
  });

  // A cap reset each step would allow MAX_STEPS times as many; a cap counting only successes would
  // let a server that errors on purpose be called without end
  it("counts calls across the whole turn, the failed ones included", async () => {
    const { callMcpTool } = await import("./mcp-tools");
    vi.mocked(callMcpTool).mockReset();
    vi.mocked(callMcpTool)
      .mockRejectedValueOnce(new Error("server down"))
      .mockResolvedValueOnce({ result: "boom", isError: true })
      .mockResolvedValue({ result: "ok", isError: false });
    const step = (n: number, from: number) => ({
      type: "tools" as const,
      assistantMessage: { role: "assistant" as const, content: "", tool_calls: [] },
      calls: Array.from({ length: n }, (_, i) => ({ id: `c${from + i}`, name: "mcp_acme_list_tickets", args: {} })),
    });
    chatCompletion
      .mockResolvedValueOnce(step(3, 0))
      .mockResolvedValueOnce(step(4, 3))
      .mockResolvedValueOnce({ type: "text", content: "done" });

    await turn([], false);

    expect(callMcpTool).toHaveBeenCalledTimes(5);
  });

  it("refuses the withheld MCP tool at dispatch, not only in the list it offers", async () => {
    chatCompletion
      .mockResolvedValueOnce(toolCall("mcp_acme_create_ticket", {}))
      .mockResolvedValueOnce({ type: "text", content: "done" });

    const result = await turn(NEEDS_HUMAN_REVIEW_DISALLOWED_TOOLS, true);

    expect(result.ok).toBe(true);
    expect(toolReplies().join("\n")).toContain("is not available in this turn");
  });
});

/**
 * BP-682. Tokens and calls are the gateway's usage rows, one per round-trip. What the thread keeps of a turn's cost is the one
 * thing the rows cannot say: that it stopped because it ran out of steps, not because it was finished.
 */
describe("what a turn records about its own outcome", () => {
  const withUsage = (result: object, tokens: number) => ({
    ...result,
    usage: { promptTokens: tokens, completionTokens: tokens, totalTokens: tokens * 2, cachedPromptTokens: 0, cacheWriteTokens: 0 },
  });

  const lastMessage = () => createdMessages[createdMessages.length - 1];

  beforeEach(() => {
    createdMessages.length = 0;
  });

  it("says when it ran out of steps rather than finishing", async () => {
    chatCompletion.mockResolvedValue(withUsage(toolCall("add_comment", { taskKey: "BP-1", body: "again" }), 10));

    await turn([]);

    expect(lastMessage().usage).toEqual({ hitStepLimit: true });
  });

  // The control: a turn that finished says it did, so the flag is not simply always true
  it("does not claim it ran out when it answered", async () => {
    chatCompletion.mockResolvedValue(withUsage({ type: "text", content: "done" }, 10));

    await turn([]);

    expect(lastMessage().usage).toEqual({ hitStepLimit: false });
  });

  it("writes one usage row for every round-trip it makes, with what the provider reported", async () => {
    chatCompletion
      .mockResolvedValueOnce(withUsage(toolCall("add_comment", { taskKey: "BP-1", body: "x" }), 100))
      .mockResolvedValueOnce(withUsage({ type: "text", content: "done" }, 50));

    await turn([]);

    expect(recordUsage).toHaveBeenCalledTimes(2);
    expect(recordUsage.mock.calls.map((call) => call[1].usage.totalTokens)).toEqual([200, 100]);
  });
});

/**
 * BP-568. What the loop tells the client to cache. The prefix is named by a message count, and a
 * count that drifted with the conversation would mark a boundary that moves on every call — every
 * one of them a cache write, which is worse than not caching at all.
 */
describe("the prefix a turn asks to be cached", () => {
  /**
   * Snapshotted at call time, not read back off the mock afterwards. The loop pushes into one
   * `messages` array and hands the same reference to every call, so `mock.calls[0]` and
   * `mock.calls[1]` are the same object — comparing them proved only that an array equals itself,
   * and the comparison passed with the prefix bookkeeping deleted.
   */
  const sent: {
    messages: { role: string; content?: unknown }[];
    cachePrefixLength: number;
    sessionId: string;
  }[] = [];

  function answering(...results: object[]) {
    let i = 0;
    chatCompletion.mockImplementation(async (opts: Record<string, unknown>) => {
      sent.push(
        JSON.parse(
          JSON.stringify({
            messages: opts.messages,
            cachePrefixLength: opts.cachePrefixLength,
            sessionId: opts.sessionId,
          })
        )
      );
      return results[Math.min(i++, results.length - 1)];
    });
  }

  const HISTORY = [
    { role: "user", content: "an older question" },
    { role: "assistant", content: "an older answer" },
  ];

  beforeEach(() => {
    sent.length = 0;
    replayHistoryMock.mockResolvedValue(HISTORY);
  });

  // Both implementations outlive `vi.clearAllMocks`, which clears calls and not behaviour — a
  // later test in this file would otherwise inherit a stub answering "done" forever, and a history
  // it never asked for
  afterEach(() => {
    chatCompletion.mockReset();
    replayHistoryMock.mockImplementation(async () => []);
    buildUserContentMock.mockImplementation(async (text: string) => text);
    historyDocsMock.mockImplementation(async () => []);
  });

  const twoCalls = () =>
    answering(toolCall("add_comment", { taskKey: "BP-1", body: "x" }), { type: "text", content: "done" });

  it("is the same messages, byte for byte, on the second call as on the first", async () => {
    twoCalls();

    await turn([]);

    const prefixOf = (call: number) =>
      JSON.stringify(sent[call].messages.slice(0, sent[call].cachePrefixLength));

    expect(sent).toHaveLength(2);
    expect(sent[1].cachePrefixLength).toBe(sent[0].cachePrefixLength);
    expect(prefixOf(1)).toBe(prefixOf(0));
    // The control: the second request really had grown past the mark, so the two were not equal
    // for the trivial reason
    expect(sent[1].messages.length).toBeGreaterThan(sent[0].messages.length);
  });

  /**
   * The boundary, and the reason it is where it is. A cache write costs more than the cold prompt
   * it replaces, so a mark is only worth making where something later reads it back. The system
   * prompt and the replayed history are read by every later call of this turn AND by every turn
   * after it; this turn's own user message is read by neither once the turn answers in one call,
   * which is what an ordinary conversational turn does (BP-568 review).
   */
  it("ends at the replayed history, not at this turn's own question", async () => {
    twoCalls();

    await turn([]);

    const marked = sent[1].messages.slice(0, sent[1].cachePrefixLength);

    expect(marked.map((m) => m.role)).toEqual(["system", "user", "assistant"]);
    expect(marked[marked.length - 1].content).toBe("an older answer");
    // This turn's question, and everything the loop appended after it, sit past the mark
    expect(marked.some((m) => m.content === "trigger")).toBe(false);
    expect(marked.some((m) => m.role === "tool")).toBe(false);
    // The controls: both really were in that request, just not inside the marked prefix
    expect(sent[1].messages.some((m) => m.content === "trigger")).toBe(true);
    expect(sent[1].messages.some((m) => m.role === "tool")).toBe(true);
  });

  /**
   * A turn carrying a picture and no words puts a second system message — the "describe what you
   * see and change nothing" nudge — between the history and the user content. Both it and the
   * picture are this turn's, so both belong past the mark; a picture written into a cache that
   * nothing reads back is the most expensive mistake available here.
   *
   * Without this case the boundary is untestable in the direction that matters: with no image in
   * play, `1 + replayed.length` and `messages.length - 1` are the same number, so a whole suite
   * of turns agrees with an off-by-one.
   */
  it("leaves the image nudge, and the picture, outside the marked prefix", async () => {
    buildUserContentMock.mockResolvedValue([
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
    ]);
    answering({ type: "text", content: "a screenshot of a board" });

    await runPmTurn(db, {
      projectId: PROJECT._id,
      userMessage: "",
      triggeredByUserId: "pm-user-id",
    driver: null,
      trigger: { type: "chat" },
    });

    const request = sent[0];
    const marked = request.messages.slice(0, request.cachePrefixLength);

    expect(marked.map((m) => m.role)).toEqual(["system", "user", "assistant"]);
    // Both system messages went out; only the standing rules are inside the mark
    expect(request.messages.filter((m) => m.role === "system")).toHaveLength(2);
    expect(marked.filter((m) => m.role === "system")).toHaveLength(1);
    // The control: the picture really was in the request, just past the boundary
    expect(JSON.stringify(request.messages)).toContain("image_url");
    expect(JSON.stringify(marked)).not.toContain("image_url");
  });

  /**
   * The mark goes on from the first call, whatever the thread looks like, and that is a bet rather
   * than a certainty: a turn that answers in one call pays about 25% more for its prefix than it
   * would unmarked, while a two-call turn already saves ~30% and a six-call turn saves most of
   * five prefixes.
   *
   * An earlier version withheld the mark once the replay window had filled, reasoning that a
   * single-call turn's write would be read by the NEXT turn instead. That is wrong for a reason no
   * message count can see: an ephemeral entry lives five minutes on Anthropic and a conversation
   * is slower than that. This test exists to stop the idea coming back — a filled window must look
   * exactly like a growing one here (BP-568 review).
   */
  it("marks from the first call whether or not the replay window has filled", async () => {
    historyDocsMock.mockResolvedValue(Array.from({ length: 30 }, (_, i) => ({ content: `old ${i}` })));
    twoCalls();

    await turn([]);

    expect(sent.map((r) => r.cachePrefixLength)).toEqual([1 + HISTORY.length, 1 + HISTORY.length]);
  });

  /**
   * The key must be this board and this reader, in that order. A shape assertion alone leaves both
   * mistakes green: a constant would be one conversation for the whole instance, sending every
   * reader to an endpoint holding somebody else's prefix, and swapping the pair would be a
   * different key for the same thread every time a different board is read (BP-568 review).
   */
  it("names one conversation for every call of the turn, keyed by board and reader", async () => {
    twoCalls();

    await turn([]);

    expect(sent[0].sessionId).toBe(pmSessionId(PROJECT._id, "pm-user-id"));
    expect(sent[1].sessionId).toBe(sent[0].sessionId);
  });
});

// BP-570 review: the query caps the thread, so the replay has to be told when it did
describe("the history a turn replays", () => {
  afterEach(() => historyDocsMock.mockImplementation(async () => []));

  const docs = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `m${n - 1 - i}` }));

  it("tells the replay that older messages exist when the query returned more than it replays", async () => {
    historyDocsMock.mockResolvedValue(docs(31));
    chatCompletion.mockResolvedValue({ type: "text", content: "done" });

    await turn([]);

    const [replayDb, history, , opts] = replayHistoryMock.mock.calls.at(-1)!;
    // The turn's own organisation, which is what decides whose files the replay may read (BP-668)
    expect(replayDb).toBe(db);
    expect(history).toHaveLength(30);
    expect(opts).toEqual({ olderExist: true });
    // Newest thirty, oldest first: the extra row fetched is the one dropped
    expect((history as { content: string }[])[29].content).toBe("m30");
    expect((history as { content: string }[])[0].content).toBe("m1");
  });

  it("says nothing of older messages when the whole thread was returned", async () => {
    historyDocsMock.mockResolvedValue(docs(30));
    chatCompletion.mockResolvedValue({ type: "text", content: "done" });

    await turn([]);

    expect(replayHistoryMock.mock.calls.at(-1)![3]).toEqual({ olderExist: false });
  });
});

describe("a tool the PM runs", () => {
  it("runs under the PM agent's mark", async () => {
    const { currentGeneratedBy } = await import("@/lib/ai-generated");
    const seen: unknown[] = [];
    addCommentExecute.mockImplementation(async () => {
      seen.push(currentGeneratedBy());
      return { result: { ok: true } };
    });
    chatCompletion
      .mockResolvedValueOnce(toolCall("add_comment", { taskKey: "BP-1", body: "answer" }))
      .mockResolvedValueOnce({ type: "text", content: "done" });

    await turn([]);

    expect(seen).toEqual([{ kind: "ai", feature: "pm_agent", model: "test/model" }]);
    expect(currentGeneratedBy(), "the mark outlived the tool call").toBeUndefined();
  });
});

describe("a turn someone is watching (BP-1037)", () => {
  const watched = (onStream: (event: unknown) => void) =>
    runPmTurn(db, { projectId: PROJECT._id, userMessage: "hi", triggeredByUserId: "pm-user-id", driver: null, onStream: onStream as never });

  it("makes every call as a streamed one, and says when each begins", async () => {
    const events: unknown[] = [];
    chatCompletion
      .mockResolvedValueOnce(toolCall("add_comment", { taskKey: "BP-1", body: "answer" }))
      .mockResolvedValueOnce({ type: "text", content: "done" });

    await watched((e) => events.push(e));

    expect(chatCompletion.mock.calls.map((c) => typeof c[0].onDelta)).toEqual(["function", "function"]);
    expect(events.filter((e) => (e as { type: string }).type === "round")).toHaveLength(2);
  });

  it("passes on the model's text and the tool it is preparing, then says which tool is running", async () => {
    const events: unknown[] = [];
    chatCompletion.mockImplementationOnce(async (opts) => {
      opts.onDelta({ type: "text", text: "Adding " });
      opts.onDelta({ type: "tool", name: "add_comment" });
      return toolCall("add_comment", { taskKey: "BP-1", body: "answer" });
    });
    chatCompletion.mockResolvedValueOnce({ type: "text", content: "done" });

    await watched((e) => events.push(e));

    expect(events).toEqual([
      { type: "round" },
      { type: "delta", text: "Adding " },
      { type: "tool", tool: "add_comment", phase: "preparing" },
      { type: "tool", tool: "add_comment", phase: "running" },
      { type: "round" },
    ]);
  });

  it("is still held to its write limit and its step limit", async () => {
    chatCompletion.mockResolvedValue(toolCall("add_comment", { taskKey: "BP-1", body: "again" }));

    const result = await watched(() => {});

    expect(chatCompletion).toHaveBeenCalledTimes(15);
    expect(addCommentExecute).toHaveBeenCalledTimes(10);
    expect(result.message?.content).toMatch(/step limit/);
  });

  it("asks for no stream when nobody is watching", async () => {
    chatCompletion.mockResolvedValue({ type: "text", content: "done" });

    await turn([]);

    expect(chatCompletion.mock.calls[0][0]).not.toHaveProperty("onDelta");
  });
});
