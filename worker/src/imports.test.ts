import { describe, expect, it } from "vitest";
import { changedImports, MAX_IMPORTS } from "./imports.js";

const importsIn = (files: Record<string, string>, changed: string[], links: Record<string, string> = {}) =>
  changedImports(
    { paths: [...Object.keys(files), ...Object.keys(links)], links: Object.entries(links).map(([path, target]) => ({ path, target })) },
    changed,
    async (paths) => paths.map((path) => files[path]),
  );

describe("what an instruction file imports", () => {
  it.each([
    ["by its name", "See @docs/rules.md, please"],
    ["at the end of a sentence", "See @docs/rules.md."],
    ["from its own folder", "@./docs/rules.md"],
    ["as the disk reads the name", "@Docs/RULES.md"],
    ["with a part of it picked", "@docs/rules.md#style"],
  ])("finds a file %s", async (_, text) => {
    expect(await importsIn({ "CLAUDE.md": text, "docs/rules.md": "", "docs/other.md": "" }, ["docs/rules.md", "docs/other.md"])).toEqual(["docs/rules.md"]);
  });

  it("finds a name with a space in it", async () => {
    expect(await importsIn({ "AGENTS.md": "- @docs/my\\ rules.md now" }, ["docs/my rules.md", "docs/my"])).toEqual(["docs/my rules.md"]);
  });

  it("takes an address, a name in code and a plain mention for none", async () => {
    expect(await importsIn({ "CLAUDE.md": "mail jan@docs/rules.md, `@docs/rules.md`, docs/rules.md" }, ["docs/rules.md"])).toEqual([]);
  });

  it("finds one behind another, from that one's folder, and ends where they name each other", async () => {
    const files = { "CLAUDE.md": "@docs/a.md", "docs/a.md": "@b.md @../CLAUDE.md", "docs/b.md": "@a.md" };
    expect(await importsIn(files, ["docs/b.md", "b.md"])).toEqual(["docs/b.md"]);
  });

  it("finds one that is gone, or new", async () => {
    expect(await importsIn({ "CLAUDE.md": "@docs/rules.md" }, ["docs/rules.md"])).toEqual(["docs/rules.md"]);
  });

  it("reads an instruction file that is a link, whatever its target is called", async () => {
    expect(await importsIn({ "notes.txt": "@docs/rules.md" }, ["docs/rules.md"], { "CLAUDE.md": "notes.txt" })).toEqual(["docs/rules.md"]);
  });

  it.each<[string, Record<string, string>]>([
    ["a link", { "docs/rules.md": "../shared/rules.md" }],
    ["in a folder that is a link", { docs: "shared" }],
  ])("finds the file behind an import that is %s, and the link", async (_, links) => {
    const link = Object.keys(links)[0];
    expect(await importsIn({ "CLAUDE.md": "@docs/rules.md", "shared/rules.md": "" }, ["shared/rules.md", link], links)).toEqual(["shared/rules.md", link]);
  });

  it("looks in any file that is imported, whatever its name", async () => {
    expect(await importsIn({ "CLAUDE.md": "@docs/rules", "docs/rules": "@more.txt", "docs/more.txt": "" }, ["docs/more.txt"])).toEqual(["docs/more.txt"]);
  });

  it("takes an absolute path for no file of the repository", async () => {
    expect(await importsIn({ "CLAUDE.md": "@/docs/rules.md" }, ["docs/rules.md"])).toEqual([]);
  });

  it("reads a file once, however many ways links give to it", async () => {
    const links = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`docs/l${index}`, "."]));
    const text = Object.keys(links).map((link) => `@${link.slice(5)}/a.md @${link.slice(5)}/b.md`).join(" ");
    const reads: string[] = [];
    const files: Record<string, string> = { "CLAUDE.md": "@docs/a.md", "docs/a.md": text, "docs/b.md": text };
    const found = await changedImports({ paths: [...Object.keys(files), ...Object.keys(links)], links: Object.entries(links).map(([path, target]) => ({ path, target })) }, ["docs/b.md"], async (paths) => {
      reads.push(...paths);
      return paths.map((path) => files[path]);
    });

    expect(found).toEqual(["docs/b.md"]);
    expect(reads).toEqual(["CLAUDE.md", "docs/a.md", "docs/b.md"]);
  });

  it("goes upwards from each name a folder has", async () => {
    const files = { "CLAUDE.md": "@docs/a.md @other/link/a.md", "docs/a.md": "@../z.md", "other/z.md": "", "z.md": "" };
    expect(await importsIn(files, ["other/z.md", "z.md"], { "other/link": "../docs" })).toEqual(["other/z.md", "z.md"]);
  });

  it("follows as many imports as it may, each as long as a name can be and through links, in seconds", async () => {
    const deep = (index: number) => `@l/${"a/".repeat(480)}${index}`;
    const text = Array.from({ length: MAX_IMPORTS }, (_, index) => deep(index)).join(" ");
    const links = { l: "m", ...Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`m/${"a/".repeat(index)}b`, "."])) };
    const before = process.cpuUsage();
    expect(await importsIn({ "CLAUDE.md": text, "m/x": "" }, ["l"], links)).toEqual(["l"]);
    expect(process.cpuUsage(before).user).toBeLessThan(30_000_000);
  }, 90_000);

  it("reads a name with a million full stops after it in no time", async () => {
    const before = process.cpuUsage();
    expect(await importsIn({ "CLAUDE.md": `@docs/rules.md${".".repeat(1_000_000)}x @docs/rules.md${".".repeat(1_000_000)}` }, ["docs/rules.md"])).toEqual(["docs/rules.md"]);
    expect(process.cpuUsage(before).user).toBeLessThan(2_000_000);
  });

  it("passes over a name of millions of escaped spaces", async () => {
    expect(await importsIn({ "CLAUDE.md": `@${"\\ ".repeat(8_000_000)} @docs/rules.md` }, ["docs/rules.md"])).toEqual(["docs/rules.md"]);
  });

  it("says that it could not read them where there are more than it follows", async () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => `@f${index}`).join("\n");
    expect(await importsIn({ "CLAUDE.md": many(MAX_IMPORTS) }, ["f1"])).toEqual(["f1"]);
    expect(await importsIn({ "CLAUDE.md": many(MAX_IMPORTS + 1) }, ["f1"])).toBeNull();
    expect(await importsIn({ "CLAUDE.md": "@a.md", "a.md": many(MAX_IMPORTS) }, ["f1"])).toBeNull();
  });

  it("reads nothing where there is no instruction file", async () => {
    expect(await changedImports({ paths: ["docs/a.md"], links: [] }, ["docs/a.md"], () => Promise.reject(new Error("read")))).toEqual([]);
  });
});
