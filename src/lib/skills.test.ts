import { beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "mongoose";
import type { ScopedDb } from "./db-scope";
import type { ISkill } from "@/types";
import { AGENT_SKILLS_MAX_BYTES, LIBRARY_MAX_SKILLS, SKILL_FILE_MAX_BYTES, textBytes, type SkillDraft } from "./skill-rules";
import { createSkill, deleteSkill, findSkill, installedSkills, listSkills, restoreSkill, toApiSkill, updateSkill } from "./skills";

const ANNA = new Types.ObjectId();
const BEN = new Types.ObjectId();
const KB = 1024;
const MB = 1024 * KB;

type Filter = { _id?: unknown; revision?: number };

let store: ISkill[];
let agents: { name: string; scope: string; owner: { _id: Types.ObjectId; username: string } | null; skills: unknown[] }[];
// When set, every count waits until this many are asking, so each save passes its first check together
let barrier: { size: number; waiting: (() => void)[] } | null;

async function meet() {
  if (!barrier) return;
  const held = barrier;
  await new Promise<void>((go) => {
    held.waiting.push(go);
    if (held.waiting.length === held.size) {
      barrier = null;
      held.waiting.forEach((release) => release());
    }
  });
}

const read = vi.fn();
const fits = (row: ISkill, filter: Filter) =>
  (filter._id === undefined || String(row._id) === String(filter._id)) &&
  (filter.revision === undefined || row.revision === filter.revision);
const lean = (value: unknown) => ({ lean: async () => (value ? { ...(value as object) } : null) });

const db = {
  Skill: {
    async aggregate() {
      await meet();
      return [...store]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((row) => ({ ...row, files: row.files.map(({ path, text }) => ({ path, bytes: textBytes(text) })) }));
    },
    async create(doc: Omit<ISkill, "_id">) {
      if (store.some((row) => row.name === doc.name)) throw Object.assign(new Error("dup"), { code: 11000 });
      const row = { ...doc, previous: null, _id: new Types.ObjectId() } as ISkill;
      store.push(row);
      return { toObject: () => ({ ...row }) };
    },
    find: ({ "source.kind": kind }: { "source.kind": string }) => ({
      select: (fields: string) => ({
        sort: () => ({ lean: async () => store.filter((row) => row.source.kind === kind).map((row) => (fields === "-previous" ? { ...row, previous: undefined } : row)) }),
      }),
    }),
    findOne: (filter: Filter, fields?: string) => (fields && read(String(filter._id)), lean(store.find((row) => fits(row, filter)))),
    findOneAndUpdate(filter: Filter, { $set }: { $set: Partial<ISkill> }) {
      const row = store.find((candidate) => fits(candidate, filter));
      if (row) Object.assign(row, $set);
      return lean(row);
    },
    async updateOne(filter: Filter, { $set }: { $set: Partial<ISkill> }) {
      Object.assign(store.find((row) => fits(row, filter)) ?? {}, $set);
    },
    async deleteOne(filter: Filter) {
      store = store.filter((row) => !fits(row, filter));
    },
    findOneAndDelete(filter: Filter) {
      const row = store.find((candidate) => fits(candidate, filter));
      store = store.filter((candidate) => candidate !== row);
      return lean(row);
    },
  },
  Agent: {
    find: ({ skills }: { skills: string }) => {
      const found = { sort: () => found, populate: () => found, lean: async () => agents.filter((agent) => agent.skills.map(String).includes(skills)) };
      return found;
    },
  },
  User: {
    find: () => ({ select: () => ({ lean: async () => [{ _id: ANNA, username: "anna", fullName: "Anna" }] }) }),
  },
} as unknown as ScopedDb;

const draft = (name: string, bytes = 10, description = "d"): SkillDraft => {
  const files = [];
  for (let left = bytes, at = 0; left > 0; left -= SKILL_FILE_MAX_BYTES, at++) {
    files.push({ path: at === 0 ? "SKILL.md" : `f${at}.md`, text: "x".repeat(Math.min(left, SKILL_FILE_MAX_BYTES)) });
  }
  return { name, description, files };
};
const create = (name: string, bytes?: number) => createSkill(db, ANNA, draft(name, bytes));
const stored = () => store.reduce((sum, row) => sum + row.files.reduce((total, file) => total + textBytes(file.text), 0), 0);

beforeEach(() => {
  store = [];
  agents = [];
  barrier = null;
});

describe("adding a skill", () => {
  it("keeps who wrote it, when, and that it was written here", async () => {
    const written = await create("one");
    expect(written).toMatchObject({ ok: true, changes: ["1 file, 10 B"] });
    expect(store[0]).toMatchObject({ name: "one", revision: 1, editedBy: ANNA, previous: null, source: { kind: "manual", address: "", commit: "" } });
    expect(store[0].editedAt).toBeInstanceOf(Date);
  });

  it("refuses a second skill of one name", async () => {
    await create("one");
    expect(await create("one")).toMatchObject({ ok: false, status: 409, error: "There is already a skill called one" });
  });

  it("refuses the thirty-first skill", async () => {
    for (let i = 0; i < LIBRARY_MAX_SKILLS; i++) expect((await create(`s${i}`)).ok).toBe(true);
    expect(await create("more")).toMatchObject({ ok: false, status: 400, error: "The library may hold at most 30 skills" });
    expect(store).toHaveLength(LIBRARY_MAX_SKILLS);
  });

  it("refuses what would take the library past 10 MB", async () => {
    for (let i = 0; i < 5; i++) expect((await create(`s${i}`, 2 * MB)).ok).toBe(true);
    expect(await create("more", 1)).toMatchObject({ ok: false, error: expect.stringMatching(/at most 10 MB/) });
  });

  it("never leaves the library past 10 MB, however many are saved at once", async () => {
    for (let i = 0; i < 4; i++) await create(`s${i}`, 2 * MB);
    barrier = { size: 4, waiting: [] };
    const results = await Promise.all(["a", "b", "c", "d"].map((name) => create(name, 1.5 * MB)));
    expect(results.filter((result) => result.ok).length).toBeLessThanOrEqual(1);
    expect(stored()).toBeLessThanOrEqual(10 * MB);
  });
});

describe("changing a skill", () => {
  const first = async (bytes?: number) => {
    const written = await create("one", bytes);
    if (!written.ok) throw new Error(written.error);
    return String(written.skill._id);
  };
  const update = (id: string, revision: number, next: SkillDraft) => updateSkill(db, id, BEN, revision, next);

  it("keeps exactly one previous version, whole", async () => {
    const id = await first();
    await update(id, 1, draft("one", 20));
    expect(await update(id, 2, draft("two", 30))).toMatchObject({ ok: true, changes: ["Renamed from one", "SKILL.md changed"] });
    expect(store[0]).toMatchObject({ name: "two", revision: 3, editedBy: BEN });
    expect(store[0].previous).toMatchObject({ name: "one", revision: 2, editedBy: BEN, files: draft("one", 20).files });
    expect(store[0].previous).not.toHaveProperty("previous");
  });

  it("says which files were added, changed and removed", async () => {
    const id = await first(300 * KB);
    const next = { name: "one", description: "new", files: [{ path: "SKILL.md", text: "other" }, { path: "extra.md", text: "" }] };
    expect(await update(id, 1, next)).toMatchObject({ changes: ["Description changed", "SKILL.md changed", "extra.md added", "f1.md removed"] });
  });

  it("names ten files of a large change and counts the others", async () => {
    const id = await first();
    const files = Array.from({ length: 80 }, (_, i) => ({ path: i === 0 ? "SKILL.md" : `f${i}.md`, text: "other" }));
    const written = await update(id, 1, { ...draft("one"), files });
    expect(written).toMatchObject({ ok: true });
    const changes = written.ok ? written.changes : [];
    expect([changes.length, changes[0], changes[9], changes[10]]).toEqual([11, "SKILL.md changed", "f9.md added", "70 more files"]);
  });

  it("does not count a save that changes nothing, so the previous version stays", async () => {
    const id = await first();
    await update(id, 1, draft("one", 20));
    expect(await update(id, 2, draft("one", 20))).toMatchObject({ ok: true, changes: [] });
    expect(store[0]).toMatchObject({ revision: 2, previous: { revision: 1 } });
  });

  it("refuses an edit made on an older version", async () => {
    const id = await first();
    await update(id, 1, draft("one", 20));
    expect(await update(id, 1, draft("one", 30))).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/Copy your text/) });
    expect(stored()).toBe(20);
  });

  it("lets one of two simultaneous edits through", async () => {
    const id = await first();
    barrier = { size: 2, waiting: [] };
    const results = await Promise.all([update(id, 1, draft("one", 20)), update(id, 1, draft("one", 30))]);
    expect(results.map((result) => (result.ok ? 200 : result.status)).sort()).toEqual([200, 409]);
    expect(store[0].revision).toBe(2);
  });

  it("stops following GitHub once edited here, and not by a save that changes nothing", async () => {
    const source = { kind: "github" as const, address: "https://github.com/o/r/tree/main/s", commit: "abc" };
    const written = await createSkill(db, ANNA, draft("one"), source);
    if (!written.ok) throw new Error(written.error);
    const id = String(written.skill._id);
    expect(await update(id, 1, draft("one"))).toMatchObject({ changes: [] });
    expect(store[0].source).toEqual(source);
    await update(id, 1, draft("one", 20));
    expect(store[0].source.kind).toBe("manual");
    expect(store[0].previous?.source).toEqual(source);
  });

  it("counts a move to another branch of the same address as a change", async () => {
    const source = { kind: "github" as const, address: "https://github.com/o/r", ref: "main", path: "s", commit: "abc" };
    const written = await createSkill(db, ANNA, draft("one"), source);
    if (!written.ok) throw new Error(written.error);
    const again = (next: typeof source) => updateSkill(db, String(written.skill._id), BEN, 1, draft("one"), next);
    expect(await again({ ...source })).toMatchObject({ changes: [] });
    expect(await again({ ...source, ref: "feat/x" })).toMatchObject({ skill: { revision: 2, source: { ref: "feat/x" } } });
  });

  it("refuses another skill's name", async () => {
    const id = await first();
    await create("two");
    expect(await update(id, 1, draft("two"))).toMatchObject({ ok: false, status: 409 });
  });

  const fill = async (count: number, bytes: number) => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const written = await create(`s${i}`, bytes);
      if (!written.ok) throw new Error(written.error);
      ids.push(String(written.skill._id));
    }
    return ids;
  };

  it("puts the old version back when edits saved together pass 10 MB", async () => {
    const ids = await fill(6, 1.6 * MB);
    barrier = { size: 2, waiting: [] };
    const results = await Promise.all([0, 1].map((i) => update(ids[i], 1, draft(`s${i}`, 1.9 * MB, "grown"))));
    expect(stored()).toBeLessThanOrEqual(10 * MB);
    const refused = results.flatMap((result, i) => (result.ok ? [] : [i]));
    expect(refused.length).toBeGreaterThan(0);
    for (const i of refused) {
      expect(results[i]).toMatchObject({ status: 400, error: expect.stringMatching(/at most 10 MB/) });
      expect(store[i]).toMatchObject({ description: "d", revision: 1, editedBy: ANNA, previous: null, files: draft("x", 1.6 * MB).files });
    }
  });

  it("lets a library that is over the limit shrink, and not grow", async () => {
    const ids = await fill(5, 2 * MB);
    store.push({ ...store[0], _id: new Types.ObjectId(), name: "over" });
    expect(await update(ids[1], 1, draft("s1", 2 * MB - 1))).toMatchObject({ ok: true });
    expect(await update(ids[1], 2, draft("s1", 2 * MB))).toMatchObject({ ok: false });
  });
});

