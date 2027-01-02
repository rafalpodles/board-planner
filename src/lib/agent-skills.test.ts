import { describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import { chosenSkills } from "./agent-skills";
import type { ScopedDb } from "./db-scope";

const [ONE, TWO] = ["6aa5093477594ac4be8677ea", "6aa5093477594ac4be8677eb"];
const countDocuments = vi.fn(async ({ _id }: { _id: { $in: string[] } }) => _id.$in.filter((id) => [ONE, TWO].includes(id)).length);
const choose = (raw: unknown) => chosenSkills({ Skill: { countDocuments } } as unknown as ScopedDb, raw);

describe("choosing an agent's skills", () => {
  it("keeps the ids in the order they were given", async () => {
    expect(await choose([TWO, ONE])).toEqual({ ids: [new Types.ObjectId(TWO), new Types.ObjectId(ONE)] });
    expect(await choose([])).toEqual({ ids: [] });
  });

  it.each([
    ["no list", "x", "skills must be a list of skill ids"],
    ["something else than an id", [ONE, { $ne: null }], "skills must be a list of skill ids"],
    ["a name", ["release-notes"], "skills must be a list of skill ids"],
    ["one twice", [ONE, ONE], "A skill is chosen twice"],
    ["one twice, written otherwise", [ONE, ONE.toUpperCase()], "A skill is chosen twice"],
    ["one that is not in this library", [ONE, "6aa5093477594ac4be8677ec"], "A chosen skill is no longer in the library. Remove it."],
  ])("refuses %s", async (_what, raw, error) => {
    expect(await choose(raw)).toEqual({ error });
  });
});
