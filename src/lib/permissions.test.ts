import { describe, expect, it } from "vitest";
import {
  ADMINISTRATION_PERMISSIONS,
  PERMISSIONS,
  PRESET_ROLES,
  WORK_PERMISSIONS,
  isAdministration,
  ROLE_ORDER,
  isPermission,
  permissionsOfRelation,
  relationsPermitting,
  roleOptions,
  roleWithArticle,
} from "./permissions";
import { GRANT_RELATIONS } from "@/types";

describe("the permission catalogue", () => {
  it("names each permission once, as work or as administration and never both", () => {
    expect(new Set(PERMISSIONS).size).toBe(PERMISSIONS.length);
    const work = new Set<string>(WORK_PERMISSIONS);
    expect(ADMINISTRATION_PERMISSIONS.filter((p) => work.has(p))).toEqual([]);
    expect(PERMISSIONS.length).toBe(WORK_PERMISSIONS.length + ADMINISTRATION_PERMISSIONS.length);
  });

  it("spells every permission as area.verb, or area.verb.own for one over the holder's own tasks", () => {
    expect(PERMISSIONS.filter((p) => !/^[a-z]+\.[a-z]+(\.own)?$/.test(p))).toEqual([]);
  });

  it("tells administration from work", () => {
    expect(ADMINISTRATION_PERMISSIONS.every(isAdministration)).toBe(true);
    expect(WORK_PERMISSIONS.some(isAdministration)).toBe(false);
    expect(isAdministration("admin")).toBe(false);
  });

  it("recognises only what the catalogue holds", () => {
    expect(PERMISSIONS.every(isPermission)).toBe(true);
    expect(isPermission("admin")).toBe(false);
    expect(isPermission("access")).toBe(false);
    expect(isPermission(undefined)).toBe(false);
  });
});

describe("the preset roles", () => {
  it("gives an owner every permission", () => {
    expect([...PRESET_ROLES.owner].sort()).toEqual([...PERMISSIONS].sort());
  });

  it("gives a member the work and none of the administration, and nothing scoped to its own tasks", () => {
    const own = ["task.edit.own", "task.delete.own"];
    expect([...PRESET_ROLES.member].sort()).toEqual(WORK_PERMISSIONS.filter((p) => !own.includes(p)).sort());
  });

  it("holds the own-task permissions in no built-in role but the owner's", () => {
    for (const own of ["task.edit.own", "task.delete.own"] as const) {
      expect(PRESET_ROLES.owner.has(own)).toBe(true);
      expect(PRESET_ROLES.member.has(own) || PRESET_ROLES.commenter.has(own) || PRESET_ROLES.viewer.has(own)).toBe(false);
    }
  });

  it("gives nobody without a grant anything, nor a stored relation it does not know", () => {
    expect(permissionsOfRelation(null).size).toBe(0);
    expect(permissionsOfRelation("guest" as never).size).toBe(0);
    expect(permissionsOfRelation("constructor" as never).size).toBe(0);
    expect(permissionsOfRelation("member")).toBe(PRESET_ROLES.member);
  });
});

describe("viewer and commenter (BP-1180)", () => {
  it("lets a viewer read the board and nothing else", () => {
    expect([...PRESET_ROLES.viewer]).toEqual(["project.read"]);
  });

  it("lets a commenter read, comment and watch, and nothing else", () => {
    expect([...PRESET_ROLES.commenter].sort()).toEqual(["project.read", "task.comment", "task.watch"]);
  });

  it("gives neither a single administration permission", () => {
    expect([...PRESET_ROLES.viewer, ...PRESET_ROLES.commenter].filter(isAdministration)).toEqual([]);
  });

  it("names which roles hold a permission", () => {
    expect(relationsPermitting("project.read")).toEqual(["owner", "member", "commenter", "viewer"]);
    expect(relationsPermitting("task.comment")).toEqual(["owner", "member", "commenter"]);
    expect(relationsPermitting("task.edit")).toEqual(["owner", "member"]);
    expect(relationsPermitting("member.manage")).toEqual(["owner"]);
  });

  it("offers every stored relation exactly once, most power first", () => {
    expect([...ROLE_ORDER].sort()).toEqual([...GRANT_RELATIONS].sort());
    expect(roleOptions().map((o) => o.value)).toEqual(["owner", "member", "commenter", "viewer"]);
    expect(roleOptions(true).every((o) => o.label.includes(": "))).toBe(true);
  });

  it("puts the right article before a role", () => {
    expect(GRANT_RELATIONS.map((role) => roleWithArticle(role))).toEqual(["an owner", "a member", "a commenter", "a viewer"]);
  });
});
