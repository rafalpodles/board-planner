import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose, { Types } from "mongoose";
import { BOARD_RULES_MAX } from "./board-rule-text";
import { eraseReferencesTo, findOrphanReferences } from "./account-erasure";
import { addBoardRule, boardRules, changeBoardRule, removeBoardRule, rulesWithWorkers } from "./board-rules";
import { scoped, type ScopedDb } from "./db-scope";

vi.mock("@/lib/db", () => ({ connectDB: vi.fn() }));

// Two people at once is mongod's to settle, which no double of it can show. The unit job has none:
// MONGODB_INTEGRATION_URI=mongodb://127.0.0.1:27017/db_integration npx vitest run src/lib/board-rules.integration.test.ts
const uri = process.env.MONGODB_INTEGRATION_URI;

describe.skipIf(!uri)("a board's rules, on a real database (BP-1277)", () => {
  let db: ScopedDb;
  let board: string;
  let anna: Types.ObjectId;
  let ben: Types.ObjectId;

  beforeAll(async () => void (await mongoose.connect(uri!)));
  beforeEach(async () => {
    db = scoped(new Types.ObjectId());
    const person = async (fullName: string) =>
      (await db.User.create({ username: `${fullName.toLowerCase()}-${new Types.ObjectId()}`, fullName, password: "not-a-hash" } as never))._id as Types.ObjectId;
    [anna, ben] = [await person("Anna"), await person("Ben")];
    board = String((await db.Project.create({ name: "Board", key: "AB", owner: anna } as never))._id);
  });
  afterAll(async () => void (await mongoose.disconnect()));

  const texts = async () => (await boardRules(db, board))!.map(({ text }) => text);
  const add = (text: string, by = anna) => addBoardRule(db, board, by, text);
  it("come with whether the workers that serve this board are too old to be told them", async () => {
    const remote = "https://github.com/acme/shop.git";
    const machine = (over: object) =>
      db.Worker.create({ name: String(new Types.ObjectId()), protocolVersion: 1, credentialHash: String(new Types.ObjectId()), owner: anna, enabled: true, lastSeenAt: new Date(), repos: [{ remote, path: "/x" }], ...over } as never);
    const outdated = async () => (await rulesWithWorkers(db, board, [])).outdatedWorkers;
    await db.User.updateOne({ _id: anna }, { $set: { role: "admin" } });
    await machine({});
    expect(await outdated()).toBeNull();
    await db.Project.updateOne({ _id: board }, { $set: { repositoryUrl: "https://github.com/acme/shop", "worker.enabled": true } });
    expect(await outdated()).toBe("all");
    for (const worker of [{ "worker.enabled": false }, { "worker.enabled": true, "worker.lockedByInstance": true }]) {
      await db.Project.updateOne({ _id: board }, { $set: worker });
      expect(await outdated()).toBeNull();
    }
    await db.Project.updateOne({ _id: board }, { $set: { "worker.lockedByInstance": false } });
    await machine({ capabilities: ["board-rules"] });
    expect(await outdated()).toBe("some");
    await machine({ owner: ben });
    expect(await outdated()).toBe("some");
    await db.Worker.deleteOne({ owner: anna, capabilities: { $ne: "board-rules" } });
    expect(await outdated()).toBeNull();
    await db.User.updateOne({ _id: ben }, { $set: { role: "admin" } });
    expect(await outdated()).toBe("some");
    await db.User.updateOne({ _id: ben }, { $set: { deactivatedAt: new Date() } });
    expect(await outdated()).toBeNull();
    await db.User.updateOne({ _id: ben }, { $set: { deactivatedAt: null } });
    await db.Worker.updateMany({ capabilities: { $ne: "board-rules" } }, { $set: { lastSeenAt: new Date(Date.now() - 8 * 86_400_000) } });
    expect(await outdated()).toBeNull();
  });

  const fill = async (count: number) => {
    for (let n = 1; n <= count; n++) await add(`rule ${n}`);
  };

  it("keeps who wrote each and when, oldest first, and none on a board without any", async () => {
    expect(await boardRules(db, board)).toEqual([]);
    await add("One.");
    await add("Two.", ben);
    const rules = (await boardRules(db, board))!;
    expect(rules.map(({ text, author, editedBy }) => [text, author?.fullName, editedBy])).toEqual([["One.", "Anna", null], ["Two.", "Ben", null]]);
    expect(Date.parse(rules[0].createdAt)).toBeGreaterThan(Date.now() - 60_000);
    expect(Object.keys(rules[0].author!).sort()).toEqual(["fullName", "username"]);
  });

  it("are not part of the board when it is read for something else", async () => {
    await add("One.");
    expect(await db.Project.findById(board).lean()).not.toHaveProperty("boardRules");
  });

  it("loses nothing when many are added at once", async () => {
    await Promise.all(Array.from({ length: 12 }, (_, n) => add(`rule ${n}`, n % 2 ? anna : ben)));
    expect((await texts()).sort()).toEqual(Array.from({ length: 12 }, (_, n) => `rule ${n}`).sort());
  });

  it("takes forty and refuses the next with the reason, two at once included", async () => {
    await fill(BOARD_RULES_MAX - 1);
    const both = await Promise.all([add("last a"), add("last b")]);
    expect(both.filter(({ ok }) => ok)).toHaveLength(1);
    expect(both.find(({ ok }) => !ok)).toEqual({ ok: false, status: 409, error: "A board may have at most 40 rules. Remove one first." });
    expect(await texts()).toHaveLength(BOARD_RULES_MAX);
    await removeBoardRule(db, board, (await boardRules(db, board))![0]._id, "rule 1");
    expect((await add("room again")).ok).toBe(true);
  });

  it("has a rule once, two people adding the same one at once included", async () => {
    const both = await Promise.all([add("Same."), add("Same.", ben)]);
    expect(both.map(({ ok }) => ok).sort()).toEqual([false, true]);
    expect(both.find(({ ok }) => !ok)).toMatchObject({ status: 409, error: "This board already has this rule" });
    expect(await texts()).toEqual(["Same."]);
  });

  it("changes one rule and no other, and says who did", async () => {
    await fill(3);
    const second = (await boardRules(db, board))![1]._id;
    expect(await changeBoardRule(db, board, second, ben, "rule 2", "Better.")).toMatchObject({ ok: true, changed: "rule 2 → Better." });
    const rules = (await boardRules(db, board))!;
    expect(rules.map(({ text }) => text)).toEqual(["rule 1", "Better.", "rule 3"]);
    expect(rules.map(({ author, editedBy }) => [author?.fullName, editedBy?.fullName])).toEqual([["Anna", undefined], ["Anna", "Ben"], ["Anna", undefined]]);
  });

  it("keeps a change and an addition made at the same moment", async () => {
    await fill(1);
    const [{ _id }] = (await boardRules(db, board))!;
    await Promise.all([changeBoardRule(db, board, _id, ben, "rule 1", "Better."), add("New."), add("Newer.", ben)]);
    expect((await texts()).sort()).toEqual(["Better.", "New.", "Newer."]);
  });

  it("does not write over what somebody else changed or removed since it was opened", async () => {
    await fill(2);
    const [one, two] = (await boardRules(db, board))!;
    await changeBoardRule(db, board, one._id, ben, "rule 1", "Ben's.");
    expect(await changeBoardRule(db, board, one._id, anna, "rule 1", "Anna's.")).toMatchObject({ status: 409, error: "Somebody else changed this rule. Open it again." });
    expect(await changeBoardRule(db, board, two._id, anna, "rule 2", "Ben's.")).toMatchObject({ status: 409, error: "This board already has this rule" });
    expect(await removeBoardRule(db, board, one._id, "rule 1")).toMatchObject({ status: 409, error: "Somebody else changed this rule. Open it again." });
    expect(await removeBoardRule(db, board, two._id, "rule 2")).toMatchObject({ ok: true, changed: "rule 2" });
    expect(await changeBoardRule(db, board, two._id, anna, "rule 2", "x")).toMatchObject({ status: 404, error: "Somebody else removed this rule." });
    expect(await removeBoardRule(db, board, two._id, "rule 2")).toMatchObject({ status: 404 });
    expect(await texts()).toEqual(["Ben's."]);
  });

  it("is nobody else's board's, nor another organisation's", async () => {
    await add("Ours.");
    const [{ _id }] = (await boardRules(db, board))!;
    const other = String((await db.Project.create({ name: "Other", key: "OT", owner: anna } as never))._id);
    expect(await removeBoardRule(db, other, _id, "Ours.")).toMatchObject({ status: 404 });
    const stranger = scoped(new Types.ObjectId());
    expect(await boardRules(stranger, board)).toBeNull();
    for (const done of [await addBoardRule(stranger, board, anna, "x"), await changeBoardRule(stranger, board, _id, anna, "Ours.", "x"), await removeBoardRule(stranger, board, _id, "Ours.")]) {
      expect(done).toEqual({ ok: false, status: 404, error: "Project not found" });
    }
    expect(await texts()).toEqual(["Ours."]);
  });

  it("outlives the account of who wrote it", async () => {
    await add("One.", ben);
    await db.User.deleteOne({ _id: ben });
    expect((await boardRules(db, board))![0]).toMatchObject({ text: "One.", author: null });
  });

  it("forgets who wrote and who changed it when their account is erased, and nobody else", async () => {
    await add("One.", ben);
    await add("Two.");
    const [, two] = (await boardRules(db, board))!;
    await changeBoardRule(db, board, two._id, ben, "Two.", "Better.");
    expect((await findOrphanReferences(db)).ids).toEqual([]);
    await db.User.deleteOne({ _id: ben });
    expect((await findOrphanReferences(db)).bySource).toEqual({ "Project.boardRules.author": 1, "Project.boardRules.editedBy": 1 });
    await eraseReferencesTo(db, String(ben));
    const stored = (await db.Project.findById(board, "boardRules").lean())!.boardRules!;
    expect(stored.map(({ text, author, editedBy }) => [text, author && String(author), editedBy])).toEqual([["One.", null, null], ["Better.", String(anna), null]]);
  });

  it("is marked when it breaks a check made after it was saved", async () => {
    await add("One.");
    await db.Project.updateOne({ _id: board }, { $set: { "boardRules.0.text": "One\u202E." } });
    expect((await boardRules(db, board))![0].unusable).toBe("The rule has hidden characters. Type it again.");
  });
});
