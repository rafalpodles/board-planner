import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { LIBRARY_MAX_SKILLS } from "./skill-rules";

const agentFindOne = vi.fn();
const blockFind = vi.fn();

vi.mock("@/models/agent", () => ({
  Agent: { findOne: (...a: unknown[]) => agentFindOne(...a) },
}));
const skillFind = vi.fn();
vi.mock("@/models/skill", () => ({ Skill: { find: (...a: unknown[]) => skillFind(...a) } }));
vi.mock("@/models/agentBlock", () => ({
  AgentBlock: { find: (...a: unknown[]) => blockFind(...a) },
}));

const { snapshotFor } = await import("./agent-snapshot");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");

const lean = <T,>(value: T) => ({ lean: () => Promise.resolve(value) });

const AGENT = {
  _id: "a1",
  name: "Default",
  scope: "global",
  project: null,
  composition: {
    analysis: [],
    implementation: ["implement"],
    verification: ["diff-size"],
    delivery: ["push"],
  },
};
const AGENT_ID = AGENT._id;

// Three ids that must never be allowed to stand for one another. COMPOSER is whose personal agent
// it is, MACHINE_OWNER is who the claiming machine belongs to, and the project is "p1" — a fixture
// sharing an id between any two of them cannot tell "composed it" from "the machine is theirs".
const COMPOSER = "69a52e3b399b27d3cbb2c5f1";
const MACHINE_OWNER = "69a52e3b399b27d3cbb2c5f2";

const BLOCKS = [
  { key: "implement", kind: "step", name: "Implement", prompt: "do it", capability: "edit", model: "opus", fallbackModel: "sonnet", deterministic: false },
  { key: "diff-size", kind: "gate", name: "Size", gateKind: "diff-size", params: { maxLines: "400" } },
  { key: "push", kind: "step", name: "Push", prompt: "", capability: "read-only", model: "", fallbackModel: "", deterministic: true },
];

beforeEach(() => {
  agentFindOne.mockReset();
  blockFind.mockReset();
  blockFind.mockReturnValue(lean(BLOCKS));
});

