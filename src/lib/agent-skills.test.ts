import { describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import { agentCount, chosenSkills, keepWithheld } from "./agent-skills";
import type { ScopedDb } from "./db-scope";
import { AGENT_SKILLS_MAX_BYTES } from "./skill-rules";

const [ONE, TWO] = ["6aa5093477594ac4be8677ea", "6aa5093477594ac4be8677eb"];
const sizes = new Map([[ONE, 10], [TWO, 20]]);
const aggregate = vi.fn(async ([{ $match }]: [{ $match: { _id: { $in: Types.ObjectId[] } } }, unknown]) =>
  $match._id.$in.flatMap((id) => (sizes.has(String(id)) && id instanceof Types.ObjectId ? [{ bytes: sizes.get(String(id)) }] : []))
);
const texts = new Map<string, string>();
const find = vi.fn(({ _id }: { _id: { $in: Types.ObjectId[] } }) => ({
  lean: async () => _id.$in.map((id) => ({ name: "review", description: "d", files: [{ path: "SKILL.md", text: texts.get(String(id)) ?? "Look." }] })),
}));
const choose = (raw: unknown) => chosenSkills({ Skill: { aggregate, find } } as unknown as ScopedDb, raw);

describe("choosing an agent's skills", () => {
  it("keeps the ids in the order they were given", async () => {
    expect(await choose([TWO, ONE])).toEqual({ ids: [new Types.ObjectId(TWO), new Types.ObjectId(ONE)] });
    expect(await choose([])).toEqual({ ids: [] });
  });

  it("takes as much as a claim may carry, and not a byte more", async () => {
    sizes.set(ONE, AGENT_SKILLS_MAX_BYTES - 20);
    expect(await choose([ONE, TWO])).toHaveProperty("ids");
    sizes.set(ONE, AGENT_SKILLS_MAX_BYTES + 1024 * 1024);
    expect(await choose([ONE, TWO])).toEqual({ error: "An agent's skills may take at most 4 MB. These take 5 MB." });
    sizes.set(ONE, AGENT_SKILLS_MAX_BYTES - 19);
    expect(await choose([ONE, TWO])).toHaveProperty("error");
    expect(await choose([TWO])).toHaveProperty("ids");
  });

  it("refuses one saved before a rule it breaks", async () => {
    texts.set(TWO, "---\nhooks: {}\n---\nLook.");
    expect(await choose([TWO])).toEqual({ error: "review cannot be used. SKILL.md sets up hooks on line 2." });
    texts.clear();
  });

  it.each([
    ["no list", "x", "skills must be a list of skill ids"],
    ["something else than an id", [ONE, { $ne: null }], "skills must be a list of skill ids"],
    ["an object with an id, which Mongoose takes for one", [{ id: ONE }], "skills must be a list of skill ids"],
    ["a name", ["release-notes"], "skills must be a list of skill ids"],
    ["one twice", [ONE, ONE], "A skill is chosen twice"],
    ["one twice, written otherwise", [ONE, ONE.toUpperCase()], "A skill is chosen twice"],
    ["one that is not in this library", [ONE, "6aa5093477594ac4be8677ec"], "A chosen skill is no longer in the library. Remove it."],
  ])("refuses %s", async (_what, raw, error) => {
    expect(await choose(raw)).toEqual({ error });
  });
});

it("counts the agents that have the skill, not every agent", async () => {
  const agents = [{ skills: [ONE] }, { skills: [ONE, TWO] }, { skills: [] }];
  const countDocuments = vi.fn(async (filter: { skills?: string }) => agents.filter(({ skills }) => !filter.skills || skills.includes(filter.skills)).length);
  const db = { Agent: { countDocuments } } as unknown as ScopedDb;
  expect([await agentCount(db, ONE), await agentCount(db, TWO)]).toEqual([2, 1]);
});

it("writes nothing for a run that goes without nothing", async () => {
  const updateOne = vi.fn();
  const db = { Task: { updateOne } } as unknown as ScopedDb;
  await keepWithheld(db, ONE, "run", {});
  await keepWithheld(db, ONE, "run", { skillsLeftOut: [], rulesUnsupported: false, rulesLeftOut: 0 });
  expect(updateOne).not.toHaveBeenCalled();
  await keepWithheld(db, ONE, "run", { skillsUnsupported: true });
  await keepWithheld(db, ONE, "run", { skillsLeftOut: ["beta"] });
  await keepWithheld(db, ONE, "run", { rulesUnsupported: true });
  await keepWithheld(db, ONE, "run", { rulesLeftOut: 1 });
  expect(updateOne).toHaveBeenCalledTimes(4);
});