describe("bringing the previous version back", () => {
  const GITHUB = { kind: "github", address: "https://github.com/acme/skills", ref: "main", path: "one", commit: "a".repeat(40) } as const;
  const NEWER = { ...GITHUB, commit: "b".repeat(40) };
  const start = async () => {
    const written = await createSkill(db, ANNA, draft("one", 10), GITHUB);
    if (!written.ok) throw new Error(written.error);
    return String(written.skill._id);
  };

  it("puts back the text with the source it had, and keeps the other so it can be undone", async () => {
    const id = await start();
    await updateSkill(db, id, ANNA, 1, draft("one", 20), NEWER);
    const restored = await restoreSkill(db, id, BEN, 2);
    expect(restored).toMatchObject({ ok: true, changes: ["Previous version restored", "SKILL.md changed", expect.stringContaining(GITHUB.commit)] });
    expect(store[0]).toMatchObject({ revision: 3, editedBy: BEN, files: draft("one", 10).files, source: GITHUB });
    expect(store[0].previous).toMatchObject({ revision: 2, files: draft("one", 20).files, source: NEWER });
    await restoreSkill(db, id, BEN, 3);
    expect(store[0]).toMatchObject({ files: draft("one", 20).files, source: NEWER });
  });

  it("follows GitHub again after an edit here is taken back", async () => {
    const id = await start();
    await updateSkill(db, id, ANNA, 1, draft("one", 20));
    expect(store[0].source.kind).toBe("manual");
    await restoreSkill(db, id, ANNA, 2);
    expect(store[0].source).toEqual(GITHUB);
  });

  it("is refused when it was saved before a rule it breaks", async () => {
    await create("one");
    const id = String(store[0]._id);
    await updateSkill(db, id, BEN, 1, draft("one", 20));
    store[0].previous!.files[0].text = "!`date`";
    expect(await restoreSkill(db, id, ANNA, 2)).toEqual({ ok: false, status: 400, error: "SKILL.md runs a command as it loads, on line 1" });
    expect(store[0].revision).toBe(2);
  });

  it("refuses a skill with no previous version, one changed meanwhile, and one that is gone", async () => {
    const id = await start();
    expect(await restoreSkill(db, id, ANNA, 1)).toMatchObject({ ok: false, status: 409, error: "There is no previous version" });
    await updateSkill(db, id, ANNA, 1, draft("one", 20), NEWER);
    expect(await restoreSkill(db, id, ANNA, 1)).toMatchObject({ ok: false, status: 409 });
    expect(await restoreSkill(db, String(new Types.ObjectId()), ANNA, 1)).toMatchObject({ ok: false, status: 404 });
    expect(stored()).toBe(20);
  });

  it("is shown only where it is asked for", async () => {
    const id = await start();
    const shown = async (withPrevious: boolean) => (await toApiSkill(db, (await findSkill(db, id)) as ISkill, withPrevious)).previous;
    expect([await shown(false), await shown(true)]).toEqual([undefined, null]);
    await updateSkill(db, id, ANNA, 1, draft("one", 20), NEWER);
    expect([await shown(false), await shown(true)]).toEqual([undefined, draft("one", 10)]);
  });
});

