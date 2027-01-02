import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import mongoose, { Types } from "mongoose";

// What mongod sends, which no double of it can tell. The unit job has no mongod:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/skills.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI?.replace(/\/([^/?]*)(\?|$)/, "/skills_integration$2");

const TEXT = "instructions-nobody-asked-for ż ";
const OLDER = "the-version-before ";

describe.skipIf(!uri)("the library of skills, on a real database (BP-1334)", () => {
  let db: import("./db-scope").ScopedDb;
  let skills: typeof import("./skills");
  const sent: string[] = [];

  beforeAll(async () => {
    await mongoose.connect(uri!, { monitorCommands: true });
    await mongoose.connection.dropDatabase();
    mongoose.connection.getClient().on("commandSucceeded", ({ reply }) => void sent.push(JSON.stringify(reply) ?? ""));
    db = (await import("./db-scope")).scoped(new Types.ObjectId());
    skills = await import("./skills");
    for (const name of ["one", "two"]) {
      const draft = (text: string) => ({ name, description: "d", files: [{ path: "SKILL.md", text }, { path: "more.md", text }] });
      const made = await skills.createSkill(db, new Types.ObjectId(), draft(OLDER));
      if (!made.ok) throw new Error(made.error);
      await skills.updateSkill(db, String(made.skill._id), new Types.ObjectId(), 1, draft(TEXT));
    }
  });
  beforeEach(() => void (sent.length = 0));
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const saw = (text: string) => sent.some((reply) => reply.includes(text.trim()));

  it("is listed with names and sizes, and no file's text leaves the database", async () => {
    const list = await skills.listSkills(db);
    const bytes = Buffer.byteLength(TEXT);
    expect(list.map(({ name, files }) => [name, files])).toEqual(
      ["one", "two"].map((name) => [name, [{ path: "SKILL.md", bytes }, { path: "more.md", bytes }]])
    );
    expect(sent.length).toBeGreaterThan(0);
    expect([saw(TEXT), saw(OLDER)]).toEqual([false, false]);
  });

  it("is counted without any text", async () => {
    expect(await skills.libraryUse(db)).toMatchObject({ skills: 2, bytes: 4 * Buffer.byteLength(TEXT) });
    expect([saw(TEXT), saw(OLDER)]).toEqual([false, false]);
  });

  it("is checked for updates without the versions before", async () => {
    await db.Skill.updateMany({}, { $set: { source: { kind: "github", address: "https://github.com/acme/skills", ref: "main", commit: "a".repeat(40) } } });
    expect(await skills.installedSkills(db)).toHaveLength(2);
    expect([saw(TEXT), saw(OLDER)]).toEqual([true, false]);
  });
});
