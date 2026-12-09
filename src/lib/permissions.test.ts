import { describe, expect, it } from "vitest";
import {
  ADMINISTRATION_PERMISSIONS,
  PERMISSIONS,
  PRESET_ROLES,
  WORK_PERMISSIONS,
  isAdministration,
  isPermission,
  permissionsOfRelation,
} from "./permissions";

describe("the permission catalogue", () => {
  it("names each permission once, as work or as administration and never both", () => {
    expect(new Set(PERMISSIONS).size).toBe(PERMISSIONS.length);
    const work = new Set<string>(WORK_PERMISSIONS);
    expect(ADMINISTRATION_PERMISSIONS.filter((p) => work.has(p))).toEqual([]);
    expect(PERMISSIONS.length).toBe(WORK_PERMISSIONS.length + ADMINISTRATION_PERMISSIONS.length);
  });

  it("spells every permission as area.verb", () => {
    expect(PERMISSIONS.filter((p) => !/^[a-z]+\.[a-z]+$/.test(p))).toEqual([]);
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

  it("gives a member the work and none of the administration", () => {
    expect([...PRESET_ROLES.member].sort()).toEqual([...WORK_PERMISSIONS].sort());
  });

  it("gives nobody without a grant anything, nor a stored relation it does not know", () => {
    expect(permissionsOfRelation(null).size).toBe(0);
    expect(permissionsOfRelation("viewer" as never).size).toBe(0);
    expect(permissionsOfRelation("constructor" as never).size).toBe(0);
    expect(permissionsOfRelation("member")).toBe(PRESET_ROLES.member);
  });
});