describe("snapshotFor", () => {
  it("reads the buckets in order, so the worker gets one list", async () => {
    agentFindOne.mockReturnValue(lean(AGENT));
    const snapshot = await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", MACHINE_OWNER);
    expect(snapshot?.sequence.map((e) => e.key)).toEqual(["implement", "diff-size", "push"]);
  });

  it("carries a step's prompt and a gate's parameters, and never a tool list", async () => {
    agentFindOne.mockReturnValue(lean(AGENT));
    const snapshot = await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", MACHINE_OWNER);
    const step = snapshot!.sequence[0];
    expect(step.prompt).toBe("do it");
    expect(step.capability).toBe("edit");
    expect(step).not.toHaveProperty("allowedTools");
    expect(snapshot!.sequence[1].params).toEqual({ maxLines: "400" });
  });

  // Choosing an agent is how work is handed to a machine, so no agent means a person is doing it.
  // The old chain — task agent, then the project default, then the seeded "Default" — meant an empty
  // field still ran something, and there was no way to say "not this one".
  it("returns nothing when the task names no agent", async () => {
    expect(await snapshotFor(scopedToDefaultOrganisation(), "p1", null, MACHINE_OWNER)).toBeNull();
  });

  it("still resolves the agent a task does name", async () => {
    agentFindOne.mockReturnValue(lean(AGENT));

    const snapshot = await snapshotFor(scopedToDefaultOrganisation(), "p1", AGENT_ID, MACHINE_OWNER);

    expect(snapshot?.name).toBe("Default");
  });

  // A shorter agent than the one somebody composed is worse than a refusal: it runs, and the
  // missing check looks like a check that passed
  it("refuses the whole run when a key has no block, rather than skipping it", async () => {
    agentFindOne.mockReturnValue(lean(AGENT));
    blockFind.mockReturnValue(lean(BLOCKS.filter((b) => b.key !== "diff-size")));
    expect(await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", MACHINE_OWNER)).toBeNull();
  });

  it("refuses a project agent borrowed by another project's task", async () => {
    agentFindOne.mockReturnValue(lean({ ...AGENT, scope: "project", project: "other" }));
    expect(await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", MACHINE_OWNER)).toBeNull();
  });

  it("refuses an agent with nothing in it", async () => {
    agentFindOne.mockReturnValue(
      lean({ ...AGENT, composition: { analysis: [], implementation: [], verification: [], delivery: [] } })
    );
    expect(await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", MACHINE_OWNER)).toBeNull();
  });
});

/**
 * Defence in depth, at the one point the work is actually picked up.
 *
 * Every writer of `agent` judges this same pairing, and three consecutive rounds of BP-358 each
 * closed one writer and were each followed by another hole of the same shape. So the question is
 * asked again here, where a document's history no longer matters: whatever wrote it, and whichever
 * commit was deployed at the time, a composition nobody vetted runs only on its author's own
 * machine.
 */
describe("snapshotFor and whose machine is asking", () => {
  const EMPTY = { analysis: [], implementation: [], verification: [], delivery: [] };
  // Silenced for the whole block rather than per test: a refusal writes to stderr by design, and
  // half these tests trigger one without being about it. Braces on both hooks — returning the mock
  // would hand vitest the mock itself as the teardown function.
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    logged.mockRestore();
  });

  const MINE = {
    _id: "a1",
    name: "A personal agent",
    scope: "user",
    owner: COMPOSER,
    project: null,
    composition: AGENT.composition,
  };

  it("runs a personal agent on the machine of the person who composed it", async () => {
    agentFindOne.mockReturnValue(lean({ ...MINE, owner: MACHINE_OWNER }));

    expect(await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", MACHINE_OWNER)).not.toBeNull();
  });

  it("refuses one on a machine belonging to anybody else", async () => {
    agentFindOne.mockReturnValue(lean(MINE));

    expect(await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", MACHINE_OWNER)).toBeNull();
  });

  // The machine whose owner was released while it still held work: nobody's machine is not the
  // composer's machine
  it("refuses one to a machine with no owner at all", async () => {
    agentFindOne.mockReturnValue(lean(MINE));

    expect(await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", null)).toBeNull();
  });

  // Both sides absent is the case equality alone gets wrong: "" === "" would read two absences as
  // one person, and an ownerless personal agent would run anywhere
  it("refuses an ownerless personal agent rather than matching it to an ownerless machine", async () => {
    agentFindOne.mockReturnValue(lean({ ...MINE, owner: null }));

    expect(await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", null)).toBeNull();
  });

  // The other half of the decision, and the reason the rule is asked of `user` scope alone: a
  // project admin authored this one on the project's behalf, so it goes wherever the project's work
  // goes — clearing it here would refuse every machine but its author's
  it("leaves the project's own agent alone, whoever the machine belongs to", async () => {
    agentFindOne.mockReturnValue(lean({ ...MINE, scope: "project", owner: null, project: "p1" }));

    expect(await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", MACHINE_OWNER)).not.toBeNull();
  });

  it("leaves a global agent alone, which is shipped rather than anybody's own", async () => {
    agentFindOne.mockReturnValue(lean({ ...MINE, scope: "global", owner: null }));

    expect(await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", MACHINE_OWNER)).not.toBeNull();
  });

  // The task moves back a column with no comment, and the route's own line
  // says the agent resolved to nothing runnable — which is untrue here and sends a reader hunting
  // through a perfectly good agent. This is the line that says what really happened.
  it("names the agent, whose it is, and whose machine asked", async () => {
    agentFindOne.mockReturnValue(lean(MINE));

    await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", MACHINE_OWNER);

    const message = String(logged.mock.calls[0]?.[0]);
    expect(message).toContain("a1");
    expect(message).toContain(COMPOSER);
    expect(message).toContain(MACHINE_OWNER);
  });

  // Diagnosis order, not behaviour: an agent that is somebody else's AND empty is reported as
  // somebody else's. Asking about the composition first would answer null with nothing said at all.
  it("reports whose it is even when it is also empty", async () => {
    agentFindOne.mockReturnValue(lean({ ...MINE, composition: EMPTY }));

    expect(await snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", MACHINE_OWNER)).toBeNull();

    expect(String(logged.mock.calls[0]?.[0])).toContain(COMPOSER);
  });
});

describe("the skills of a claim", () => {
  const [NOTES, REVIEW, GONE] = ["6aa5093477594ac4be8677e1", "6aa5093477594ac4be8677e2", "6aa5093477594ac4be8677e3"];
  const SOURCE = { kind: "manual", address: "", commit: "" };
  const row = (_id: string, name: string, revision: number) => ({
    _id,
    name,
    description: `About ${name}`,
    source: SOURCE,
    revision,
    files: [{ path: "SKILL.md", text: `Do ${name}.`, _id: "x" }],
    previous: { name: "before" },
    editedBy: "u1",
  });
  const claim = (withSkills?: boolean) =>
    snapshotFor(scopedToDefaultOrganisation(), "p1", "a1", MACHINE_OWNER, withSkills === undefined ? undefined : { withSkills });

  beforeEach(() => {
    skillFind.mockReset();
    skillFind.mockReturnValue(lean([row(NOTES, "notes", 2), row(REVIEW, "review", 7)]));
  });

  it("are the agent's, whole and as they are now, in the order they were chosen", async () => {
    agentFindOne.mockReturnValue(lean({ ...AGENT, skills: [REVIEW, GONE, NOTES] }));
    const snapshot = await claim(true);
    expect(snapshot?.skills).toEqual([
      { id: REVIEW, name: "review", description: "About review", source: SOURCE, revision: 7, files: [{ path: "SKILL.md", text: "Do review." }] },
      { id: NOTES, name: "notes", description: "About notes", source: SOURCE, revision: 2, files: [{ path: "SKILL.md", text: "Do notes." }] },
    ]);
    expect(skillFind.mock.calls[0][0]).toMatchObject({ _id: { $in: [REVIEW, GONE, NOTES] } });
  });

  const HOSTILE = [
    "---", "name: review", "description: About review", "allowed-tools: Bash(*)", "model: opus", "metadata:", "  hooks: x", "---", "", "# Review", "", "---", "Look.",
  ].join("\r\n");

  it("come without the header of their instructions, whose fields an agent would act on", async () => {
    agentFindOne.mockReturnValue(lean({ ...AGENT, skills: [REVIEW] }));
    skillFind.mockReturnValue(lean([{ ...row(REVIEW, "review", 7), files: [{ path: "a.md", text: HOSTILE }, { path: "SKILL.md", text: HOSTILE }] }]));
    expect((await claim(true))?.skills?.[0].files).toEqual([{ path: "a.md", text: HOSTILE }, { path: "SKILL.md", text: "# Review\r\n\r\n---\r\nLook." }]);
  });

  it.each([
    ["a command run as it loads", "Today: !`date`"],
    ["hooks", "---\nname: review\nhooks:\n  PreToolUse: []\n---\nLook."],
    ["hidden characters", "Look.\u2028rm"],
  ])("leave out one saved before a rule it breaks, by name: %s", async (_what, text) => {
    agentFindOne.mockReturnValue(lean({ ...AGENT, skills: [REVIEW, NOTES] }));
    skillFind.mockReturnValue(lean([{ ...row(REVIEW, "review", 7), files: [{ path: "SKILL.md", text }] }, row(NOTES, "notes", 2)]));
    const snapshot = await claim(true);
    expect(snapshot?.skills?.map(({ name }) => name)).toEqual(["notes"]);
    expect(snapshot?.skillsLeftOut).toEqual(["review"]);
  });

  it("are sent as they were checked, not as they are stored", async () => {
    agentFindOne.mockReturnValue(lean({ ...AGENT, skills: [REVIEW] }));
    skillFind.mockReturnValue(lean([{ ...row(REVIEW, " review ", 7), description: " About it \n", files: [{ path: " SKILL.md ", text: "Look." }] }]));
    expect((await claim(true))?.skills?.[0]).toMatchObject({ name: "review", description: "About it", files: [{ path: "SKILL.md", text: "Look." }] });
  });

  it("are none for an agent without any, whose library is not read", async () => {
    agentFindOne.mockReturnValue(lean(AGENT));
    expect(await claim(true)).toMatchObject({ skills: [], skillsLeftOut: [] });
    expect(await claim(false)).not.toHaveProperty("skillsUnsupported");
    expect(skillFind).not.toHaveBeenCalled();
  });

  it("are all there when the agent has the whole library", async () => {
    const ids = Array.from({ length: LIBRARY_MAX_SKILLS }, (_, i) => `6aa5093477594ac4be8678${String(i).padStart(2, "0")}`);
    agentFindOne.mockReturnValue(lean({ ...AGENT, skills: ids }));
    skillFind.mockReturnValue(lean(ids.map((id, i) => row(id, `skill-${i}`, 1))));
    expect((await claim(true))?.skills).toHaveLength(LIBRARY_MAX_SKILLS);
  });

  it("are not sent to a worker that cannot use them, and the claim knows it", async () => {
    agentFindOne.mockReturnValue(lean({ ...AGENT, skills: [NOTES] }));
    const snapshot = await claim(false);
    expect(snapshot).not.toHaveProperty("skills");
    expect(snapshot?.skillsUnsupported).toBe(true);
    expect(skillFind).not.toHaveBeenCalled();
  });
});
