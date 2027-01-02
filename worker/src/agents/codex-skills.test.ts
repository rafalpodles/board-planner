import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { everySkillOff, SkillsOff } from "./codex-skills.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bp1263-off-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const at = (path: string) => join(root, path);
function write(path: string) {
  mkdirSync(dirname(at(path)), { recursive: true });
  writeFileSync(at(path), "x");
}
function link(target: string, path: string) {
  mkdirSync(dirname(at(path)), { recursive: true });
  symlinkSync(target, at(path));
}
const settingOf = (off: SkillsOff) => ("setting" in off ? off.setting : `refused: ${off.refusal}`);
const off = (home?: string) =>
  [...settingOf(everySkillOff(at("outer/work"), home)).matchAll(/\{path="([^"]+)",enabled=false\}/g)].map(([, path]) => path).filter((path) => path.startsWith(root)).map((path) => path.slice(root.length + 1)).sort();

describe("the skills switched off for a run of Codex", () => {
  it("are all it finds from the checkout up, and the operator's own", () => {
    for (const path of ["outer/work/.agents/skills/a", "outer/work/.codex/skills/b", "outer/.agents/skills/c", "home/.agents/skills/d"]) write(`${path}/SKILL.md`);
    write("outer/work/.agents/skills/a/notes.md");
    write("outer/work/docs/SKILL.md");

    expect(off(at("home"))).toEqual(["home/.agents/skills/d/SKILL.md", "outer/.agents/skills/c/SKILL.md", "outer/work/.agents/skills/a/SKILL.md", "outer/work/.codex/skills/b/SKILL.md"]);
  });

  it("are found as deep as Codex looks, through links, and named by where they really are", () => {
    write("outer/work/.agents/skills/1/2/3/4/5/6/SKILL.md");
    write("outer/work/elsewhere/linked/SKILL.md");
    write("outer/work/one.md");
    link(at("outer/work/elsewhere"), "outer/work/.agents/skills/link");
    link(at("outer/work/one.md"), "outer/work/.agents/skills/file/SKILL.md");
    link(at("outer/work/.agents/skills"), "outer/work/.agents/skills/round/again");
    link(at("nothing"), "outer/work/.agents/skills/broken");

    expect(off()).toEqual(["outer/work/.agents/skills/1/2/3/4/5/6/SKILL.md", "outer/work/elsewhere/linked/SKILL.md", "outer/work/one.md"]);
  });

  it("are found in no more steps for links that lead round", () => {
    write("outer/work/.agents/skills/a/SKILL.md");
    for (let n = 0; n < 30; n += 1) link(at("outer/work/.agents/skills"), `outer/work/.agents/skills/round/${n}`);

    expect(off()).toEqual(["outer/work/.agents/skills/a/SKILL.md"]);
  });

  it("are named in TOML whatever a folder is called", () => {
    write('outer/work/.agents/skills/a"]\n\\\u007f/SKILL.md');

    expect(settingOf(everySkillOff(at("outer/work")))).toContain(`{path="${root}/outer/work/.agents/skills/a\\"]\\n\\\\\\u007f/SKILL.md",enabled=false}`);
  });

  it("are not looked for in hidden folders, where Codex does not look", () => {
    write("outer/work/.agents/skills/a/.cache/b/SKILL.md");
    write("outer/work/.agents/skills/a/node_modules/c/SKILL.md");
    write("outer/work/.agents/skills/a/SKILL.md");

    expect(off()).toEqual(["outer/work/.agents/skills/a/SKILL.md", "outer/work/.agents/skills/a/node_modules/c/SKILL.md"]);
  });

  const long = (root: string) => {
    for (let n = 0; n < 250; n += 1) write(`${root}/${"x".repeat(200)}${n}/SKILL.md`);
  };
  const many = (root: string, count = 20) => {
    for (let n = 0; n < count; n += 1) mkdirSync(at(`${root}/${n}`), { recursive: true });
  };

  it.each([
    ["the checkout", "outer/work/.agents/skills", true],
    ["its second folder", "outer/work/.codex/skills", true],
    ["a folder above it", "outer/.agents/skills", false],
    ["the operator's own", "home/.agents/skills", false],
  ])("are not half of them, whoever has too many: %s", (_who, root, ofTheCheckout) => {
    const where = ofTheCheckout ? "in this checkout" : "on this machine";
    const shown = ofTheCheckout ? root.replace("outer/work/", "") : at(root);
    long(root);
    expect(everySkillOff(at("outer/work"), at("home"))).toEqual({ refusal: `codex cannot be kept from the skills ${where}: their paths are over 50 KB`, ofTheCheckout });
    rmSync(at(root), { recursive: true });
    many(root);
    expect(everySkillOff(at("outer/work"), at("home"), 20)).toEqual({ refusal: `codex cannot be kept from the skills ${where}: "${shown}" holds over 20 folders`, ofTheCheckout });
  });

  it("are looked for in 5000 folders and no more", { timeout: 60_000 }, () => {
    many("outer/work/.agents/skills", 4_999);
    expect(off()).toEqual([]);
    expect(everySkillOff(at("outer/work"))).toHaveProperty("setting");
    mkdirSync(at("outer/work/.agents/skills/more"));
    expect(everySkillOff(at("outer/work"))).toMatchObject({ refusal: expect.stringContaining("holds over 5000 folders") });
  });

  it.each([
    ["a skill", ".agents/skills/a/deeper"],
    ["the folder of skills", ".agents/skills"],
    ["the folder above it", ".agents"],
  ])("cannot be named behind a link out of the checkout, for %s, and nothing there is looked at", (_what, path) => {
    for (const where of ["elsewhere", "outer/work-2"]) {
      many(`${where}/skills`);
      link(at(where), `outer/work/${path}`);

      expect(everySkillOff(at("outer/work"), undefined, 5)).toEqual({ refusal: 'codex cannot be kept from the skills in this checkout: a link in ".agents/skills" leads out of the checkout', ofTheCheckout: true });
      rmSync(at(`outer/work/${path}`));
    }
  });

  it("are named past a link out of the checkout to a file, and through the operator's own links", () => {
    write("elsewhere/mine/SKILL.md");
    write("outer/work/.agents/skills/a/SKILL.md");
    link(at("elsewhere/mine/SKILL.md"), "outer/work/.agents/skills/a/notes.md");
    link(at("elsewhere"), "home/.agents/skills/linked");

    expect(off(at("home"))).toEqual(["elsewhere/mine/SKILL.md", "outer/work/.agents/skills/a/SKILL.md"]);
  });
});