describe("reading and removing", () => {
  it("lists the skills by name with sizes and no text", async () => {
    await create("two", 20);
    await create("one");
    const list = await listSkills(db);
    expect(list.map((skill) => [skill.name, skill.bytes, skill.editedBy?.username])).toEqual([["one", 10, "anna"], ["two", 20, "anna"]]);
    expect(JSON.stringify(list)).not.toContain("xxx");
  });

  it("marks one that breaks a rule made after it was saved, and reads each saved version for it once", async () => {
    read.mockClear();
    await create("one");
    await create("two");
    store[1].files[0].text = "---\nhooks: {}\n---\nLook.";
    const marks = async () => (await listSkills(db)).map(({ name, unusable }) => [name, unusable]);
    expect(await marks()).toEqual([["one", undefined], ["two", "SKILL.md sets up hooks on line 2"]]);
    expect(await marks()).toEqual([["one", undefined], ["two", "SKILL.md sets up hooks on line 2"]]);
    expect(read).toHaveBeenCalledTimes(2);
    await updateSkill(db, String(store[1]._id), ANNA, 1, draft("two"));
    expect(await marks()).toEqual([["one", undefined], ["two", undefined]]);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("reads the skills to check for updates without the version before each", async () => {
    const source = { kind: "github", address: "https://github.com/acme/skills", commit: "a".repeat(40) } as const;
    await create("mine");
    await createSkill(db, ANNA, draft("theirs"), source);
    await updateSkill(db, String(store[1]._id), ANNA, 1, draft("theirs", 20), source);
    expect(store[1].previous).not.toBeNull();
    expect((await installedSkills(db)).map(({ name, files, previous }) => [name, textBytes(files[0].text), previous])).toEqual([["theirs", 20, undefined]]);
  });

  it("finds and removes nothing by what is not an id, or by an id nothing has", async () => {
    await create("one");
    const id = String(store[0]._id);
    for (const other of ["nope", new Types.ObjectId().toHexString()]) {
      expect(await findSkill(db, other)).toBeNull();
      expect(await deleteSkill(db, other, 1)).toMatchObject({ status: 404 });
      expect(await updateSkill(db, other, ANNA, 1, draft("one", 5))).toMatchObject({ status: 404 });
    }
    expect(await deleteSkill(db, id, 1)).toMatchObject({ ok: true, skill: { name: "one" } });
    expect(store).toEqual([]);
  });

  it("does not remove a skill somebody saved since it was read", async () => {
    await create("one");
    const id = String(store[0]._id);
    await updateSkill(db, id, ANNA, 1, draft("one", 5));
    expect(await deleteSkill(db, id, 1)).toMatchObject({ status: 409, error: expect.stringContaining("Somebody else changed this skill") });
    expect(store).toHaveLength(1);
    expect(await deleteSkill(db, id, 2)).toMatchObject({ ok: true });
  });
});

describe("a skill that agents have", () => {
  const FULL = 2 * MB;
  const edit = async (name: string, bytes: number) => {
    const row = store.find((skill) => skill.name === name)!;
    return updateSkill(db, String(row._id), ANNA, row.revision, draft(name, bytes, "other"));
  };
  const agent = (over: object = {}) => ({ name: "Writer", scope: "instance", owner: null, skills: store.slice(0, 3).map((row) => row._id), ...over });

  beforeEach(async () => {
    for (const [name, bytes] of [["one", FULL], ["two", FULL - 10], ["three", 10], ["four", 10]] as const) await create(name, bytes);
    agents = [agent()];
  });

  it("may grow until one of them has all it may have", async () => {
    expect(AGENT_SKILLS_MAX_BYTES).toBe(2 * FULL);
    expect(await edit("three", 11)).toEqual({ ok: false, status: 400, error: "Too large for Writer: an agent's skills may take at most 4 MB" });
    expect(store[2].revision).toBe(1);
    expect((await edit("two", FULL - 11)).ok).toBe(true);
    expect((await edit("three", 11)).ok).toBe(true);
  });

  it("may grow when none of those agents has it", async () => {
    expect((await edit("four", FULL)).ok).toBe(true);
  });

  it("is not restored to a size an agent has no room for", async () => {
    expect((await edit("two", 10)).ok).toBe(true);
    expect((await edit("three", FULL - 10)).ok).toBe(true);
    expect(await restoreSkill(db, String(store[1]._id), ANNA, 2)).toMatchObject({ ok: false, status: 400 });
  });

  it("does not tell the name of somebody else's own agent", async () => {
    agents = [agent({ scope: "user", owner: { _id: BEN, username: "ben" } })];
    expect(await edit("three", 11)).toMatchObject({ error: "Too large for a personal agent of ben: an agent's skills may take at most 4 MB" });
  });
});
